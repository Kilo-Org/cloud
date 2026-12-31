import { requireOptionalNativeModule } from 'expo';
import { z } from 'zod';

import SESSION_CARD_CONTRACT from '../../modules/active-agents-live-update/session-card-contract.json';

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
export type SessionCardScope = { userId: string; organizationId: string | null };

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
   * A Working card that is not quiet yet: the epoch time its quiet window ends,
   * else 0. At that time the native side posts the card again with
   * `quietText`, and its timer counts from `quietWhenMs` (the last activity).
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
 * The native store writes an absent optional field as the encoding this
 * contract names (Kotlin `toJson`), so both forms read as null here. Without
 * this, a Personal follow (no organization) never matched its scope and was
 * cancelled at every restore.
 */
const ABSENT_OPTIONAL_STRING = SESSION_CARD_CONTRACT.encoding.absentOptionalString;

function contractField(name: string) {
  const field = SESSION_CARD_CONTRACT.fields.find(entry => entry.name === name);
  if (!field) {
    throw new Error(`session-card-contract.json is missing field ${name}`);
  }
  return field;
}

function assertStringField(
  field: { name: string; type: string; nullable: boolean },
  nullable: boolean
): void {
  if (field.type !== 'string' || field.nullable !== nullable) {
    throw new Error(
      `session-card-contract.json field ${field.name} does not match the stored card schema`
    );
  }
}

const sessionIdField = contractField('sessionId');
const userIdField = contractField('userId');
const organizationIdField = contractField('organizationId');
const approvalKeyField = contractField('approvalKey');
assertStringField(sessionIdField, false);
assertStringField(userIdField, true);
assertStringField(organizationIdField, true);
assertStringField(approvalKeyField, true);

const storedRequiredStringSchema = z.string();
const storedOptionalStringSchema = z
  .string()
  .nullable()
  .transform(value => (value === null || value === ABSENT_OPTIONAL_STRING ? null : value));
const storedOptionalCardStringSchema = storedOptionalStringSchema.optional();

const finishedUntilField = SESSION_CARD_CONTRACT.storageOnlyFields.find(
  entry => entry.name === 'finishedUntil'
);
if (finishedUntilField?.type !== 'number') {
  throw new Error('session-card-contract.json is missing the finishedUntil storage field');
}

const storedSessionCardSchema = z.object({
  sessionId: storedRequiredStringSchema.pipe(z.string().min(1)),
  /**
   * The account the card was followed under. A record written before the card
   * kept it has no `userId`, and reads as absent: such a card cannot be placed
   * in a scope, so the restore cancels it.
   */
  userId:
    userIdField.stored === 'optional' ? storedOptionalCardStringSchema : storedOptionalStringSchema,
  organizationId: storedOptionalStringSchema,
  approvalKey: storedOptionalStringSchema,
  /**
   * Set on a finished card: the epoch time its window ends. It is kept so a
   * teardown can cancel it, and is never followed again.
   */
  finishedUntil: z.number().optional(),
});

export type StoredSessionCard = z.infer<typeof storedSessionCardSchema>;

const storedSessionCardsSchema = z.array(z.unknown());

type SessionNotificationNativeModule = {
  postSession(cardJson: string, dismissAfterMs: number): void;
  dismissSession(sessionId: string): void;
  restoreSession(sessionId: string): void;
  pruneSessions(keepJson: string): void;
  getSessionCards(): string;
};

const nativeModule =
  requireOptionalNativeModule<SessionNotificationNativeModule>('ActiveAgentsLiveUpdate');

/** Post or update one followed session's ongoing notification. */
export function postSessionCard(card: SessionNotificationCard, dismissAfterMs = 0): void {
  nativeModule?.postSession(JSON.stringify(card), dismissAfterMs);
}

export function restoreSessionCard(sessionId: string): void {
  nativeModule?.restoreSession(sessionId);
}

/** Cancel one session's notification and forget its stored card. */
export function dismissSessionCard(sessionId: string): void {
  nativeModule?.dismissSession(sessionId);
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
