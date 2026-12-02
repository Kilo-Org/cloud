import { CONTROL_PLANE_DEADLINE_MS, withDeadline } from '@kilocode/event-service';

import {
  getGlanceableDelivery,
  type ReconnectActivityRetirement,
} from '@/lib/glanceable/sink-registry';
import { emitNotificationTokenUpdated, getInstallationPushToken } from '@/lib/notifications';
import { retirePushRegistration } from './push-registration-queue';
import { MobileUtsError } from './uts-error';
import { createDeliveryRetirementClient } from './uts-reconnect';

const MAX_TOKENS_PER_LOOKUP = 100;

type Retirement = Pick<ReconnectActivityRetirement, 'userId' | 'assertCurrent' | 'restoreUsing'> & {
  signal?: AbortSignal;
  getToken: () => string | Promise<string>;
};

export async function retireManagedDelivery(retirement: Retirement): Promise<void> {
  await withDeadline(
    CONTROL_PLANE_DEADLINE_MS,
    async signal => {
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
        const expoToken = await getInstallationPushToken();
        assertCurrent();
        const { expo } = await client.lookupDeliveryRegistrations.query({ expoToken }, { signal });
        if (expo !== null) {
          assertCurrent();
          const { success } = await client.unregisterPushToken.mutate(
            { registration: expo },
            { signal }
          );
          if (success) {
            emitNotificationTokenUpdated('unregistered');
          }
        }
      });
      const activities = getGlanceableDelivery().unregisterTokens('scope', undefined, {
        userId: retirement.userId,
        signal,
        assertCurrent,
        restoreUsing: retirement.restoreUsing,
        async deleteTokens(tokens, dispatched) {
          for (let offset = 0; offset < tokens.length; offset += MAX_TOKENS_PER_LOOKUP) {
            assertCurrent();
            // eslint-disable-next-line no-await-in-loop -- bound each lookup and retire its exact snapshot before continuing
            const { activity } = await client.lookupDeliveryRegistrations.query(
              { activityTokens: tokens.slice(offset, offset + MAX_TOKENS_PER_LOOKUP) },
              { signal }
            );
            if (activity.length === 0) {
              continue;
            }
            assertCurrent();
            for (const { token: activityToken } of activity) {
              dispatched.add(activityToken);
            }
            // eslint-disable-next-line no-await-in-loop -- each delete is conditional on the snapshot just read
            await client.unregisterActivityToken.mutate(
              { registrations: activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
              { signal }
            );
          }
        },
      });
      for (const outcome of await Promise.allSettled([push, activities])) {
        if (outcome.status === 'rejected') {
          throw outcome.reason;
        }
      }
    },
    retirement.signal
  );
}
