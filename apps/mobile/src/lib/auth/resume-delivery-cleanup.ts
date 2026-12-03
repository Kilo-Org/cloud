import { pauseActivityUpserts } from '@/lib/glanceable/token-mutation-queue';
import { type ReconnectActivityRetirement } from '@/lib/glanceable/sink-registry';
import { isCurrentAuthEpoch } from './auth-epoch';
import { readDeliveryJournal } from './delivery-journal';
import { retireManagedDelivery } from './managed-delivery-retirement';
import { MobileUtsError } from './uts-error';

type DeliveryRecovery = { restore?: Parameters<ReconnectActivityRetirement['restoreUsing']>[0] };

/**
 * Retries what the signed-in account's delivery journal owes, with that
 * account's credential. Another account's entry is never touched. `lookups`
 * is set only where the account has not registered again yet (a start), so a
 * lookup cannot observe this session's own rows.
 */
export async function resumeDeliveryCleanup(owner: {
  epoch: number;
  userId: string;
  getToken: () => Promise<string>;
  lookups: boolean;
}): Promise<void> {
  const assertCurrent = () => {
    if (!isCurrentAuthEpoch(owner.epoch)) {
      throw new MobileUtsError('superseded');
    }
  };
  const recovery: DeliveryRecovery = {};
  let unpause: (() => void) | undefined = undefined;
  try {
    const journal = await readDeliveryJournal(owner.userId);
    if (
      journal === undefined ||
      (!owner.lookups && journal.expo.length === 0 && journal.activity.length === 0)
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
      journal,
      lookups: owner.lookups,
    });
  } catch {
    // Whatever did not complete stays owed in the journal.
  } finally {
    unpause?.();
    await recovery.restore?.(assertCurrent).catch(() => undefined);
  }
}
