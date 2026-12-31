/**
 * The app-owned needs-input notification's identity and what the OS says about
 * it, split out of `needs-input-notification.ts` so the plan and the marker each
 * stay inside the line budget.
 *
 * `posting` the marker is the app's own memory; the OS is the authority on
 * whether the notification is still on screen, because a swipe never reaches the
 * app.
 */

import * as Notifications from 'expo-notifications';

import { type NeedsInputAttentionKind, type NotificationPreviews } from '@kilocode/notifications';

/** One published notification, as the next plan remembers it. */
export type NeedsInputNotificationRow = {
  sessionId: string;
  title: string;
  kind: NeedsInputAttentionKind;
  /**
   * The raise this post presents: the cached row's own status time, or null
   * when it carries none. The posted actions answer this raise.
   */
  raiseId: string | null;
  prUrl: string | null;
  organizationId: string | null;
  /**
   * The preview mode the notification was posted with, so a preference change
   * re-posts the standing notification with the new copy instead of leaving the
   * previous copy in place.
   */
  previews: NotificationPreviews;
};

const IDENTIFIER_PREFIX = 'needs-input:';

/** The identifier a session's needs-input notification is posted and replaced under. */
export function notificationIdentifierForSession(kiloSessionId: string): string {
  return `${IDENTIFIER_PREFIX}${kiloSessionId}`;
}

/**
 * True when a notification request identifier belongs to the app's own
 * needs-input post. The foreground handler reads it so it can suppress the
 * server's attention push without suppressing the app's own notification,
 * which carries the same parsed payload (both must dispatch the same actions).
 */
export function isAppOwnedNeedsInputNotification(identifier: string | null | undefined): boolean {
  return (identifier ?? '').startsWith(IDENTIFIER_PREFIX);
}

/** The session an app-owned identifier belongs to, or null for another notification. */
export function needsInputSessionOfIdentifier(identifier: string): string | null {
  return identifier.startsWith(IDENTIFIER_PREFIX)
    ? identifier.slice(IDENTIFIER_PREFIX.length)
    : null;
}

// The sessions whose app-owned needs-input notification is posted, with the row
// the planner remembers for each. In-memory like the mount's notified set: a
// fresh process posts nothing until the cached rows raise again, so a restart
// can only under-report (a duplicate server push may show once), never suppress
// a raise that has no notification.
const postedNeedsInput = new Map<string, NeedsInputNotificationRow | null>();
// Bumped on every write to the registry, so an async completion can tell
// whether the entry it read or optimistically committed is still current.
const postedNeedsInputVersions = new Map<string, number>();
let postedNeedsInputEpoch = 0;

function postedNeedsInputVersion(kiloSessionId: string): string {
  return `${postedNeedsInputEpoch}:${postedNeedsInputVersions.get(kiloSessionId) ?? 0}`;
}

function bumpPostedNeedsInputVersion(kiloSessionId: string): void {
  postedNeedsInputVersions.set(
    kiloSessionId,
    (postedNeedsInputVersions.get(kiloSessionId) ?? 0) + 1
  );
}

/** Record that the app's own notification for this session reached the OS. */
export function markNeedsInputPosted(kiloSessionId: string, row?: NeedsInputNotificationRow): void {
  postedNeedsInput.set(kiloSessionId, row ?? null);
  bumpPostedNeedsInputVersion(kiloSessionId);
}

/** The current version token for a session's posted entry. */
export function getPostedNeedsInputVersion(kiloSessionId: string): string {
  return postedNeedsInputVersion(kiloSessionId);
}

/**
 * Record a post only while the session's posted entry still matches the
 * version the publish started from: a newer plan's entry or a cleared marker
 * must not be clobbered by a late completion.
 */
export function markNeedsInputPostedIfVersion(
  kiloSessionId: string,
  expectedVersion: string,
  row?: NeedsInputNotificationRow
): boolean {
  if (postedNeedsInputVersion(kiloSessionId) !== expectedVersion) {
    return false;
  }
  postedNeedsInput.set(kiloSessionId, row ?? null);
  bumpPostedNeedsInputVersion(kiloSessionId);
  return true;
}

/** Drop the posted marker once the raise's presentation is gone (result or dismissal). */
export function clearPostedNeedsInputNotification(kiloSessionId: string): void {
  postedNeedsInput.delete(kiloSessionId);
  // Bump even when no row was present: an in-flight post must not resurrect a
  // marker this clear raced with.
  bumpPostedNeedsInputVersion(kiloSessionId);
}

/** The posted rows the planner remembers, in the order they were committed. */
export function getPostedNeedsInputRows(): NeedsInputNotificationRow[] {
  const rows: NeedsInputNotificationRow[] = [];
  for (const row of postedNeedsInput.values()) {
    if (row !== null) {
      rows.push(row);
    }
  }
  return rows;
}

/** Replace the posted registry with the planner's committed set. */
export function replacePostedNeedsInputRows(rows: readonly NeedsInputNotificationRow[]): void {
  const affected = new Set([...postedNeedsInput.keys(), ...rows.map(row => row.sessionId)]);
  for (const kiloSessionId of affected) {
    bumpPostedNeedsInputVersion(kiloSessionId);
  }
  postedNeedsInput.clear();
  for (const row of rows) {
    postedNeedsInput.set(row.sessionId, row);
  }
}

// The result of an inline reply to a notification the app did not post (a
// server push), by session. The result replaces that notification in place,
// under its OS-assigned identifier, so the session's own identifier does not
// name it. The plan retires it with the session's raise. In-memory like the
// posted marker: a fresh process has none to retire.
const replyResults = new Map<string, string>();

/** Drop the in-memory presentation markers at an account boundary. */
export function clearNeedsInputPresentationState(): void {
  postedNeedsInputEpoch += 1;
  postedNeedsInput.clear();
  replyResults.clear();
}

/** Record that a reply's result is on screen under an identifier the session does not own. */
export function markNeedsInputReplyResult(kiloSessionId: string, identifier: string): void {
  replyResults.set(kiloSessionId, identifier);
}

/**
 * Dismiss the session's recorded reply result, when it has one: it belongs to
 * the session's raise, so it ends with it. A failure goes to `report` and the
 * raise's own dismissal or post carries on.
 */
export async function retireNeedsInputReplyResult(
  kiloSessionId: string,
  report: (error: unknown) => void
): Promise<void> {
  const identifier = replyResults.get(kiloSessionId);
  if (identifier === undefined) {
    return;
  }
  replyResults.delete(kiloSessionId);
  try {
    await Notifications.dismissNotificationAsync(identifier);
  } catch (error) {
    report(error);
  }
}

/**
 * What the OS says about the app's own needs-input notification for a session.
 * `unknown` means the OS could not be asked; a caller must never withhold a
 * presentation on `unknown`.
 */
export type NeedsInputPresentation = 'presented' | 'absent' | 'unknown';

/**
 * Whether the app's own needs-input notification is on screen right now.
 *
 * The marker alone cannot answer this: the user can swipe the notification away
 * and the SDK exposes no dismissal listener, so a stale marker would suppress the
 * server's attention push for a raise that then has no notification at all. The
 * marker is verified against the OS and dropped when the OS no longer holds it.
 * A read that throws reports `unknown` and suppresses nothing.
 */
export async function readNeedsInputPresentation(
  kiloSessionId: string
): Promise<NeedsInputPresentation> {
  if (!postedNeedsInput.has(kiloSessionId)) {
    return 'absent';
  }
  const version = postedNeedsInputVersion(kiloSessionId);
  const identifier = notificationIdentifierForSession(kiloSessionId);
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    if (presented.some(notification => notification.request.identifier === identifier)) {
      return 'presented';
    }
    // The OS answered about the post this read started with. Only drop that
    // entry: a newer post recorded while the query was in flight stays.
    if (postedNeedsInputVersion(kiloSessionId) === version) {
      postedNeedsInput.delete(kiloSessionId);
      bumpPostedNeedsInputVersion(kiloSessionId);
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}
