import { requireOptionalNativeModule } from 'expo';
import { z } from 'zod';

import { type FollowScope } from '@/lib/glanceable/scope';

import SESSION_CARD_CONTRACT from './session-notification-contract.json';

/**
 * The session-notification half of the local `ActiveAgentsLiveUpdate` native
 * module: one followed session's ongoing notification
 * (`.specs/mobile-session-live-activity.md` "Android").
 *
 * The cards cross the bridge as JSON text: Expo's record converter rejects a
 * null inside an object argument, and a card carries nullable fields. This file
 * owns the bridge only; the native module owns the notification id, the silent
 * channel, the actions, and the Live Update promotion.
 */

/** The account and organization a card was followed under. */
export type SessionCardScope = FollowScope;

/** One followed session's notification, as the native module draws it. */
export type SessionNotificationCard = {
  sessionId: string;
  /**
   * The account the card was followed under. Native storage keeps it with the
   * card so a restore can tell two accounts in one organization apart; it is
   * never drawn.
   */
  userId: string | null;
  /** The scope the card was followed in; null for Personal. */
  organizationId: string | null;
  title: string;
  text: string;
  subText: string | null;
  /**
   * One line that only the expanded notification shows, under the text: the
   * cost so far. The collapsed header never carries it.
   */
  expandedText: string | null;
  /**
   * The status chip of a promoted Live Update: the wait or wake time that fits
   * one short line, else null.
   */
  compactText: string | null;
  openLabel: string;
  openUrl: string;
  /** Approve is added only when `approvalKey` names the request the card shows. */
  approveLabel: string | null;
  approvalKey: string | null;
  /**
   * True only when the card shows the waiting permission's full command. A
   * restored card from an earlier build has no such marker, so it keeps Open
   * alone and its cached approval does not act headlessly.
   */
  approveCommandShown: boolean;
  /**
   * The state time, in epoch milliseconds; absent when none is known. Only
   * a Working card uses it for the system timer. Other cards name the
   * absolute time in their text and clear the system timestamp.
   */
  whenMs: number;
  /**
   * True while the card counts up from `whenMs` on the system clock. The
   * Working card carries no elapsed text of its own: the system timer is the
   * only one that stays right while nothing runs.
   */
  chronometer: boolean;
  /**
   * A Working card with a known activity: the epoch time its quiet window ends,
   * else 0. At that time the native side swaps to `quietText`, and its timer
   * counts from `quietWhenMs` (the last activity). The native side owns this
   * transition so repeated posts serialize identically across it.
   */
  quietAtMs: number;
  quietWhenMs: number;
  quietText: string | null;
  promotion: boolean;
  color: string;
};

/**
 * One stored session card as native storage keeps it. Only the facts the follow
 * lifecycle needs are read back: the session, the account and scope it was
 * followed under, and the approval key the card shows. A card that no longer
 * parses is dropped, which costs one notification.
 */
/**
 * The native store writes an absent optional field as the empty string (Kotlin
 * `toJson`), so both forms read as null here. Without this, a Personal follow
 * (no organization) never matched its scope and was cancelled at every restore.
 */
const storedOptionalStringSchema = z
  .string()
  .nullable()
  .transform(value =>
    value === null || value === SESSION_CARD_CONTRACT.absentOptionalString ? null : value
  );

export type StoredSessionCard = {
  sessionId: string;
  /**
   * The account the card was followed under. A record written before the card
   * kept it has no `userId`, and reads as absent: such a card cannot be placed
   * in a scope, so the restore cancels it.
   */
  userId?: string | null;
  organizationId: string | null;
  approvalKey: string | null;
  /** True only for a card that showed the full permission command. */
  approveCommandShown?: boolean;
  /**
   * Set on a finished card: the epoch time its window ends. It is kept so a
   * teardown can cancel it, and is never followed again.
   */
  finishedUntil?: number;
};

function contractSchema<T>(schema: z.ZodTypeAny): z.ZodType<T> {
  // Computed keys from the shared contract widen to an index signature in
  // TypeScript; zod still validates each field at runtime.
  return schema as z.ZodType<T>;
}

const storedSessionCardSchema = contractSchema<StoredSessionCard>(
  z.object({
    [SESSION_CARD_CONTRACT.keys.sessionId]: z.string().min(1),
    [SESSION_CARD_CONTRACT.keys.userId]: storedOptionalStringSchema.optional(),
    [SESSION_CARD_CONTRACT.keys.organizationId]: storedOptionalStringSchema,
    [SESSION_CARD_CONTRACT.keys.approvalKey]: storedOptionalStringSchema,
    [SESSION_CARD_CONTRACT.keys.approveCommandShown]: z.boolean().optional(),
    [SESSION_CARD_CONTRACT.finishedUntilKey]: z.number().optional(),
  })
);

const storedSessionCardsSchema = z.array(z.unknown());

type SessionNotificationNativeModule = {
  postSession(cardJson: string, dismissAfterMs: number): void;
  dismissSession(sessionId: string): void;
  restoreSession(sessionId: string): void;
  clearSessionApproval(sessionId: string, approvalKey: string): void;
  pruneSessions(keepJson: string): void;
  getSessionCards(): string;
};

const nativeModule =
  requireOptionalNativeModule<SessionNotificationNativeModule>('ActiveAgentsLiveUpdate');

/** Encode a card with the wire keys from the shared Android/JS contract. */
function serializeSessionCard(card: SessionNotificationCard): string {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(SESSION_CARD_CONTRACT.keys).map(
        ([field, key]) => [key, card[field as keyof SessionNotificationCard]] as const
      )
    )
  );
}

/** Post or update one followed session's ongoing notification. */
export function postSessionCard(card: SessionNotificationCard, dismissAfterMs = 0): void {
  nativeModule?.postSession(serializeSessionCard(card), dismissAfterMs);
}

export function restoreSessionCard(sessionId: string): void {
  nativeModule?.restoreSession(sessionId);
}

/** Cancel one session's notification and forget its stored card. */
export function dismissSessionCard(sessionId: string): void {
  nativeModule?.dismissSession(sessionId);
}

/**
 * Clear Approve from a restored session's stored card when it still shows the
 * answered request, then repost the card and retire the old action record.
 */
export function clearSessionApproval(sessionId: string, approvalKey: string): void {
  nativeModule?.clearSessionApproval(sessionId, approvalKey);
}

/**
 * Cancel every stored session card whose id is not in `keep`. The app calls this
 * after a restart or a scope change, so a notification the app no longer counts
 * cannot stay in the shade.
 */
export function pruneSessionCards(keep: readonly string[]): void {
  nativeModule?.pruneSessions(JSON.stringify(keep));
}

/**
 * The session cards the native module still stores, as the app posted them.
 * Native storage is authoritative: a notification outlives the process that
 * posted it, so a fresh process rebuilds the followed set from here.
 */
export function getStoredSessionCards(): StoredSessionCard[] {
  try {
    const parsed = storedSessionCardsSchema.safeParse(
      JSON.parse(nativeModule?.getSessionCards() ?? '[]')
    );
    if (!parsed.success) {
      return [];
    }
    // One unreadable record must not hide the others: dropping every card would
    // cancel the notifications the app still counts.
    const cards: StoredSessionCard[] = [];
    for (const value of parsed.data) {
      const card = storedSessionCardSchema.safeParse(value);
      if (card.success) {
        cards.push(card.data);
      }
    }
    return cards;
  } catch {
    return [];
  }
}
