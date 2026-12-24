import { z } from 'zod';

import {
  type GatedSecureStore,
  readGatedValueForUpdate,
  widgetSecureStore,
  writeGatedValue,
} from '@/lib/auth/secure-store-gated';

import { LOCKED_SESSION_FOLLOWS_KEY } from './widget-store';

/**
 * Follow identity kept across a temporary app lock.
 *
 * The lock hides the signed-in surfaces by ending the session cards and
 * retiring their delivery registrations. This record keeps what the cards
 * belonged to — the session, its account and organization, and the request it
 * last showed — so unlocking can resume the same follows from the current tray
 * rows. Sign-out, account changes, and organization changes clear it with the
 * terminal blank.
 */
const storedFollowSchema = z.object({
  sessionId: z.string().min(1),
  userId: z.string().min(1),
  organizationId: z.string().min(1).nullable(),
  approvalKey: z
    .string()
    .nullable()
    .transform(value => (value === null || value.length === 0 ? null : value)),
});

const storedFollowsSchema = z.object({
  version: z.literal(1),
  follows: z.array(storedFollowSchema),
});

export type LockedSessionFollow = z.infer<typeof storedFollowSchema>;

const EMPTY_RECORD = JSON.stringify({ version: 1, follows: [] });

let storeForTests: GatedSecureStore | null = null;
/** Null until this process reads the record; otherwise the records it holds. */
let cache: LockedSessionFollow[] | null = null;

// Suspending, resuming, and clearing the followed cards touch the same
// persisted records. Serialize them so a quick lock/unlock or an ending scope
// cannot let a stale write land over a newer one.
let transition: Promise<void> = Promise.resolve();

export function queueLockedSessionFollowTransition(task: () => Promise<void>): Promise<void> {
  const previous = transition;
  const run = (async (): Promise<void> => {
    await previous;
    await task();
  })();
  transition = (async (): Promise<void> => {
    try {
      await run;
    } catch {
      // A failed transition must not block the next one.
    }
  })();
  return run;
}

function resolveStore(): GatedSecureStore {
  return storeForTests ?? widgetSecureStore();
}

function parseStoredFollows(raw: string): LockedSessionFollow[] | null {
  try {
    const parsed = storedFollowsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.follows : null;
  } catch {
    return null;
  }
}

/** Save the follows the lock is ending so the next unlock can resume them. */
export async function rememberLockedSessionFollows(
  follows: readonly LockedSessionFollow[]
): Promise<void> {
  const records = follows.map(follow => storedFollowSchema.parse(follow));
  cache = records;
  await writeGatedValue(
    resolveStore,
    LOCKED_SESSION_FOLLOWS_KEY,
    JSON.stringify({ version: 1, follows: records })
  );
}

/**
 * Read the follows a lock saved, and consume the record. Returns null when the
 * store could not answer now; the caller then retries on a later unlock derive
 * instead of ending the follows it could not read.
 */
export async function takeLockedSessionFollows(): Promise<LockedSessionFollow[] | null> {
  if (cache !== null) {
    const records = cache;
    cache = [];
    if (records.length > 0) {
      await writeGatedValue(resolveStore, LOCKED_SESSION_FOLLOWS_KEY, EMPTY_RECORD);
    }
    return records;
  }
  const stored = await readGatedValueForUpdate(resolveStore, LOCKED_SESSION_FOLLOWS_KEY);
  if (stored.status === 'unreadable') {
    return null;
  }
  cache = [];
  if (stored.value === null) {
    return [];
  }
  const records = parseStoredFollows(stored.value);
  if (records === null || records.length === 0) {
    if (records === null) {
      await writeGatedValue(resolveStore, LOCKED_SESSION_FOLLOWS_KEY, EMPTY_RECORD);
    }
    return [];
  }
  await writeGatedValue(resolveStore, LOCKED_SESSION_FOLLOWS_KEY, EMPTY_RECORD);
  return records;
}

/** Drop any follows a lock saved: a terminal blank owns the account now. */
export async function clearLockedSessionFollows(): Promise<void> {
  cache = [];
  await writeGatedValue(resolveStore, LOCKED_SESSION_FOLLOWS_KEY, EMPTY_RECORD);
}

/**
 * Clear saved follows for an ending scope, ordered with any lock transition
 * already in flight so a suspend cannot save over the clear.
 */
export function clearLockedSessionFollowsForTerminalEnd(): Promise<void> {
  return queueLockedSessionFollowTransition(clearLockedSessionFollows);
}

export function _setLockedSessionFollowsStoreForTests(next: GatedSecureStore | null): void {
  storeForTests = next;
}

export function _resetLockedSessionFollowsForTests(): void {
  storeForTests = null;
  cache = null;
}
