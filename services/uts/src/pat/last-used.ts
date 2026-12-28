import { and, eq, inArray, sql } from 'drizzle-orm';
import { IdentityStoreError, type WaitUntil, withIdentityStore } from '../db/client';
import { orgBotKeys, personalAccessTokens } from '../db/tables';
import type { Env } from '../env';

/**
 * A PAT's `last_used_at` is display metadata. The lookup answers from `uts.lookup_pat` and the
 * touch runs after the response in `waitUntil`, so it adds no latency and cannot fail a lookup.
 * One isolate remembers each PAT for an hour before touching it again, and the statement repeats
 * the cutoff, so concurrent isolates also write at most once an hour.
 */
export const PAT_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** The shared SQL cutoff, derived from the in-memory cadence so both halves cannot drift. */
const LAST_USED_CUTOFF = sql`now() - make_interval(secs => ${PAT_TOUCH_INTERVAL_MS / 1000})`;

/** The most PAT ids one isolate remembers; the least recently used leaves first. */
export const PAT_TOUCH_MEMORY = 4_096;

/** The most background touches one isolate runs at once; a burst drops excess best-effort work. */
export const MAX_IN_FLIGHT_TOUCHES = 4;

/**
 * How long a started touch or pending flush owner holds its slot at most. Workers can cancel the
 * work of a request whose client went away, and a cancelled touch's promises never settle, so its
 * `finally` never runs; the slot then lapses here instead of staying taken for the life of the
 * isolate.
 */
export const PAT_TOUCH_LEASE_MS = 30_000;

/** The most admitted ids one isolate collects into a single `last_used_at` statement. */
export const PAT_TOUCH_BATCH_SIZE = 64;

/** How long an admitted id waits for more ids before its batch flushes. */
export const PAT_TOUCH_FLUSH_DELAY_MS = 25;

export type FlushOwner = { lease: number; since: number };

export type PatTouches = {
  lastTouched: Map<string, number>;
  /** Started touches, keyed by lease, valued at their start; leases past the timeout no longer count. */
  inFlight: Map<number, number>;
  nextLease: number;
  /** Admitted ids waiting for the next batched touch. */
  pending: Set<string>;
  /** The request that owns the delayed flush timer for `pending`, if any. */
  flushOwner: FlushOwner | null;
};

export function patTouches(): PatTouches {
  return {
    lastTouched: new Map(),
    inFlight: new Map(),
    nextLease: 0,
    pending: new Set(),
    flushOwner: null,
  };
}

const ISOLATE_TOUCHES = patTouches();

/** Whether a found record is still live at `now`: the wire record rounds expiry down to seconds. */
export function patRecordIsLive(record: { expiresAt: number }, now: number): boolean {
  return record.expiresAt > Math.floor(now / 1000);
}

/** The scheduler never throws and never returns a rejection to the lookup. */
export function patTouchFailure(error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'uts.pat_lookup.touch_failed',
      failure: error instanceof IdentityStoreError ? error.failure : 'unexpected',
      sqlState: error instanceof IdentityStoreError ? error.sqlState : undefined,
    })
  );
}

/** Removes an id from both the hourly memory and a pending batch. */
export function invalidatePatTouch(touches: PatTouches, patId: string): void {
  touches.lastTouched.delete(patId);
  touches.pending.delete(patId);
}

/** Removes every remembered and pending id from one isolate's scheduler state. */
export function clearPatTouches(touches: PatTouches): void {
  touches.lastTouched.clear();
  touches.pending.clear();
}

function normalizeIds(patIds: string | readonly string[]): string[] {
  const list = typeof patIds === 'string' ? [patIds] : patIds;
  if (list.length === 0) return [];
  return [...new Set(list)].sort();
}

function pruneTouches(touches: PatTouches, now: number): void {
  for (const [lease, since] of touches.inFlight) {
    if (now - since >= PAT_TOUCH_LEASE_MS) touches.inFlight.delete(lease);
  }
  if (touches.flushOwner !== null && now - touches.flushOwner.since >= PAT_TOUCH_LEASE_MS) {
    touches.flushOwner = null;
  }
}

/** The most chained batches one request's `waitUntil` chain drains before shedding excess work. */
const MAX_CHAINED_FLUSHES = 4;

type ClaimedFlush = { lease: number; patIds: string[] };

function claimFlush(touches: PatTouches, now: number): ClaimedFlush | null {
  if (touches.pending.size === 0) return null;
  pruneTouches(touches, now);
  if (touches.inFlight.size >= MAX_IN_FLIGHT_TOUCHES) return null;
  const patIds = [...touches.pending].sort();
  touches.pending.clear();
  touches.flushOwner = null;
  const lease = touches.nextLease;
  touches.nextLease += 1;
  touches.inFlight.set(lease, now);
  return { lease, patIds };
}

function flushIsDue(touches: PatTouches, now: number): boolean {
  if (touches.pending.size === 0) return false;
  pruneTouches(touches, now);
  return touches.pending.size >= PAT_TOUCH_BATCH_SIZE || touches.flushOwner === null;
}

function dropPending(touches: PatTouches): void {
  for (const patId of touches.pending) touches.lastTouched.delete(patId);
  touches.pending.clear();
  touches.flushOwner = null;
}

function executeFlush(
  touches: PatTouches,
  touch: (patIds: readonly string[]) => Promise<void>,
  claim: ClaimedFlush,
  clock: () => number,
  remaining: number = MAX_CHAINED_FLUSHES
): Promise<void> {
  let work: Promise<void>;
  try {
    work = touch(claim.patIds);
  } catch (error) {
    work = Promise.reject(error);
  }
  return work
    .catch(patTouchFailure)
    .finally(() => {
      touches.inFlight.delete(claim.lease);
    })
    .then(() => {
      const now = clock();
      if (!flushIsDue(touches, now)) return;
      if (remaining <= 0) {
        dropPending(touches);
        return;
      }
      const next = claimFlush(touches, now);
      if (next === null) return;
      return executeFlush(touches, touch, next, clock, remaining - 1);
    });
}

function startFlush(
  touches: PatTouches,
  context: Pick<WaitUntil, 'waitUntil'>,
  touch: (patIds: readonly string[]) => Promise<void>,
  now: number,
  clock: () => number
): boolean {
  const claim = claimFlush(touches, now);
  if (claim === null) return touches.pending.size === 0;
  const work = executeFlush(touches, touch, claim, clock);
  try {
    context.waitUntil(work);
  } catch (error) {
    touches.inFlight.delete(claim.lease);
    throw error;
  }
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function scheduleFlush(
  touches: PatTouches,
  context: Pick<WaitUntil, 'waitUntil'>,
  touch: (patIds: readonly string[]) => Promise<void>,
  now: number,
  clock: () => number
): void {
  if (touches.pending.size === 0 || touches.flushOwner !== null) return;
  const lease = touches.nextLease;
  touches.nextLease += 1;
  touches.flushOwner = { lease, since: now };
  try {
    const work = delay(PAT_TOUCH_FLUSH_DELAY_MS)
      .then(() => {
        if (touches.flushOwner?.lease !== lease) return;
        touches.flushOwner = null;
        const claim = claimFlush(touches, clock());
        if (claim === null) return;
        return executeFlush(touches, touch, claim, clock, MAX_CHAINED_FLUSHES);
      })
      .catch(patTouchFailure);
    context.waitUntil(work);
  } catch (error) {
    if (touches.flushOwner?.lease === lease) touches.flushOwner = null;
    throw error;
  }
}

/** One statement through the shared identity-store config; no write when the row is recent. */
export async function touchPatLastUsed(
  connectionString: string,
  context: WaitUntil,
  patIds: string | readonly string[]
): Promise<void> {
  const ids = normalizeIds(patIds);
  if (ids.length === 0) return;
  await withIdentityStore(connectionString, context, store =>
    store.drizzle(db =>
      db
        .update(personalAccessTokens)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            inArray(personalAccessTokens.id, ids),
            eq(personalAccessTokens.status, 'active'),
            sql`(${personalAccessTokens.lastUsedAt} is null
                 or ${personalAccessTokens.lastUsedAt} < ${LAST_USED_CUTOFF})`
          )
        )
    )
  );
}

/** A scheduler over an explicit touch, with its own memory and clock, for tests. */
export function patTouchScheduler(
  context: Pick<WaitUntil, 'waitUntil'>,
  touch: (patIds: readonly string[]) => Promise<void>,
  touches: PatTouches,
  now: () => number
): (patId: string) => void {
  return patId => {
    try {
      const startedAt = now();
      pruneTouches(touches, startedAt);
      if (touches.pending.size >= PAT_TOUCH_BATCH_SIZE) {
        if (!startFlush(touches, context, touch, startedAt, now)) {
          scheduleFlush(touches, context, touch, startedAt, now);
        }
      }

      const last = touches.lastTouched.get(patId);
      if (last !== undefined && startedAt - last < PAT_TOUCH_INTERVAL_MS) {
        // A hit refreshes recency without extending its original hourly admission timestamp.
        touches.lastTouched.delete(patId);
        touches.lastTouched.set(patId, last);
        if (touches.pending.size > 0 && touches.flushOwner === null) {
          scheduleFlush(touches, context, touch, startedAt, now);
        }
        return;
      }

      if (touches.pending.size >= PAT_TOUCH_BATCH_SIZE) {
        // Saturated: drop before admitting so the remembered set stays bounded.
        return;
      }

      if (last === undefined && touches.lastTouched.size >= PAT_TOUCH_MEMORY) {
        const oldest = touches.lastTouched.keys().next().value;
        if (oldest !== undefined) touches.lastTouched.delete(oldest);
      }
      if (last !== undefined) touches.lastTouched.delete(patId);
      touches.lastTouched.set(patId, startedAt);
      touches.pending.add(patId);

      if (touches.pending.size >= PAT_TOUCH_BATCH_SIZE) {
        if (!startFlush(touches, context, touch, startedAt, now)) {
          scheduleFlush(touches, context, touch, startedAt, now);
        }
      } else {
        scheduleFlush(touches, context, touch, startedAt, now);
      }
    } catch (error) {
      patTouchFailure(error);
    }
  };
}

type BatchTouch = (
  connectionString: string,
  context: WaitUntil,
  ids: readonly string[]
) => Promise<void>;

/**
 * Keeps the identity-store client cleanup inside the flushing waitUntil chain instead of
 * registering work on the request context asynchronously after the handler returned.
 */
function scopedBatchTouch(connectionString: string, touch: BatchTouch) {
  return (ids: readonly string[]): Promise<void> => {
    const cleanups: Promise<unknown>[] = [];
    const scoped: WaitUntil = { waitUntil: promise => void cleanups.push(promise) };
    return touch(connectionString, scoped, ids).finally(async () => {
      await Promise.allSettled(cleanups);
    });
  };
}

/**
 * The background `last_used_at` touch for `/internal/pat/lookup`. It is a no-op when the identity
 * store is not bound, and returns a scheduler that never throws: the lookup's answer is already
 * formed before it is called.
 */
export function patLastUsedTouch(
  env: Pick<Env, 'IDENTITY_STORE'>,
  context: WaitUntil,
  touches: PatTouches = ISOLATE_TOUCHES,
  now: () => number = Date.now
): (patId: string) => void {
  const binding = env.IDENTITY_STORE;
  if (binding === undefined) return () => undefined;
  return patTouchScheduler(
    context,
    scopedBatchTouch(binding.connectionString, touchPatLastUsed),
    touches,
    now
  );
}

/** One statement through the shared identity-store config; no write when the key was used recently. */
export async function touchBotKeyLastUsed(
  connectionString: string,
  context: WaitUntil,
  botKeyIds: string | readonly string[]
): Promise<void> {
  const ids = normalizeIds(botKeyIds);
  if (ids.length === 0) return;
  await withIdentityStore(connectionString, context, store =>
    store.drizzle(db =>
      db
        .update(orgBotKeys)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            inArray(orgBotKeys.id, ids),
            inArray(orgBotKeys.status, ['active', 'kept', 'flagged']),
            sql`(${orgBotKeys.lastUsedAt} is null
                 or ${orgBotKeys.lastUsedAt} < ${LAST_USED_CUTOFF})`
          )
        )
    )
  );
}

const ISOLATE_BOT_TOUCHES = patTouches();

/** The background `last_used_at` touch for the org bot key lookup. */
export function botKeyLastUsedTouch(
  env: Pick<Env, 'IDENTITY_STORE'>,
  context: WaitUntil,
  touches: PatTouches = ISOLATE_BOT_TOUCHES,
  now: () => number = Date.now
): (botKeyId: string) => void {
  const binding = env.IDENTITY_STORE;
  if (binding === undefined) return () => undefined;
  return patTouchScheduler(
    context,
    scopedBatchTouch(binding.connectionString, touchBotKeyLastUsed),
    touches,
    now
  );
}
