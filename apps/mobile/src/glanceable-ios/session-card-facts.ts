/**
 * The facts comparison and the stale window of one followed session's card,
 * split out of `session-follow.ts` so each module stays inside the line
 * budget. Both are pure: they read a content state and a tray row only.
 */

import { parseTimestamp } from '@kilocode/app-shared/utils';
import {
  SESSION_LIVE_ACTIVITY_CONTENT_STATE_FIELDS,
  sessionCardStaleAtMs,
  type SessionLiveActivityContentState,
  type SessionLiveActivityRow,
} from '@kilocode/notifications/schemas';

import { areStructuredValuesEqual } from '@/lib/structural-equality';

import { SESSION_CARD_STALE_AFTER_SECONDS } from './session-card-press';
import { type SessionLiveActivityProps } from './session-live-activity';

/**
 * The content fields the card draws: everything in the shared schema except
 * the local update stamp, which moves on every rebuild even when nothing drawn
 * changed.
 */
const DRAWN_CONTENT_FIELDS = SESSION_LIVE_ACTIVITY_CONTENT_STATE_FIELDS.filter(
  field => field !== 'updatedAt'
);

function sameContentField(a: unknown, b: unknown): boolean {
  return areStructuredValuesEqual(a ?? null, b ?? null);
}

/** The facts the card draws; a change in anything else is not an update (spec "Updates" rule 2). */
export function drawsSame(
  a: SessionLiveActivityProps | null,
  b: SessionLiveActivityProps
): boolean {
  if (a === null) {
    return false;
  }
  return DRAWN_CONTENT_FIELDS.every(field => sameContentField(a[field], b[field]));
}

/**
 * The number of seconds until the card can no longer claim to be current.
 * ActivityKit takes a duration, so a working card ends its window five minutes
 * after the last activity the server reported; that is what lets a card whose
 * agent stopped reporting activity reach the quiet warning with no push for
 * the clock alone. Every other card keeps the shared stale window.
 */
export function sessionCardStaleAfterSeconds(
  content: SessionLiveActivityContentState | SessionLiveActivityProps,
  nowMs: number = Date.now()
): number {
  const defaultStaleAtMs = nowMs + SESSION_CARD_STALE_AFTER_SECONDS * 1000;
  const staleAtMs = sessionCardStaleAtMs(content, defaultStaleAtMs);
  return Math.max(0, Math.floor((staleAtMs - nowMs) / 1000));
}

/**
 * True when the row describes a state older than the one the card shows. A
 * server push can land before the tray catches up, and the stale row must not
 * undo it (or drop the approval key it carried).
 */
export function isOlderThanCard(
  row: SessionLiveActivityRow,
  card: SessionLiveActivityProps | null
): boolean {
  const rowAt =
    row.statusUpdatedAt == null ? Number.NaN : parseTimestamp(row.statusUpdatedAt).getTime();
  const cardAt =
    card?.statusSince == null ? Number.NaN : parseTimestamp(card.statusSince).getTime();
  return Number.isFinite(rowAt) && Number.isFinite(cardAt) && rowAt < cardAt;
}
