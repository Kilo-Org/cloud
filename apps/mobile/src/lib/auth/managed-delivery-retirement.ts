import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';

import {
  getGlanceableDelivery,
  type ReconnectActivityRetirement,
} from '@/lib/glanceable/sink-registry';
import { emitNotificationTokenUpdated, getDevicePushTokenOutcome } from '@/lib/notifications';
import {
  type ActivityVersion,
  type DeliveryJournalEntry,
  type DeliveryVersion,
  journalDeliveryVersions,
  openDeliveryLookups,
  settleDeliveryVersions,
} from './delivery-journal';
import { readActivityRegistrations, retireActivityRegistrations } from './delivery-versions';
import {
  readRecordedInstallationPushToken,
  retirePushRegistration,
} from './push-registration-queue';
import { MobileUtsError } from './uts-error';
import { createDeliveryRetirementClient, type DeliveryRetirementClient } from './uts-reconnect';

type Retirement = Pick<ReconnectActivityRetirement, 'userId' | 'assertCurrent' | 'restoreUsing'> & {
  getToken: () => string | Promise<string>;
  /** The account's journal entry: its versions are retired, its lookups resolved. */
  journal: DeliveryJournalEntry;
  /**
   * Whether this run may resolve the entry's lookups. A lookup observes the
   * device's rows as they are now, so only a run before the account registers
   * again (a start or a sign-out) may resolve one.
   */
  lookups: boolean;
};

/** The push row this device's token names now, or undefined when that cannot be known yet. */
async function lookupExpo(
  client: DeliveryRetirementClient,
  signal: AbortSignal
): Promise<DeliveryVersion | null | undefined> {
  const recorded = await readRecordedInstallationPushToken();
  const outcome =
    recorded === null
      ? await getDevicePushTokenOutcome()
      : ({ kind: 'token', token: recorded } as const);
  if (outcome.kind === 'lookup-failed') {
    return undefined;
  }
  if (outcome.kind === 'none') {
    // Denied permission does not prove that this upgraded install never registered.
    const registrations = await client.getMyPushTokens.query(undefined, { signal });
    return registrations.length > 0 ? undefined : null;
  }
  const { expo } = await client.lookupDeliveryRegistrations.query(
    { expoToken: outcome.token },
    { signal }
  );
  return expo;
}

/** One retirement run: its deadline signal and its owner fence. */
type Run = { signal: AbortSignal; assertCurrent: () => void };

async function retireExpo(client: DeliveryRetirementClient, retirement: Retirement, run: Run) {
  const { signal, assertCurrent } = run;
  const { userId, journal } = retirement;
  const versions = [...journal.expo];
  if (retirement.lookups && journal.expoLookup === true) {
    const observed = await lookupExpo(client, signal);
    if (observed !== undefined) {
      assertCurrent();
      const found = observed === null ? [] : [observed];
      await journalDeliveryVersions(userId, { expo: found, resolves: 'expo' });
      versions.push(...found);
    }
  }
  let retired = false;
  for (const registration of versions) {
    assertCurrent();
    // eslint-disable-next-line no-await-in-loop -- each journaled version retires on its own
    const { success } = await client.unregisterPushToken.mutate({ registration }, { signal });
    if (success) {
      // eslint-disable-next-line no-await-in-loop -- drop exactly the version that landed
      await settleDeliveryVersions(userId, { expo: [registration] });
      retired = true;
    }
  }
  if (retired) {
    emitNotificationTokenUpdated('unregistered');
  }
}

async function retireActivity(client: DeliveryRetirementClient, retirement: Retirement, run: Run) {
  const { signal, assertCurrent } = run;
  const { userId, journal } = retirement;
  const retire = async (rows: readonly ActivityVersion[]) => {
    assertCurrent();
    const left = await retireActivityRegistrations(client, rows, signal);
    await settleDeliveryVersions(userId, { activity: rows.filter(row => !left.includes(row)) });
  };
  if (journal.activity.length > 0) {
    await retire(journal.activity);
  }
  if (!retirement.lookups || journal.activityLookup !== true) {
    return;
  }
  await getGlanceableDelivery().unregisterTokens('scope', undefined, {
    userId,
    signal,
    assertCurrent,
    restoreUsing: retirement.restoreUsing,
    async deleteTokens(tokens, dispatched) {
      const rows = await readActivityRegistrations(client, tokens, signal);
      assertCurrent();
      await journalDeliveryVersions(userId, { activity: rows, resolves: 'activity' });
      for (const row of rows) {
        dispatched.add(row.token);
      }
      await retire(rows);
    },
  });
}

/**
 * Retires what the account's journal entry owes: every journaled version, and
 * when `lookups` allows, the device's current rows its lookups name. Each
 * observed version is journaled before its retire is sent, and only the
 * versions a retire completed leave the journal.
 */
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
      await retireExpo(client, retirement, { signal, assertCurrent });
    });
    const activities = retireActivity(client, retirement, { signal, assertCurrent });
    const [pushOutcome, activityOutcome] = await Promise.allSettled([push, activities]);
    if (pushOutcome.status === 'rejected') {
      throw pushOutcome.reason;
    }
    if (activityOutcome.status === 'rejected') {
      throw activityOutcome.reason;
    }
  });
}

/**
 * A sign-out's retirement. The journal owes the device's rows before anything
 * is looked up and outlives the grant revoked after this, so the account's
 * next start retries whatever this does not complete. Rejects only when the
 * journal cannot record the obligation; the sign-out then must not revoke.
 */
export async function retireSignedOutDelivery(
  retirement: Pick<Retirement, 'userId' | 'getToken' | 'assertCurrent'>
): Promise<void> {
  const journal = await openDeliveryLookups(retirement.userId);
  try {
    await retireManagedDelivery({
      ...retirement,
      restoreUsing: () => undefined,
      journal,
      lookups: true,
    });
  } catch {
    // The journal keeps what did not complete.
  }
}
