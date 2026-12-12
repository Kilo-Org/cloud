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

/** The most PAT ids one isolate remembers; the oldest leaves first, so memory stays bounded. */
export const PAT_TOUCH_MEMORY = 4_096;

/** The most background touches one isolate runs at once; a burst drops excess best-effort work. */
export const MAX_IN_FLIGHT_TOUCHES = 4;

/**
 * How long a started touch holds its in-flight slot at most. Workers can cancel the work of a
 * request whose client went away, and a cancelled touch's promises never settle, so its `finally`
 * never runs; the slot then lapses here instead of staying taken for the life of the isolate.
 */
export const PAT_TOUCH_LEASE_MS = 30_000;

export type PatTouches = {
  lastTouched: Map<string, number>;
  /** Started touches, keyed by lease, valued at their start; leases past the timeout no longer count. */
  inFlight: Map<number, number>;
  nextLease: number;
};

export function patTouches(): PatTouches {
  return { lastTouched: new Map(), inFlight: new Map(), nextLease: 0 };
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

/**
 * Admits one touch per `patId` per hour and evicts the oldest remembered id at the cap. The hour
 * is recorded before the write starts: a failed touch then retries after the hour rather than on
 * every lookup, so a database outage cannot multiply the connections it opens.
 */
function admit(touches: PatTouches, patId: string, now: number): boolean {
  const last = touches.lastTouched.get(patId);
  if (last !== undefined && now - last < PAT_TOUCH_INTERVAL_MS) return false;
  if (last === undefined && touches.lastTouched.size >= PAT_TOUCH_MEMORY) {
    const oldest = touches.lastTouched.keys().next().value;
    if (oldest !== undefined) touches.lastTouched.delete(oldest);
  }
  touches.lastTouched.set(patId, now);
  return true;
}

/** One statement through the shared identity-store config; it writes nothing when the row is recent. */
export async function touchPatLastUsed(
  connectionString: string,
  context: WaitUntil,
  patId: string
): Promise<void> {
  await withIdentityStore(connectionString, context, store =>
    store.drizzle(db =>
      db
        .update(personalAccessTokens)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(personalAccessTokens.id, patId),
            eq(personalAccessTokens.status, 'active'),
            sql`(${personalAccessTokens.lastUsedAt} is null
                 or ${personalAccessTokens.lastUsedAt} < now() - interval '1 hour')`
          )
        )
    )
  );
}

/** A scheduler over an explicit touch, with its own memory and clock, for tests. */
export function patTouchScheduler(
  context: Pick<WaitUntil, 'waitUntil'>,
  touch: (patId: string) => Promise<void>,
  touches: PatTouches,
  now: () => number
): (patId: string) => void {
  return patId => {
    try {
      const startedAt = now();
      for (const [lease, since] of touches.inFlight) {
        if (startedAt - since >= PAT_TOUCH_LEASE_MS) touches.inFlight.delete(lease);
      }
      if (touches.inFlight.size >= MAX_IN_FLIGHT_TOUCHES) return;
      const lease = touches.nextLease;
      touches.nextLease += 1;
      touches.inFlight.set(lease, startedAt);
      if (!admit(touches, patId, startedAt)) {
        touches.inFlight.delete(lease);
        return;
      }
      context.waitUntil(
        touch(patId)
          .catch(patTouchFailure)
          .finally(() => touches.inFlight.delete(lease))
      );
    } catch (error) {
      patTouchFailure(error);
    }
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
    patId => touchPatLastUsed(binding.connectionString, context, patId),
    touches,
    now
  );
}

/** One statement through the shared identity-store config; no write when the key was used recently. */
export async function touchBotKeyLastUsed(
  connectionString: string,
  context: WaitUntil,
  botKeyId: string
): Promise<void> {
  await withIdentityStore(connectionString, context, store =>
    store.drizzle(db =>
      db
        .update(orgBotKeys)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(orgBotKeys.id, botKeyId),
            inArray(orgBotKeys.status, ['active', 'kept', 'flagged']),
            sql`(${orgBotKeys.lastUsedAt} is null
                 or ${orgBotKeys.lastUsedAt} < now() - interval '1 hour')`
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
    botKeyId => touchBotKeyLastUsed(binding.connectionString, context, botKeyId),
    touches,
    now
  );
}
