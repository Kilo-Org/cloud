import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';

import {
  getGlanceableDelivery,
  type ReconnectActivityRetirement,
} from '@/lib/glanceable/sink-registry';
import { emitNotificationTokenUpdated, getDevicePushTokenOutcome } from '@/lib/notifications';
import { type DeliveryCleanup } from './delivery-cleanup-record';
import {
  readRecordedInstallationPushToken,
  retirePushRegistration,
} from './push-registration-queue';
import { MobileUtsError } from './uts-error';
import { createDeliveryRetirementClient, type DeliveryRetirementClient } from './uts-reconnect';

const BATCH_SIZE = 100;

type Checkpoint = (update: Partial<DeliveryCleanup>) => Promise<void>;
type Retirement = Pick<ReconnectActivityRetirement, 'userId' | 'assertCurrent' | 'restoreUsing'> & {
  getToken: () => string | Promise<string>;
  journal?: { state: DeliveryCleanup; save: Checkpoint };
};

async function retireExpo(
  client: DeliveryRetirementClient,
  retirement: Retirement,
  signal: AbortSignal
) {
  let registration = retirement.journal?.state.expo;
  if (registration === undefined) {
    const recorded = await readRecordedInstallationPushToken();
    const outcome =
      recorded === null
        ? await getDevicePushTokenOutcome()
        : ({ kind: 'token', token: recorded } as const);
    if (outcome.kind === 'lookup-failed') {
      return;
    }
    if (outcome.kind === 'none') {
      // Denied permission does not prove that this upgraded install never registered.
      const registrations = await client.getMyPushTokens.query(undefined, { signal });
      if (registrations.length > 0) {
        return;
      }
    }
    const snapshot =
      outcome.kind === 'none'
        ? { expo: null }
        : await client.lookupDeliveryRegistrations.query({ expoToken: outcome.token }, { signal });
    retirement.assertCurrent();
    await retirement.journal?.save({ expo: snapshot.expo });
    registration = snapshot.expo;
  }
  if (registration !== null) {
    retirement.assertCurrent();
    const { success } = await client.unregisterPushToken.mutate({ registration }, { signal });
    if (success) {
      await retirement.journal?.save({ expo: null });
      emitNotificationTokenUpdated('unregistered');
    }
  }
}

type Activity = NonNullable<DeliveryCleanup['activity']>;

async function readActivities(
  client: DeliveryRetirementClient,
  tokens: readonly string[],
  signal: AbortSignal
): Promise<Activity> {
  const rows: Activity = [];
  for (let offset = 0; offset < tokens.length; offset += BATCH_SIZE) {
    // eslint-disable-next-line no-await-in-loop -- bound the size of each authenticated lookup
    const { activity } = await client.lookupDeliveryRegistrations.query(
      { activityTokens: tokens.slice(offset, offset + BATCH_SIZE) },
      { signal }
    );
    for (const row of activity) {
      rows.push(row);
    }
  }
  return rows;
}

async function retireActivities(
  client: DeliveryRetirementClient,
  rows: Activity,
  signal: AbortSignal
): Promise<Activity> {
  const pending: Activity = [];
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const batch = rows.slice(offset, offset + BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop -- retire bounded batches of the already persisted versions
    const result = await client.unregisterActivityToken.mutate(
      { registrations: batch.map(({ id, updatedAt }) => ({ id, updatedAt })) },
      { signal }
    );
    if (!result.success) {
      const remaining =
        'pendingRegistrationIds' in result ? new Set(result.pendingRegistrationIds) : undefined;
      for (const row of batch) {
        if (remaining === undefined || remaining.has(row.id)) {
          pending.push(row);
        }
      }
    }
  }
  return pending;
}

export async function retireManagedDelivery(retirement: Retirement): Promise<void> {
  await withDeadline(CONTROL_PLANE_DEADLINE_MS, async signal => {
    const assertCurrent = () => {
      if (signal.aborted) {
        throw new MobileUtsError('superseded');
      }
      retirement.assertCurrent();
    };
    const token = await retirement.getToken();
    assertCurrent();
    const client = createDeliveryRetirementClient(token);
    const push = retirePushRegistration(async () => {
      assertCurrent();
      await retireExpo(client, retirement, signal);
    });
    const checkpoint = retirement.journal;
    const recorded = checkpoint?.state.activity;
    const activities =
      recorded === undefined
        ? getGlanceableDelivery().unregisterTokens('scope', undefined, {
            userId: retirement.userId,
            signal,
            assertCurrent,
            restoreUsing: retirement.restoreUsing,
            async deleteTokens(tokens, dispatched) {
              const rows = await readActivities(client, tokens, signal);
              assertCurrent();
              await checkpoint?.save({ activity: rows });
              assertCurrent();
              for (const row of rows) {
                dispatched.add(row.token);
              }
              const pending = await retireActivities(client, rows, signal);
              await checkpoint?.save({ activity: pending });
            },
          })
        : (async () => {
            await checkpoint?.save({ activity: await retireActivities(client, recorded, signal) });
          })();
    const [pushOutcome, activityOutcome] = await Promise.allSettled([push, activities]);
    if (pushOutcome.status === 'rejected') {
      throw pushOutcome.reason;
    }
    if (activityOutcome.status === 'rejected') {
      throw activityOutcome.reason;
    }
  });
}
