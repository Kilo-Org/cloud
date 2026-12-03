import { z } from 'zod';

import { chainSave } from '@/lib/hooks/save-chain';

const versionSchema = z.object({ id: z.string().min(1), updatedAt: z.string().min(1) });

/**
 * One account's unfinished delivery retirement. Versions name the exact rows to
 * retire. A lookup flag owes an owned lookup of the device's current rows,
 * which only a start, before the account registers again, resolves.
 */
const entrySchema = z.strictObject({
  expoLookup: z.literal(true).optional(),
  activityLookup: z.literal(true).optional(),
  expo: z.array(versionSchema),
  activity: z.array(versionSchema.extend({ token: z.string().min(1) })),
});

const journalSchema = z.record(z.string().min(1), entrySchema);

export type DeliveryVersion = z.infer<typeof versionSchema>;
export type ActivityVersion = DeliveryVersion & { token: string };
export type DeliveryJournalEntry = z.infer<typeof entrySchema>;
type Journal = z.infer<typeof journalSchema>;

/** Serializes every read-modify-write of the journal, whichever caller makes it. */
const DELIVERY_JOURNAL_QUEUE = 'mobile-delivery-journal';

const EMPTY: DeliveryJournalEntry = { expo: [], activity: [] };

function parseJournal(raw: string | null): Journal {
  if (raw === null) {
    return {};
  }
  let value: unknown = null;
  try {
    value = JSON.parse(raw);
  } catch {
    // A payload this build cannot parse names no version it could retire.
  }
  return journalSchema.safeParse(value).data ?? {};
}

function isSettled(entry: DeliveryJournalEntry): boolean {
  return (
    entry.expoLookup !== true &&
    entry.activityLookup !== true &&
    entry.expo.length === 0 &&
    entry.activity.length === 0
  );
}

function sameVersion(left: DeliveryVersion, right: DeliveryVersion): boolean {
  return left.id === right.id && left.updatedAt === right.updatedAt;
}

async function updateEntry(
  userId: string,
  change: (entry: DeliveryJournalEntry) => DeliveryJournalEntry
): Promise<DeliveryJournalEntry> {
  const entry = await chainSave(DELIVERY_JOURNAL_QUEUE, async () => {
    // Only a journal access loads the secure store.
    const { readDeliveryJournalValue, writeDeliveryJournalValue } =
      await import('./uts-grant-store');
    const journal = parseJournal(await readDeliveryJournalValue());
    const next = change(journal[userId] ?? EMPTY);
    const { [userId]: _, ...others } = journal;
    const updated = isSettled(next) ? others : { ...others, [userId]: next };
    await writeDeliveryJournalValue(
      Object.keys(updated).length === 0 ? null : JSON.stringify(updated)
    );
    return next;
  });
  return entry;
}

/** The account's unfinished retirement, or undefined when it owes nothing. */
export async function readDeliveryJournal(
  userId: string
): Promise<DeliveryJournalEntry | undefined> {
  const entry = await chainSave(DELIVERY_JOURNAL_QUEUE, async () => {
    const { readDeliveryJournalValue } = await import('./uts-grant-store');
    return parseJournal(await readDeliveryJournalValue())[userId];
  });
  return entry;
}

/**
 * Owes an owned lookup of every delivery row of this device for the account.
 * A sign-out and a reconnect record this before they look anything up, so the
 * obligation outlives a crash and the grant revoked after it.
 */
export async function openDeliveryLookups(userId: string): Promise<DeliveryJournalEntry> {
  const entry = await updateEntry(userId, current => ({
    ...current,
    expoLookup: true,
    activityLookup: true,
  }));
  return entry;
}

/**
 * Records the exact versions a retire is about to send, before it is sent, so
 * a retry after a crash names these versions and never a fresher one. A
 * `resolves` part clears the lookup these versions answer. Rejects when the
 * journal cannot hold them; the caller then must not send the retire.
 */
export async function journalDeliveryVersions(
  userId: string,
  update: {
    expo?: readonly DeliveryVersion[];
    activity?: readonly ActivityVersion[];
    resolves?: 'expo' | 'activity';
  }
): Promise<void> {
  await updateEntry(userId, ({ expoLookup, activityLookup, expo, activity }) => {
    const addedExpo = (update.expo ?? [])
      .filter(added => !expo.some(known => sameVersion(known, added)))
      .map(({ id, updatedAt }) => ({ id, updatedAt }));
    const addedActivity = (update.activity ?? [])
      .filter(added => !activity.some(known => sameVersion(known, added)))
      .map(({ id, updatedAt, token }) => ({ id, updatedAt, token }));
    return {
      ...(expoLookup && update.resolves !== 'expo' ? { expoLookup } : {}),
      ...(activityLookup && update.resolves !== 'activity' ? { activityLookup } : {}),
      expo: [...expo, ...addedExpo],
      activity: [...activity, ...addedActivity],
    };
  });
}

/** Drops exactly the versions a retire completed; every other entry stays owed. */
export async function settleDeliveryVersions(
  userId: string,
  settled: { expo?: readonly DeliveryVersion[]; activity?: readonly DeliveryVersion[] }
): Promise<void> {
  const expo = settled.expo ?? [];
  const activity = settled.activity ?? [];
  if (expo.length === 0 && activity.length === 0) {
    return;
  }
  await updateEntry(userId, current => ({
    ...current,
    expo: current.expo.filter(known => !expo.some(done => sameVersion(known, done))),
    activity: current.activity.filter(known => !activity.some(done => sameVersion(known, done))),
  }));
}
