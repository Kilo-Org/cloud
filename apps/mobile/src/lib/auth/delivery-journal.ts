import { chainSave } from '@/lib/hooks/save-chain';
import { type DeliveryCleanup } from './delivery-cleanup-record';

/** Serializes every write to the grant's delivery retirement journal. */
export const DELIVERY_JOURNAL_QUEUE = 'mobile-delivery-checkpoint';

type Version = NonNullable<DeliveryCleanup['expo']>;
type ActivityVersion = NonNullable<DeliveryCleanup['activity']>[number];

/**
 * Adds observed versions to the journal, keeping the version first recorded for
 * a row. Null when the journal cannot hold them: its push slot names another
 * registration, or its activity part still retires the whole scope by lookup.
 */
function mergeJournal(
  current: DeliveryCleanup | undefined,
  update: { expo?: Version; activity?: readonly ActivityVersion[] }
): DeliveryCleanup | null {
  let expo = current === undefined ? null : current.expo;
  let activity = current === undefined ? [] : current.activity;
  if (update.expo !== undefined) {
    if (expo === null) {
      expo = update.expo;
    } else if (expo?.id !== update.expo.id) {
      return null;
    }
  }
  if (update.activity !== undefined) {
    if (activity === undefined) {
      return null;
    }
    const known = new Set(activity.map(row => row.id));
    activity = [...activity, ...update.activity.filter(row => !known.has(row.id))];
  }
  return { expo, activity };
}

/**
 * Records registrations a retire did not finish at the versions first observed,
 * on the stored grant (only `userId`'s grant when named), so the next delivery
 * cleanup retries exactly those versions. Answers whether the journal holds
 * them.
 */
export async function journalDeliveryVersions(
  userId: string | null,
  update: { expo?: Version; activity?: readonly ActivityVersion[] }
): Promise<boolean> {
  // Only a journal write loads the secure grant store.
  const { readRecord, writeRecord } = await import('./uts-grant-store');
  const journaled = await chainSave(DELIVERY_JOURNAL_QUEUE, async () => {
    const stored = await readRecord();
    if (stored?.kind !== 'grant' || (userId !== null && stored.boundUserId !== userId)) {
      return false;
    }
    const deliveryCleanup = mergeJournal(stored.deliveryCleanup, {
      expo: update.expo && { id: update.expo.id, updatedAt: update.expo.updatedAt },
      activity: update.activity?.map(({ id, updatedAt, token }) => ({ id, updatedAt, token })),
    });
    if (deliveryCleanup === null) {
      return false;
    }
    await writeRecord({ ...stored, deliveryCleanup });
    return true;
  });
  return journaled;
}
