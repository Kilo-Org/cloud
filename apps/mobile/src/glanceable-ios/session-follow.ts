/* eslint-disable max-lines -- the follow controller owns discovery, sync, counts, and teardown together */
import { SESSION_CARD_FINISHED_DISMISS_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildSessionLiveActivityContentState,
  canFollowSession,
  isFinishedSessionCardStatus,
  type SessionLiveActivityContentState,
  type SessionLiveActivityRow,
} from '@kilocode/notifications/schemas';
import { after } from 'expo-widgets';

import {
  getLiveActivityEnabled,
  getNotificationPermissionGranted,
} from '@/lib/glanceable/live-activity-switch';
import {
  type FollowedSessionCounts,
  setFollowedSessionsSource,
} from '@/lib/glanceable/followed-sessions';
import {
  observedSessionActivityIds,
  registerSessionActivityToken,
  releaseSessionActivity,
} from '@/lib/glanceable/session-activity-tokens';
import { drawsSameSessionCardContent } from '@/lib/glanceable/session-card-content';
import { getGlanceableDelivery } from '@/lib/glanceable/sink-registry';
import { launcherSessionUrl } from '@/lib/launcher-surfaces';
import { type FollowScope } from '@/lib/glanceable/scope';

import * as cardScopes from './session-card-scope';
import {
  cardPressKey,
  clearSessionCardPress,
  clearSessionCardSummaries,
  currentCardPressProps,
  forgetSessionCardPress,
  invalidateSessionCardSummary,
  readSessionCards,
  readSessionCardSummary,
  refreshSessionCardSummary,
  type SessionActivity,
  sessionCardRelevance,
  settleCardWork,
  updateSessionCardAndRecordSummary,
} from './session-card-press';
import { getSessionLiveActivity, type SessionLiveActivityProps } from './session-live-activity';
import { isOlderThanCard, sessionCardStaleAfterSeconds } from './session-card-facts';
import { liveActivitiesAllowedBySystem } from './system-switch';

/**
 * The session cards this device follows (`.specs/mobile-session-live-activity.md`).
 *
 * A card starts only from Follow, in this process. The server updates and ends
 * it by push after that; while the app is in the foreground, the tray rows
 * update it locally too (`syncFollowedSessionCards`). Native discovery is the
 * source of truth: a card outlives the process that started it, and its
 * session id travels in its content state, so every launch rebuilds the map
 * from `getInstances`.
 *
 * Only `SessionLiveActivity` instances are read or ended here. The aggregate
 * card's sink reads `ActiveAgentsLiveActivity` instances only, and expo-widgets
 * filters each factory's instances by name, so neither cleanup can end the
 * other's cards.
 *
 * A card belongs to the account and organization that followed it, and no
 * field of its content state says which: the server rebuilds that state on
 * every push. The device keeps the scope per session in
 * `session-card-scope.ts`, writes it on Follow, and the launch/foreground
 * restore ends any card it cannot place in the current scope. No stored account
 * puts every card outside the scope, so a card left live by a process that did
 * not finish its sign-out ends there too.
 */

export type SessionFollowContext = FollowScope;

export type FollowResult = 'started' | 'followed' | 'refused';

export const SESSION_FINISHED_DISMISS_MS = SESSION_CARD_FINISHED_DISMISS_MS;

/** The visible card of each followed session. */
const cards = new Map<string, SessionActivity>();
const listeners = new Set<() => void>();
let revision = 0;
/**
 * True when the last `discoverSessionCards` read ActivityKit itself. While it
 * is false the returned cards are only the ones this process already knew, so a
 * restore must not treat the result as the whole live set.
 */
let discoveryReadable = true;

function emit(): void {
  revision += 1;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeSessionFollows(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes on every follow, unfollow, and discovery that changed the map. */
export function getSessionFollowsRevision(): number {
  return revision;
}

export function isSessionFollowed(sessionId: string): boolean {
  return cards.has(sessionId);
}

/** The card's push token, or the one it last reported when ActivityKit has none. */
async function readToken(
  activity: SessionActivity,
  reported: string | null
): Promise<string | null> {
  try {
    return (await activity.getPushToken()) ?? reported;
  } catch {
    return reported;
  }
}

/**
 * End one card and release its push token on the server. The token read starts
 * before the end, because ActivityKit drops the token with the card.
 */
function endCard(
  activity: SessionActivity,
  dismissal: 'immediate' | { after: Date },
  props?: SessionLiveActivityProps
): void {
  invalidateSessionCardSummary(activity);
  const token = readToken(activity, releaseSessionActivity(activity.getId()));
  getGlanceableDelivery().cleanupTokens('session', token);
  const relevance = props === undefined ? undefined : sessionCardRelevance(props);
  void settleCardWork(activity.end(dismissal, props, new Date(), relevance));
}

/**
 * End one card in a pass that batches its token cleanup. The token read starts
 * synchronously before the end, because ActivityKit drops it with the card.
 */
function endCardForCleanup(
  activity: SessionActivity,
  dismissal: 'immediate' | { after: Date },
  cleanup: { props?: SessionLiveActivityProps; tokens: Promise<string | null>[] }
): void {
  const { props, tokens } = cleanup;
  invalidateSessionCardSummary(activity);
  tokens.push(readToken(activity, releaseSessionActivity(activity.getId())));
  const relevance = props === undefined ? undefined : sessionCardRelevance(props);
  void settleCardWork(activity.end(dismissal, props, new Date(), relevance));
}

/** Flush the token reads of one cleanup pass once, or not at all when empty. */
export function cleanupSessionTokens(tokens: readonly Promise<string | null>[]): void {
  if (tokens.length === 0) {
    return;
  }
  const single = tokens.length === 1 ? tokens[0] : undefined;
  getGlanceableDelivery().cleanupTokens('session', single ?? tokens);
}

/**
 * End one card in a batched pass, collecting a synchronous end failure so the
 * remaining cards in the pass still end and the tokens still flush.
 */
export function endCardForCleanupCollectingErrors(
  activity: SessionActivity,
  dismissal: 'immediate' | { after: Date },
  cleanup: {
    props?: SessionLiveActivityProps;
    tokens: Promise<string | null>[];
    errors: unknown[];
  }
): void {
  try {
    endCardForCleanup(activity, dismissal, cleanup);
  } catch (error) {
    cleanup.errors.push(error);
  }
}

/**
 * Stop following one session in this process: its card, its press state, and
 * the scope record it was followed under.
 */
function forgetFollow(sessionId: string): void {
  const activity = cards.get(sessionId);
  clearSessionCardPress(sessionId);
  cardScopes.forgetSessionCardScopes([sessionId]);
  if (cards.delete(sessionId)) {
    if (activity !== undefined) {
      invalidateSessionCardSummary(activity);
    }
    emit();
  }
}

/**
 * Stop following a batch of sessions in this process: clear their press state,
 * drop them from the map, and emit once. The caller owns the scope records, so
 * a restore can clear them in one keychain write.
 */
export function dropFollowedSessions(sessionIds: readonly string[]): void {
  let changed = false;
  for (const sessionId of sessionIds) {
    const activity = cards.get(sessionId);
    clearSessionCardPress(sessionId);
    if (cards.delete(sessionId)) {
      if (activity !== undefined) {
        invalidateSessionCardSummary(activity);
      }
      changed = true;
    }
  }
  if (changed) {
    emit();
  }
}

/**
 * Rebuild the map from native truth. A second live card for one session is a
 * duplicate (spec "Starting" rule 3), so it ends at once. A card this process
 * knew that is no longer live (iOS or the server ended it) is released, and the
 * token it reported is deleted, so no retry registers a dead token again. An
 * unreadable ActivityKit changes nothing.
 */
export function discoverSessionCards(): SessionActivity[] {
  const instances = readSessionCards(false);
  if (instances === null) {
    discoveryReadable = false;
    return [...cards.values()];
  }
  discoveryReadable = true;
  const liveIds = new Set(instances.map(activity => activity.getId()));
  const known = new Set([
    ...[...cards.values()].map(activity => activity.getId()),
    ...observedSessionActivityIds(),
  ]);
  const tokens: Promise<string | null>[] = [];
  const next = new Map<string, SessionActivity>();
  try {
    for (const activityId of known) {
      const reported = liveIds.has(activityId) ? null : releaseSessionActivity(activityId);
      if (reported !== null) {
        tokens.push(Promise.resolve(reported));
      }
    }
    const ending: SessionActivity[] = [];
    for (const activity of instances) {
      const { props } = refreshSessionCardSummary(activity);
      const sessionId = props?.sessionId;
      if (sessionId === undefined || sessionId.length === 0) {
        // A card with no session cannot route or be updated by the server.
        ending.push(activity);
      } else if (next.has(sessionId)) {
        ending.push(activity);
      } else {
        next.set(sessionId, activity);
      }
    }
    const changed =
      next.size !== cards.size ||
      [...next].some(([sessionId, activity]) => cards.get(sessionId)?.getId() !== activity.getId());
    for (const [sessionId, activity] of cards) {
      const replacement = next.get(sessionId);
      if (replacement === undefined) {
        clearSessionCardPress(sessionId);
      }
      if (replacement !== activity) {
        invalidateSessionCardSummary(activity);
      }
    }
    cards.clear();
    for (const [sessionId, activity] of next) {
      cards.set(sessionId, activity);
    }
    const endErrors: unknown[] = [];
    for (const activity of ending) {
      endCardForCleanupCollectingErrors(activity, 'immediate', { tokens, errors: endErrors });
    }
    if (changed) {
      emit();
    }
    if (endErrors.length > 0) {
      throw endErrors[0];
    }
  } finally {
    cleanupSessionTokens(tokens);
  }
  return [...next.values()];
}

/** True when the last `discoverSessionCards` read ActivityKit itself. */
export function isSessionCardDiscoveryReadable(): boolean {
  return discoveryReadable;
}

/** Start the card collapsed and silent, or null when iOS refuses it. */
function startCard(content: SessionLiveActivityContentState): SessionActivity | null {
  try {
    return getSessionLiveActivity().start(
      content,
      launcherSessionUrl(content.sessionId),
      sessionCardStaleAfterSeconds(content),
      sessionCardRelevance(content)
    );
  } catch {
    // Live Activities off in Settings, or the system limit of activities.
    return null;
  }
}

/**
 * Follow one session: start its card collapsed and silent, from the row the
 * session screen shows. Returns `refused` when iOS or the user's switches do
 * not allow a card, so the caller can say so; the session then stays
 * unfollowed and the aggregate card keeps counting it.
 */
export function followSession(
  row: SessionLiveActivityRow,
  ctx: SessionFollowContext,
  now: number = Date.now()
): FollowResult {
  discoverSessionCards();
  if (cards.has(row.id)) {
    return 'followed';
  }
  const at = new Date(now).toISOString();
  const content = buildSessionLiveActivityContentState(row, {
    // The tray row carries no approval key; the server's first push adds it.
    approvalKey: null,
    updatedAt: at,
    statusSinceFallback: at,
  });
  if (
    !canFollowSession(row, {
      liveActivityEnabled: getLiveActivityEnabled(),
      notificationPermissionGranted: getNotificationPermissionGranted(),
      systemAllowed: liveActivitiesAllowedBySystem(),
    })
  ) {
    return 'refused';
  }
  const activity = startCard(content);
  if (activity === null) {
    return 'refused';
  }
  refreshSessionCardSummary(activity);
  cards.set(row.id, activity);
  cardScopes.rememberSessionCardScope(row.id, ctx);
  registerSessionActivityToken(activity.getId(), activity, { sessionId: row.id, ...ctx });
  emit();
  return 'started';
}

/** Unfollow: end the card at once and release its token. */
export function unfollowSession(sessionId: string): void {
  const activity = cards.get(sessionId);
  if (activity === undefined) {
    return;
  }
  forgetFollow(sessionId);
  endCard(activity, 'immediate');
}

/**
 * Opening a session dismisses its finished card at once (spec "Ending" rule 1).
 * A live card stays: the user still follows that session.
 */
export function dismissFinishedSessionCard(sessionId: string): void {
  const tokens: Promise<string | null>[] = [];
  const endErrors: unknown[] = [];
  try {
    for (const activity of readSessionCards(true) ?? []) {
      const { props, summary } = refreshSessionCardSummary(activity);
      const statusKind = props?.statusKind;
      if (
        props?.sessionId === sessionId &&
        (!summary.live || (statusKind !== undefined && isFinishedSessionCardStatus(statusKind)))
      ) {
        if (cards.get(sessionId)?.getId() === activity.getId()) {
          forgetFollow(sessionId);
        }
        endCardForCleanupCollectingErrors(activity, 'immediate', { tokens, errors: endErrors });
      }
    }
  } finally {
    cleanupSessionTokens(tokens);
  }
  if (endErrors.length > 0) {
    throw endErrors[0];
  }
}

/**
 * End every session card at once: sign-out, an account change, an organization
 * switch, a lost organization, and the in-app switch turned off (spec "Ending"
 * rule 3). Every caller retires the whole token scope first, which reads each
 * card's token and deletes it before the device session is revoked, so this
 * only ends the native cards.
 */
export function endAllSessionCards(): void {
  for (const activity of readSessionCards(true) ?? []) {
    invalidateSessionCardSummary(activity);
    releaseSessionActivity(activity.getId());
    void settleCardWork(activity.end('immediate'));
  }
  clearSessionCardSummaries();
  clearSessionCardPress();
  cardScopes.clearSessionCardScopes();
  if (cards.size > 0) {
    cards.clear();
    emit();
  }
}

/**
 * Update the followed cards from the foreground tray rows. A finished session
 * ends its card with the Finished content, kept on the Lock Screen for 15
 * minutes. A session missing from the rows is left to the server, which knows
 * whether it was deleted or only left the tray.
 */
export function syncFollowedSessionCards(
  rows: readonly SessionLiveActivityRow[],
  checkedAt: number = Date.now()
): void {
  if (cards.size === 0) {
    return;
  }
  const rowsById = new Map<string, SessionLiveActivityRow>();
  for (const row of rows) {
    const id = row.id;
    if (!rowsById.has(id)) {
      rowsById.set(id, row);
    }
  }
  const updatedAt = new Date(checkedAt > 0 ? checkedAt : Date.now()).toISOString();
  const tokens: Promise<string | null>[] = [];
  const endErrors: unknown[] = [];
  try {
    for (const [sessionId, activity] of cards) {
      const row = rowsById.get(sessionId);
      const { props: current, summary } = refreshSessionCardSummary(activity);
      if (row !== undefined && summary.live && !isOlderThanCard(row, current)) {
        const content = buildSessionLiveActivityContentState(row, {
          // A pushed key names the request the server saw; Approve revalidates it.
          approvalKey: current?.approvalKey ?? null,
          updatedAt,
          statusSinceFallback: current?.statusSince ?? updatedAt,
          // A tray row carries no step, plan, diff or outcome: the rebuild keeps
          // the ones the last push delivered instead of wiping them.
          previous: current ?? undefined,
        });
        // A server push updates the card directly, so the rebuild can equal what
        // it already shows and the draw branch below never runs. Prune every
        // followed session's superseded press entries here instead: one entry per
        // request would otherwise accumulate for the session's whole history.
        forgetSessionCardPress(sessionId, cardPressKey(current));
        // A failed run ends like a finished one, with its stop reason.
        if (isFinishedSessionCardStatus(content.statusKind)) {
          forgetFollow(sessionId);
          endCardForCleanupCollectingErrors(
            activity,
            after(new Date(Date.now() + SESSION_FINISHED_DISMISS_MS)),
            { props: content, tokens, errors: endErrors }
          );
        } else if (!drawsSameSessionCardContent(current, content)) {
          const next: SessionLiveActivityProps = {
            ...content,
            ...currentCardPressProps(current),
          };
          void updateSessionCardAndRecordSummary(activity, next, {
            staleAfterSeconds: sessionCardStaleAfterSeconds(content),
            relevance: sessionCardRelevance(content),
            live: summary.live,
          });
        }
      }
    }
  } finally {
    cleanupSessionTokens(tokens);
  }
  if (endErrors.length > 0) {
    throw endErrors[0];
  }
}

/** Live counts by status kind of the followed sessions, for the aggregate card. */
export function followedSessionCounts(): FollowedSessionCounts {
  const counts = { running: 0, needsInput: 0, needsApproval: 0, idle: 0, scheduled: 0 };
  for (const activity of cards.values()) {
    const summary = readSessionCardSummary(activity);
    const statusKind = summary.live ? summary.statusKind : undefined;
    if (statusKind !== undefined) {
      // A failed turn is finished work, so it counts with the idle sessions.
      counts[isFinishedSessionCardStatus(statusKind) ? 'idle' : statusKind] += 1;
      if (summary.awaitingPermission) {
        counts.needsApproval += 1;
      }
    }
  }
  return counts;
}

// The aggregate card and its Approve read the followed sessions through this
// source, so their test graphs never load ActivityKit or the token graph.
setFollowedSessionsSource({ ids: () => cards.keys(), counts: followedSessionCounts });

/** Test-only: drop the map and the press state. */
export function _resetSessionFollowForTests(): void {
  cards.clear();
  clearSessionCardSummaries();
  clearSessionCardPress();
  listeners.clear();
  revision = 0;
}
