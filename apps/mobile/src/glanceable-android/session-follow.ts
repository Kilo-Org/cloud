/* eslint-disable max-lines -- the followed-notification lifecycle (follow, sync, lock pause/resume, and end) shares one set of live notification and token invariants. */
import { SESSION_CARD_FINISHED_DISMISS_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildSessionLiveActivityContentState,
  type SessionLiveActivityContentState,
  type SessionLiveActivityRow,
} from '@kilocode/notifications/schemas';

import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { runGlanceableApprove } from '@/lib/glanceable/approve-ask';
import { getTerminalBlankEpoch } from '@/lib/glanceable/cleanup';
import {
  type FollowedSessionCounts,
  setFollowedSessionsSource,
} from '@/lib/glanceable/followed-sessions';
import {
  type LockedSessionFollow,
  rememberLockedSessionFollows,
  takeLockedSessionFollows,
} from '@/lib/glanceable/locked-session-follows';
import {
  getLiveActivityEnabled,
  getNotificationPermissionGranted,
} from '@/lib/glanceable/live-activity-switch';
import {
  registerAndroidSessionToken,
  releaseAndroidSessionToken,
  retryAndroidSessionTokens,
  setAndroidSessionScope,
} from '@/lib/glanceable/session-activity-tokens-android';

import { buildSessionNotificationCard } from './session-notification-card';
import {
  dismissSessionCard,
  getStoredSessionCards,
  postSessionCard,
  pruneSessionCards,
  restoreSessionCard,
  type SessionCardScope,
} from './session-notification';

/**
 * The per-session ongoing notification on Android
 * (`.specs/mobile-session-live-activity.md` "Android"). Follow, the store, and
 * the follow lifecycle live here; `session-notification-card.ts` maps the one
 * shared content contract to the notification's copy and times, and the native
 * module owns the notification id, the channel, the actions, and the Live
 * Update promotion.
 */

export const SESSION_FINISHED_DISMISS_MS = SESSION_CARD_FINISHED_DISMISS_MS;

export type SessionFollowContext = SessionCardScope;
export type SessionLiveUpdateContent = SessionLiveActivityContentState;
export type FollowResult = 'started' | 'followed' | 'refused';

/**
 * One followed session. `content` is null for a follow a fresh process rebuilt
 * from native storage: the store keeps the card, not its content, so the next
 * push or tray read supplies it.
 */
type Followed = {
  content: SessionLiveActivityContentState | null;
  approvalKey: string | null;
  ctx: SessionFollowContext;
};

/** The followed sessions this process holds. */
const followed = new Map<string, Followed>();
const listeners = new Set<() => void>();
let revision = 0;

function emit(): void {
  revision += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function getSessionFollowsRevision(): number {
  return revision;
}

export function subscribeSessionFollows(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isSessionFollowed(sessionId: string): boolean {
  return followed.has(sessionId);
}

/** A card that still represents work the user follows. */
function isLiveKind(kind: SessionLiveActivityContentState['statusKind']): boolean {
  return kind !== 'idle' && kind !== 'failed';
}

/** Live counts by status kind of the followed sessions, for the aggregate card. */
export function followedSessionCounts(): FollowedSessionCounts {
  const counts = { running: 0, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 };
  for (const { content } of followed.values()) {
    // A finished or failed session leaves the set when it ends, so only live
    // kinds are counted here.
    if (content !== null && content.statusKind !== 'idle' && content.statusKind !== 'failed') {
      counts[content.statusKind] += 1;
      if (content.awaitingPermission) {
        counts.needsApproval += 1;
      }
    }
  }
  return counts;
}

/** Post or update one followed session's notification from its content. */
function render(content: SessionLiveActivityContentState, ctx: SessionFollowContext): void {
  const stored = followed.get(content.sessionId);
  if (stored?.content != null && content.updatedAt < stored.content.updatedAt) {
    // An out-of-order push must not undo newer content.
    return;
  }
  followed.set(content.sessionId, { content, approvalKey: content.approvalKey, ctx });
  postSessionCard(buildSessionNotificationCard(content, ctx), 0);
  emit();
}

/**
 * Stop following one session: forget it, drop its pending registration, and
 * delete its server row, as every iOS card end releases its token. Every end
 * path runs through this, so no ended follow leaves a row the server keeps
 * pushing to. Resolves once the delete settled, for the headless callers.
 */
async function endFollow(sessionId: string): Promise<void> {
  if (followed.delete(sessionId)) {
    emit();
  }
  await releaseAndroidSessionToken(sessionId);
}

/** Re-post the stored card of one followed session (after an Approve). */
function repost(sessionId: string): void {
  const stored = followed.get(sessionId);
  if (stored?.content != null) {
    postSessionCard(buildSessionNotificationCard(stored.content, stored.ctx), 0);
  }
}

/**
 * Rebuild the followed set from native truth. Each stored card carries the
 * account and organization it was followed under; a card of another account or
 * another scope — including one stored by a build that did not record the
 * account — is cancelled and forgotten. A kept card is followed again — a fresh
 * process starts with an empty set, and a push or tray read for a followed
 * session must still find it — and its registration runs again.
 */
export function restoreFollowedSessionCards(
  ctx: SessionFollowContext | null,
  now: number = Date.now()
): void {
  const stored = getStoredSessionCards();
  const kept = new Map<string, string | null>();
  // A finished card in its window: still in the shade, still cancelable by a
  // teardown, but no longer a follow.
  const finished: string[] = [];
  for (const card of stored) {
    if (ctx === null || card.userId !== ctx.userId || card.organizationId !== ctx.organizationId) {
      dismissSessionCard(card.sessionId);
    } else if (card.finishedUntil === undefined) {
      kept.set(card.sessionId, card.approvalKey);
      restoreSessionCard(card.sessionId);
    } else if (card.finishedUntil > now) {
      finished.push(card.sessionId);
    } else {
      // The window passed: the system removed it (API 26+) or it is still
      // drawn (API 24-25, no timeout). Either way it goes now.
      dismissSessionCard(card.sessionId);
    }
  }
  pruneSessionCards([...kept.keys(), ...finished]);
  let changed = false;
  for (const sessionId of followed.keys()) {
    if (!kept.has(sessionId)) {
      followed.delete(sessionId);
      void releaseAndroidSessionToken(sessionId);
      changed = true;
    }
  }
  if (ctx !== null) {
    for (const [sessionId, approvalKey] of kept) {
      if (!followed.has(sessionId)) {
        followed.set(sessionId, { content: null, approvalKey, ctx });
        changed = true;
      }
    }
  }
  if (changed) {
    emit();
  }
  if (ctx === null) {
    return;
  }
  setAndroidSessionScope(ctx);
  for (const sessionId of kept.keys()) {
    void registerAndroidSessionToken({ sessionId, ...ctx });
  }
}

/** Follow one session from the row the session screen shows. */
export function followSession(
  row: SessionLiveActivityRow,
  ctx: SessionFollowContext,
  now: number = Date.now()
): FollowResult {
  if (followed.has(row.id)) {
    return 'followed';
  }
  const at = new Date(now).toISOString();
  const content = buildSessionLiveActivityContentState(row, {
    // The row carries no approval key; the server's first push adds it.
    approvalKey: null,
    updatedAt: at,
    statusSinceFallback: at,
  });
  if (
    !isLiveKind(content.statusKind) ||
    !getLiveActivityEnabled() ||
    !getNotificationPermissionGranted()
  ) {
    return 'refused';
  }
  return startFollowedNotification(content, ctx);
}

/** Start one notification whose follow policy already allowed it. */
function startFollowedNotification(
  content: SessionLiveActivityContentState,
  ctx: SessionFollowContext
): FollowResult {
  setAndroidSessionScope(ctx);
  render(content, ctx);
  void registerAndroidSessionToken({ sessionId: content.sessionId, ...ctx });
  return 'started';
}

/** Unfollow: cancel the notification at once and release its token. */
export function unfollowSession(sessionId: string): void {
  if (!followed.has(sessionId)) {
    return;
  }
  dismissSessionCard(sessionId);
  void endFollow(sessionId);
}

/**
 * The user dismissed the notification: that is an Unfollow (spec "Android:
 * actions" rule 4). The native receiver already cancelled the card; this stops
 * following the session in this runtime and deletes its server row, so no later
 * update re-posts it. Runs headless, so it resolves only once the delete settled.
 */
export async function unfollowDismissedSession(sessionId: string): Promise<void> {
  dismissSessionCard(sessionId);
  await endFollow(sessionId);
}

/**
 * Opening a session dismisses its finished notification at once (spec "Ending" 1).
 *
 * Only a session this device still follows has a row to release. Any other
 * session either never had a row from this device, or released it when its
 * card ended (every end goes through `endFollow`), so opening it cancels the
 * native card and deletes nothing: a row another surface or device owns must
 * not be touched by a screen visit.
 */
export function dismissFinishedSessionCard(sessionId: string): void {
  const stored = followed.get(sessionId);
  // A rebuilt follow with no content yet still follows live work.
  if (stored !== undefined && (stored.content === null || isLiveKind(stored.content.statusKind))) {
    return;
  }
  dismissSessionCard(sessionId);
  if (stored !== undefined) {
    void endFollow(sessionId);
  }
}

/**
 * Put the followed notifications away for a temporary app lock. Their session,
 * scope, and last ask are kept so `resumeFollowedSessionsAfterUnlock` can start
 * the same follows again once the person unlocks; the notifications themselves
 * end now so no content stays in the shade while the app is locked.
 */
export async function suspendFollowedSessionsForLock(): Promise<void> {
  if (isSignOutActive()) {
    return;
  }
  const blankEpoch = getTerminalBlankEpoch();
  try {
    const records = new Map<string, LockedSessionFollow>();
    for (const [sessionId, entry] of followed) {
      records.set(sessionId, {
        sessionId,
        userId: entry.ctx.userId,
        organizationId: entry.ctx.organizationId,
        approvalKey: entry.approvalKey,
      });
    }
    for (const card of getStoredSessionCards()) {
      if (card.finishedUntil === undefined && card.userId && !records.has(card.sessionId)) {
        records.set(card.sessionId, {
          sessionId: card.sessionId,
          userId: card.userId,
          organizationId: card.organizationId,
          approvalKey: card.approvalKey,
        });
      }
    }
    if (records.size > 0 && !isSignOutActive() && getTerminalBlankEpoch() === blankEpoch) {
      await rememberLockedSessionFollows([...records.values()]);
    }
  } finally {
    endAllSessionCards();
  }
}

/**
 * Start the notifications a temporary app lock put away, from the tray rows
 * that are still live for the current scope. A follow whose session finished
 * or left the tray while the app was locked is not started again.
 */
export async function resumeFollowedSessionsAfterUnlock(
  ctx: SessionFollowContext,
  rows: readonly SessionLiveActivityRow[],
  checkedAt: number = Date.now()
): Promise<void> {
  if (isSignOutActive()) {
    return;
  }
  const blankEpoch = getTerminalBlankEpoch();
  const records = await takeLockedSessionFollows();
  if (
    records === null ||
    records.length === 0 ||
    isSignOutActive() ||
    getTerminalBlankEpoch() !== blankEpoch ||
    !getLiveActivityEnabled() ||
    !getNotificationPermissionGranted()
  ) {
    return;
  }
  const at = new Date(checkedAt > 0 ? checkedAt : Date.now()).toISOString();
  for (const record of records) {
    if (
      record.userId === ctx.userId &&
      record.organizationId === ctx.organizationId &&
      !followed.has(record.sessionId)
    ) {
      const row = rows.find(candidate => candidate.id === record.sessionId);
      if (row !== undefined) {
        const content = buildSessionLiveActivityContentState(row, {
          approvalKey: record.approvalKey,
          updatedAt: at,
          statusSinceFallback: at,
        });
        if (isLiveKind(content.statusKind)) {
          startFollowedNotification(content, ctx);
        }
      }
    }
  }
}

/**
 * End every followed notification: sign-out, an account or organization change,
 * a lost organization, and the in-app switch turned off.
 */
export function endAllSessionCards(): void {
  // The native prune also cancels the finished cards still in their window.
  pruneSessionCards([]);
  // `endFollow` deletes its entry before its first await, which a Map
  // iteration allows.
  for (const sessionId of followed.keys()) {
    void endFollow(sessionId);
  }
}

/** Update the followed notifications from the foreground tray. */
export function syncFollowedSessionCards(
  rows: readonly SessionLiveActivityRow[],
  checkedAt: number = Date.now()
): void {
  // Every publish is a chance to land a registration a network failure left pending.
  void retryAndroidSessionTokens();
  if (followed.size === 0) {
    return;
  }
  const updatedAt = new Date(checkedAt).toISOString();
  for (const [sessionId, stored] of followed) {
    const row = rows.find(candidate => candidate.id === sessionId);
    if (row !== undefined) {
      const content = buildSessionLiveActivityContentState(row, {
        approvalKey: stored.approvalKey,
        updatedAt,
        statusSinceFallback: stored.content?.statusSince ?? updatedAt,
        // The tray row is the `activeSessions.list` row: it has no step, plan,
        // diff, permission command, failure, start time or `costMicrodollars`
        // (its cost field is `totalCostMicrodollars`), and it omits last
        // activity when the column is null. `previous` supplies the rest under
        // the builder's absence rule; `outcome` is recomputed there and is
        // never carried.
        previous: stored.content ?? undefined,
      });
      if (isLiveKind(content.statusKind)) {
        render(content, stored.ctx);
      } else {
        postSessionCard(
          buildSessionNotificationCard(content, stored.ctx),
          SESSION_FINISHED_DISMISS_MS
        );
        void endFollow(sessionId);
      }
    }
  }
}

/**
 * Apply one server push. A session the app does not follow renders nothing, and
 * the caller drops that server row. A headless caller restores the set from
 * native storage first (`restoreFollowedSessionCardsFromStorage`).
 */
export async function applySessionLiveUpdate(
  event: 'update' | 'end',
  content: SessionLiveActivityContentState,
  dismissAfterMs?: number
): Promise<boolean> {
  const stored = followed.get(content.sessionId);
  if (stored === undefined) {
    return false;
  }
  if (event === 'end') {
    const afterMs = dismissAfterMs ?? SESSION_FINISHED_DISMISS_MS;
    if (afterMs === 0) {
      // A session that is gone or out of scope ends at once, with no content.
      dismissSessionCard(content.sessionId);
    } else {
      postSessionCard(buildSessionNotificationCard(content, stored.ctx), afterMs);
    }
    // The server retires its row on an accepted end; the release also covers an
    // end the app reached first, so no path leaves the row behind.
    await endFollow(content.sessionId);
    return true;
  }
  render(content, stored.ctx);
  return true;
}

/**
 * Answer the exact request a followed card shows, revalidating it as iOS does.
 *
 * The card's recorded scope is the only scope this answers under, and only a
 * card the rebuilt followed set holds can answer at all: a headless tap that
 * found no such card — because the card belongs to another account or scope,
 * or because the keychain could not be read and nothing was restored — answers
 * nothing and leaves Approve in place for the next tap.
 */
export async function approveFollowedSession(
  sessionId: string,
  approvalKey: string
): Promise<boolean> {
  const stored = followed.get(sessionId);
  if (stored === undefined) {
    return false;
  }
  const result = await runGlanceableApprove({
    target: { kiloSessionId: sessionId, organizationId: stored.ctx.organizationId, approvalKey },
    now: () => Date.now(),
  });
  if (result.kind === 'approved' || result.kind === 'gone') {
    followed.set(sessionId, {
      content:
        stored.content === null
          ? null
          : { ...stored.content, awaitingPermission: false, approvalKey: null },
      approvalKey: null,
      ctx: stored.ctx,
    });
    emit();
    repost(sessionId);
    return true;
  }
  return false;
}

// The aggregate card and its Approve read the followed sessions through this
// source, so their test graphs never load the Android notification bridge.
setFollowedSessionsSource({ ids: () => followed.keys(), counts: followedSessionCounts });

/** Test-only: the content one followed session holds, or null when it holds none. */
export function _peekFollowedContentForTests(
  sessionId: string
): SessionLiveActivityContentState | null {
  return followed.get(sessionId)?.content ?? null;
}

/** Test-only: drop the followed set and the listeners. */
export function _resetSessionFollowForTests(): void {
  followed.clear();
  listeners.clear();
  revision = 0;
}
