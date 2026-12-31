/**
 * The app-owned needs-input notification's identity and what the OS says about
 * it, split out of `needs-input-notification.ts` so the plan and the marker each
 * stay inside the line budget.
 *
 * `posted` is the app's own memory; the OS is the authority on whether the
 * notification is still on screen, because a swipe never reaches the app.
 */

import { type NeedsInputAttentionKind, type NotificationPreviews } from '@kilocode/notifications';
import * as Notifications from 'expo-notifications';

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

export type PostedNeedsInputEntry = {
  /** The notification row this entry stands for, when a plan staged one. */
  row: NeedsInputNotificationRow | null;
  /** Whether the OS confirmed the post; false for an in-flight optimistic row. */
  posted: boolean;
};

// The single source of truth for app-owned needs-input notification state: the
// rows plans diff against and whether the post is confirmed on screen. In-memory
// like the mount's previous notified set: a fresh process posts nothing until
// the cached rows raise again, so a restart can only under-report (a duplicate
// server push may show once), never suppress a raise that has no notification.
const postedNotifications = new Map<string, PostedNeedsInputEntry>();

// Bumped at an account boundary so async work from the previous account cannot
// write into or resurrect rows for the next one.
let presentationEpoch = 0;

export function getNeedsInputPresentationEpoch(): number {
  return presentationEpoch;
}

export function getPostedNeedsInputEntry(kiloSessionId: string): PostedNeedsInputEntry | undefined {
  return postedNotifications.get(kiloSessionId);
}

/** The rows plans diff against, including optimistic posts still in flight. */
export function getPostedNeedsInputRows(): NeedsInputNotificationRow[] {
  const rows: NeedsInputNotificationRow[] = [];
  for (const entry of postedNotifications.values()) {
    if (entry.row !== null) {
      rows.push(entry.row);
    }
  }
  return rows;
}

/**
 * Record that the app's own notification for this session reached the OS. The
 * optional row keeps the posting plan's row, and a different newer staged row
 * for the same session is never clobbered by an older in-flight post.
 */
export function markNeedsInputPosted(kiloSessionId: string, row?: NeedsInputNotificationRow): void {
  const existing = postedNotifications.get(kiloSessionId);
  if (row !== undefined && existing?.row != null && existing.row !== row) {
    return;
  }
  postedNotifications.set(kiloSessionId, {
    row: row ?? existing?.row ?? null,
    posted: true,
  });
}

/** Drop the posted marker once the raise's presentation is gone (result or dismissal). */
export function clearPostedNeedsInputNotification(kiloSessionId: string): void {
  postedNotifications.delete(kiloSessionId);
}

// The result of an inline reply to a notification the app did not post (a
// server push), by session. The result replaces that notification in place,
// under its OS-assigned identifier, so the session's own identifier does not
// name it. The plan retires it with the session's raise. In-memory like the
// posted marker: a fresh process has none to retire.
const replyResults = new Map<string, string>();

/** Drop the in-memory presentation markers at an account boundary. */
export function clearNeedsInputPresentationState(): void {
  presentationEpoch += 1;
  postedNotifications.clear();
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

export type NeedsInputPresentationPlan = {
  publish: readonly NeedsInputNotificationRow[];
  dismiss: readonly string[];
};

export type NeedsInputPresentationResult = {
  published: readonly NeedsInputNotificationRow[];
  dismissed: readonly string[];
};

/** What an optimistic commit removed, kept so the applier can reconcile failures. */
export type NeedsInputPlanCommit = {
  epoch: number;
  dropped: readonly NeedsInputNotificationRow[];
};

/**
 * Commit a plan optimistically into the single store before the native calls
 * resolve, so an immediate re-plan does not re-post what is already on its way.
 */
export function commitNeedsInputPlan(plan: NeedsInputPresentationPlan): NeedsInputPlanCommit {
  const epoch = presentationEpoch;
  const previous = getPostedNeedsInputRows();
  const dismissed = new Set<string>();
  for (const identifier of plan.dismiss) {
    const sessionId = needsInputSessionOfIdentifier(identifier);
    if (sessionId !== null) {
      dismissed.add(sessionId);
    }
  }
  const republished = new Set(plan.publish.map(row => row.sessionId));
  const dropped = previous.filter(
    row => dismissed.has(row.sessionId) || republished.has(row.sessionId)
  );
  for (const sessionId of dismissed) {
    postedNotifications.delete(sessionId);
  }
  for (const row of plan.publish) {
    postedNotifications.set(row.sessionId, { row, posted: false });
  }
  return { epoch, dropped };
}

/**
 * Correct the optimistic commit with what the native layer actually did. A
 * failed dismissal leaves the previous row on screen; a failed post is dropped
 * unless the previous row still belongs there, and rows externally cleared or
 * replaced while apply was in flight are never resurrected.
 */
export function reconcileNeedsInputPlan(
  commit: NeedsInputPlanCommit,
  plan: NeedsInputPresentationPlan,
  result: NeedsInputPresentationResult
): void {
  if (commit.epoch !== presentationEpoch) {
    return;
  }
  const published = new Set(result.published);
  const dismissed = new Set(result.dismissed);
  const failedPosts = plan.publish.filter(row => !published.has(row));
  const ownedFailedSessions = new Set<string>();
  for (const row of failedPosts) {
    const entry = postedNotifications.get(row.sessionId);
    if (entry?.row === row) {
      ownedFailedSessions.add(row.sessionId);
      postedNotifications.delete(row.sessionId);
    }
  }
  const failedPostSessions = new Set(failedPosts.map(row => row.sessionId));
  const dismissIdentifiers = new Set(plan.dismiss);
  for (const row of commit.dropped) {
    const identifier = notificationIdentifierForSession(row.sessionId);
    const restore =
      !dismissed.has(identifier) &&
      !postedNotifications.has(row.sessionId) &&
      (dismissIdentifiers.has(identifier) ||
        (failedPostSessions.has(row.sessionId) && ownedFailedSessions.has(row.sessionId)));
    if (restore) {
      postedNotifications.set(row.sessionId, { row, posted: true });
    }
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
 * An in-flight optimistic post is not on screen yet, so it reads `absent`
 * without querying or clearing the staged row. A read that throws reports
 * `unknown` and suppresses nothing.
 */
export async function readNeedsInputPresentation(
  kiloSessionId: string
): Promise<NeedsInputPresentation> {
  const entry = postedNotifications.get(kiloSessionId);
  if (entry === undefined || !entry.posted) {
    return 'absent';
  }
  const identifier = notificationIdentifierForSession(kiloSessionId);
  try {
    const presented = await Notifications.getPresentedNotificationsAsync();
    if (presented.some(notification => notification.request.identifier === identifier)) {
      return 'presented';
    }
    if (postedNotifications.get(kiloSessionId) === entry) {
      postedNotifications.delete(kiloSessionId);
    }
    return 'absent';
  } catch {
    return 'unknown';
  }
}
