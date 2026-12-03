import { pauseActivityUpserts } from '@/lib/glanceable/token-mutation-queue';
import { type ReconnectActivityRetirement } from '@/lib/glanceable/sink-registry';
import { chainSave } from '@/lib/hooks/save-chain';
import { isCurrentAuthEpoch } from './auth-epoch';
import { DELIVERY_JOURNAL_QUEUE } from './delivery-journal';
import { retireManagedDelivery } from './managed-delivery-retirement';
import { MobileUtsError } from './uts-error';
import { readRecord, writeRecord } from './uts-grant-store';

type DeliveryRecovery = { restore?: Parameters<ReconnectActivityRetirement['restoreUsing']>[0] };

export async function resumeDeliveryCleanup(owner: {
  epoch: number;
  userId: string;
  getToken: () => Promise<string>;
}): Promise<void> {
  const assertCurrent = () => {
    if (!isCurrentAuthEpoch(owner.epoch)) {
      throw new MobileUtsError('superseded');
    }
  };
  const recovery: DeliveryRecovery = {};
  let unpause: (() => void) | undefined = undefined;
  try {
    const record = await readRecord();
    if (
      record?.kind !== 'grant' ||
      record.boundUserId !== owner.userId ||
      record.deliveryCleanup === undefined
    ) {
      return;
    }
    // Install the native delivery adapter even if the signed-in navigator has not mounted.
    await import('@/lib/glanceable/delivery-registration');
    assertCurrent();
    unpause = pauseActivityUpserts(owner.epoch);
    await retireManagedDelivery({
      userId: owner.userId,
      getToken: owner.getToken,
      assertCurrent,
      restoreUsing: restore => {
        recovery.restore = restore;
      },
      journal: {
        state: record.deliveryCleanup,
        async save(update) {
          await chainSave(DELIVERY_JOURNAL_QUEUE, async () => {
            const stored = await readRecord();
            assertCurrent();
            if (
              stored?.kind !== 'grant' ||
              stored.refreshToken !== record.refreshToken ||
              stored.deliveryCleanup === undefined
            ) {
              return;
            }
            const deliveryCleanup = { ...stored.deliveryCleanup, ...update };
            if (deliveryCleanup.expo === null && deliveryCleanup.activity?.length === 0) {
              const { deliveryCleanup: _, ...done } = stored;
              await writeRecord(done);
            } else {
              await writeRecord({ ...stored, deliveryCleanup });
            }
          });
        },
      },
    });
  } catch {
    // A failed lookup or retirement stays pending on the verified grant.
  } finally {
    unpause?.();
    await recovery.restore?.(assertCurrent).catch(() => undefined);
  }
}
