import { z } from 'zod';

import {
  type BoundedSessionStoreConfig,
  readBoundedSessionList,
  updateBoundedSessionList,
} from '@/lib/persist/bounded-session-store';

/**
 * Bounded, per-user memory of delivery failures the user already resolved by
 * retrying, keyed by session. The SDK clears the failed footer locally when a
 * retry is accepted, but the Durable Object replays its stored events on the
 * next open — including the original `cloud.message.failed` — so without this
 * the footer returns after a relaunch (`MUST stop showing after a successful
 * retry`, `.specs/cloud-agent-session.md` Errors 3).
 *
 * Scope and retirement reuse the read cache: the blob lives in
 * `readCacheScope(userId)`, so sign-out's `cache:<userId>:` prefix clear
 * removes it and a `SCHEMA_VERSION` bump retires it without extra cleanup. The
 * item key is `resolved-delivery:<sessionId>`.
 *
 * Every failure is swallowed: this is a footer-suppression hint, never a
 * source of truth, so an unreadable or unwritable entry must never affect the
 * open or the retry path.
 */

/** At most this many resolved ids per session; the oldest are evicted. */
export const RESOLVED_DELIVERY_MAX_IDS = 100;

/**
 * At most this many sessions keep a recorded resolution per user. Like the
 * transcript cache, the scope is otherwise cleared only on sign-out, so
 * without a cap a long-lived install would accumulate one entry per session
 * the user ever retried.
 */
export const RESOLVED_DELIVERY_MAX_SESSIONS = 20;

const resolvedDeliveryStore: BoundedSessionStoreConfig<string> = {
  keyPrefix: 'resolved-delivery:',
  maxIds: RESOLVED_DELIVERY_MAX_IDS,
  maxSessions: RESOLVED_DELIVERY_MAX_SESSIONS,
  schema: z.array(z.string().min(1)),
};

/** Reads the resolved delivery-failure ids for a session; `[]` on any miss. */
export function readResolvedDeliveryFailures(
  userId: string,
  sessionId: string
): Promise<readonly string[]> {
  return readBoundedSessionList(resolvedDeliveryStore, userId, sessionId);
}

/**
 * Identity a resolution is written under. `userId` scopes the entry;
 * `authEpoch` is captured when the owning session manager is created, so the
 * write is refused once a sign-out/sign-in moves it.
 */
export type ResolvedDeliveryFailureOwner = {
  userId: string;
  authEpoch: number;
};

/**
 * Records one resolved delivery failure for a session. Refused while sign-out
 * is active or the owner's `authEpoch` has moved, and bounded to
 * {@link RESOLVED_DELIVERY_MAX_IDS} (oldest first). Never throws.
 *
 * The read-modify-write is serialized per user and session through
 * `chainSave` (the same pattern as `drafts.ts`): `persistResolvedDeliveryFailure`
 * is fired without awaiting per retry, so two overlapping calls would
 * otherwise both read the pre-write list and the later write would drop the
 * earlier id — restoring its footer after a relaunch.
 */
export async function persistResolvedDeliveryFailure(
  owner: ResolvedDeliveryFailureOwner,
  sessionId: string,
  messageId: string
): Promise<void> {
  await updateBoundedSessionList(resolvedDeliveryStore, {
    owner,
    sessionId,
    messageId,
    // A retry that resolved twice is already recorded; another write would
    // only churn the entry.
    update: existing => (existing.includes(messageId) ? null : [...existing, messageId]),
  });
}
