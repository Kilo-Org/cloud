/* eslint-disable max-lines -- one ActivityKit sink: adopt, start, update, and end */
import {
  countGlanceableApprovals,
  countGlanceableSessions,
  GLANCEABLE_STALE_MS,
  GLANCEABLE_TERMINAL_MS,
  type GlanceableAgentsSnapshot,
  isEligibleGlanceableWork,
  isStartableGlanceableWork,
  isTerminalGlanceableStatus,
  newestGlanceableResult,
  oldestNeedsInputSince,
  soonestScheduledAt,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { aggregateLiveActivityRelevance } from '@kilocode/notifications/schemas';

import { i18n } from '@/i18n';
import { getTerminalBlankEpoch } from '@/lib/glanceable/cleanup';
import {
  type FollowableSessionRow,
  type FollowedSessionCounts,
  getFollowedSessionCounts,
  getFollowedSessionIds,
  getSnapshotRows,
} from '@/lib/glanceable/followed-sessions';
import { getHomeWidgetDataForSnapshot } from '@/lib/glanceable/home-widget-data';
import {
  clearHomeWidgetRefresh,
  subscribeHomeWidgetRefreshCleared,
} from '@/lib/glanceable/home-widget-refresh';
import {
  getGlanceableSnapshotForSignedInScope,
  isGlanceableRestoreSettled,
  isGlanceableRestoreUnavailable,
  restorePersistedGlanceable,
  whenGlanceableRestoresSettle,
} from '@/lib/glanceable/persist';
import {
  getGlanceableDelivery,
  type GlanceableSink,
  type GlanceableSinkContext,
  guardSink,
} from '@/lib/glanceable/sink-registry';
import {
  getLiveActivityEnabled,
  getNotificationPermissionGranted,
} from '@/lib/glanceable/live-activity-switch';
import {
  _resetActionNoticeForTests,
  getActionNotice,
  isActionApproving,
  pruneActionNotice,
  setGlanceableActionApproving,
  setGlanceableActionNotice,
} from '@/lib/glanceable/action-notice';
import { recordSelectedAsk } from '@/lib/glanceable/ask-binding';
import {
  getWaitingAsk,
  selectWaitingAsk,
  type WaitingAskContext,
} from '@/lib/glanceable/waiting-ask';
import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { getActiveAgentsLiveActivity, OPEN_AGENTS_URL } from './active-agents-live-activity';
import {
  type Activity,
  endExtra,
  endingActivities,
  endOtherVisible,
  type NativeActivitySnapshot,
  readEndingToken,
  scheduleEnd,
  settleEnds,
  snapshotInstances,
} from './ending-activities';
import { liveActivitiesAllowedBySystem } from './system-switch';
import { ActiveAgentsWidget } from './active-agents-widget';
import {
  buildGlanceableLiveActivityContentState,
  buildGlanceableViewProps,
  type GlanceableLiveActivityProps,
  type GlanceableViewProps,
  toWidgetProps,
  widgetTimelineFrames,
} from './view-props';

/** ActivityKit takes the stale window in seconds. */
const STALE_AFTER_SECONDS = GLANCEABLE_STALE_MS / 1000;

/**
 * The aggregate card's place among this app's cards (spec "Presentation
 * order"): above a running session card while something needs input, below it
 * otherwise, then the newer state change first. The server pushes the same
 * scores.
 */
function aggregateRelevance(snapshot: GlanceableAgentsSnapshot): number {
  return aggregateLiveActivityRelevance(snapshot.needsInput, snapshot.newestResultAt);
}

/**
 * The snapshot the aggregate card counts: the scope's work without the
 * sessions this device follows (spec "Aggregate card coexistence"). Every
 * followed session has its own card, so the aggregate card ends when no other
 * startable work is left, as the server's card does. Only the Live Activity
 * reads this; the Home widget keeps every session.
 *
 * The counts and times come from the tray rows the publisher built the
 * snapshot from, without the followed rows, so the card never shows a
 * followed session's wait or wake time. The rows describe the snapshot only
 * when their row-derived aggregate identity matches it; otherwise (a pushed or
 * a stale snapshot) the followed counts are subtracted and a time stays only
 * while its count does.
 */
function withoutFollowedSessions(snapshot: GlanceableAgentsSnapshot): GlanceableAgentsSnapshot {
  const followed = getFollowedSessionCounts();
  if (followed.running + followed.needsInput + followed.idle + followed.scheduled === 0) {
    return snapshot;
  }
  const remaining = remainingRows(snapshot);
  const card =
    remaining === null ? subtractFollowed(snapshot, followed) : fromRows(snapshot, remaining);
  // While a session is followed, idle work alone does not keep the card.
  return isStartableGlanceableWork(card) ? card : { ...card, idle: 0 };
}

/** The snapshot's own rows without the followed sessions, or null when unknown. */
function remainingRows(snapshot: GlanceableAgentsSnapshot): FollowableSessionRow[] | null {
  const rows = getSnapshotRows(snapshot);
  if (rows === null) {
    return null;
  }
  const followedIds = getFollowedSessionIds();
  return rows.filter(row => row.id === undefined || !followedIds.has(row.id));
}

function fromRows(
  snapshot: GlanceableAgentsSnapshot,
  rows: readonly FollowableSessionRow[]
): GlanceableAgentsSnapshot {
  const newest = newestGlanceableResult(rows);
  return {
    ...snapshot,
    ...countGlanceableSessions(rows),
    needsApproval: countGlanceableApprovals(rows),
    needsInputSince: oldestNeedsInputSince(rows),
    scheduledAt: soonestScheduledAt(rows),
    newestResultKind: newest?.kind ?? null,
    newestResultAt: newest?.at ?? null,
  };
}

function subtractFollowed(
  snapshot: GlanceableAgentsSnapshot,
  followed: FollowedSessionCounts
): GlanceableAgentsSnapshot {
  const needsInput = Math.max(0, snapshot.needsInput - followed.needsInput);
  const scheduled = Math.max(0, snapshot.scheduled - followed.scheduled);
  return {
    ...snapshot,
    running: Math.max(0, snapshot.running - followed.running),
    needsInput,
    needsApproval: Math.max(0, snapshot.needsApproval - followed.needsApproval),
    idle: Math.max(0, snapshot.idle - followed.idle),
    scheduled,
    needsInputSince: needsInput === 0 ? null : snapshot.needsInputSince,
    scheduledAt: scheduled === 0 ? null : snapshot.scheduledAt,
  };
}

/** True once ActivityKit or the system switch reported the surface unavailable. */
let activityKitDeniedState = false;

/**
 * True while ActivityKit cannot take work: the per-app system switch is off,
 * or a native call reported the surface unsupported. Observing the system
 * switch off also records the once-denied latch, so foreground recovery can
 * replay eligible work after the user turns Live Activities back on in
 * Settings.
 */
function isActivityKitDenied(): boolean {
  if (liveActivitiesAllowedBySystem()) {
    return activityKitDeniedState;
  }
  activityKitDeniedState = true;
  return true;
}

type LiveCard = {
  instance: Activity;
  /** Native id, or null until the handle read recovers after answering no info. */
  id: string | null;
  revision: number;
  lastProps: GlanceableLiveActivityProps | null;
  pendingUpdate: Promise<void> | null;
  reportedUpdateFailures: Set<string> | null;
};
let liveCard: LiveCard | null = null;

/** Resolve the cached card's native id once a previously failing read recovers. */
function ensureLiveCardId(card: LiveCard): string {
  card.id ??= card.instance.getInfo().id;
  return card.id;
}

function translate(key: string): string {
  return i18n.t(key);
}

/**
 * True while the recorded ask is one Approve can answer. The count this
 * content state carries includes questions and retried asks, which
 * `runGlanceableApprove` resolves to `none`, so the layout needs this fact to
 * avoid offering a control that cannot act; an ask with no bound request has
 * no request to answer, so it cannot act either. The read is synchronous and
 * the publisher records the ask before it emits, and redraws once the binding
 * lands, so the flag matches the counts in the same state.
 */
function approvableAskBinding(): { approveSessionId: string; approvePermissionId: string } | null {
  const ask = getWaitingAsk();
  if (
    ask?.status !== 'permission' ||
    !ask.isCloudAgent ||
    ask.boundPermissionId === null ||
    ask.kiloSessionId.length === 0 ||
    ask.boundPermissionId.length === 0
  ) {
    return null;
  }
  return {
    approveSessionId: ask.kiloSessionId,
    approvePermissionId: ask.boundPermissionId,
  };
}

// Re-exported because the interaction and widget suites import them from the
// sink; the notice state itself lives in `@/lib/glanceable/action-notice`.
export { setGlanceableActionApproving, setGlanceableActionNotice };

/**
 * The content-state one update carries: the counts, the Approve gate, and the
 * pending notice when there is one. Every Live Activity update goes through
 * this, so the notice cannot be dropped by one path and kept by another.
 * Pruning reads the full snapshot because the shared action state also draws
 * the Home widget, which keeps every session the aggregate card leaves out.
 */
function liveActivityContentState(
  snapshot: GlanceableAgentsSnapshot,
  fullSnapshot: GlanceableAgentsSnapshot
): GlanceableLiveActivityProps {
  pruneActionNotice(fullSnapshot);
  const hasNeedsInput = snapshot.needsInput > 0;
  const binding = approvableAskBinding();
  const contentState = buildGlanceableLiveActivityContentState(
    snapshot,
    binding !== null,
    hasNeedsInput ? (getActionNotice() ?? undefined) : undefined
  );
  const boundState = binding === null ? contentState : { ...contentState, ...binding };
  if (!hasNeedsInput || !isActionApproving()) {
    return boundState;
  }
  return { ...boundState, approving: true };
}

/**
 * True only when ActivityKit reported the surface unavailable. expo-widgets
 * surfaces its native `LiveActivitiesNotSupportedException` as an Error whose
 * `code` is the snake-cased class name. Any other start/instances failure is
 * transient and must not mark the surface permanently denied.
 */
function isActivityKitUnavailable(error: unknown): boolean {
  return (
    error instanceof Error && 'code' in error && error.code === 'ERR_LIVE_ACTIVITIES_NOT_SUPPORTED'
  );
}

function retireLiveCard(card: LiveCard): void {
  if (liveCard === card) {
    liveCard = null;
    getGlanceableDelivery().cleanupTokens('activity', readEndingToken(card.instance));
  }
}

/**
 * Retire the cached card when its own handle already reports it inactive.
 * Called on a failed refresh so a card that ended remotely still releases its
 * token even when native discovery could not complete.
 */
function retireInactiveLiveCard(): void {
  if (liveCard === null) {
    return;
  }
  try {
    const { state } = liveCard.instance.getInfo();
    if (state !== 'active' && state !== 'stale') {
      retireLiveCard(liveCard);
    }
  } catch {
    // The cached handle is unreadable too; keep it for a later refresh.
  }
}

function reportLiveCardUpdateFailure(card: LiveCard, error: unknown): void {
  if (error instanceof Error) {
    const code = 'code' in error ? String(error.code) : '';
    const key = `${error.name}\u0000${code}\u0000${error.message}`;
    const failures = (card.reportedUpdateFailures ??= new Set());
    if (failures.has(key)) {
      return;
    }
    failures.add(key);
  }
  captureTelemetry({
    error,
    level: 'error',
    tags: { 'error.subsystem': 'glanceable', 'error.operation': 'update_live_activity' },
  });
}

async function updateLiveCard(
  card: LiveCard,
  props: GlanceableLiveActivityProps,
  snapshot: GlanceableAgentsSnapshot
): Promise<void> {
  const previous = card.pendingUpdate;
  try {
    await card.instance.update(props, STALE_AFTER_SECONDS, aggregateRelevance(snapshot));
    card.reportedUpdateFailures = null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_LIVE_ACTIVITY_NOT_FOUND') {
      retireLiveCard(card);
    } else {
      reportLiveCardUpdateFailure(card, error);
      throw error;
    }
  } finally {
    // An end must be newer than every write already submitted to ActivityKit.
    if (previous !== null) {
      await Promise.allSettled([previous]);
    }
  }
}

function submitLiveCardUpdate(
  card: LiveCard,
  props: GlanceableLiveActivityProps,
  snapshot: GlanceableAgentsSnapshot
): void {
  card.lastProps = props;
  const pending = updateLiveCard(card, props, snapshot);
  card.pendingUpdate = pending;
  void (async () => {
    try {
      await pending;
    } catch {
      // The update owner already reported it. A notice awaiting it still rejects.
    }
    if (card.pendingUpdate === pending) {
      card.pendingUpdate = null;
    }
  })();
}

/** A start waiting on a dismissal, so a replacement card never overlaps the one it replaces. */
let pendingStart: Promise<void> | null = null;
/** What that deferred start will raise; a newer snapshot replaces it before it runs. */
let pendingStartInput: {
  contentState: GlanceableLiveActivityProps;
  snapshot: GlanceableAgentsSnapshot;
  ctx: GlanceableSinkContext;
} | null = null;
let pendingStartAt = 0;
/** Monotonic token: any cancellation advances it so an awaited start cannot run. */
let pendingStartGeneration = 0;

/** Drop a deferred start so resolving its dismissal cannot raise a stale card. */
function cancelPendingStart(): void {
  pendingStartGeneration += 1;
  pendingStart = null;
  pendingStartInput = null;
  pendingStartAt = 0;
}

/** Raise the card. Shared by the immediate start and the one deferred behind a dismissal. */
function startCard(
  contentState: GlanceableLiveActivityProps,
  snapshot: GlanceableAgentsSnapshot,
  {
    ctx,
    prefetched,
  }: { ctx: GlanceableSinkContext; prefetched?: readonly NativeActivitySnapshot[] }
): boolean {
  try {
    // Adopt a card that appeared while we waited. A second start stacks Lock
    // Screen cards that Activity.activities cannot see after process death.
    const refreshed = refreshActivity(prefetched);
    if (refreshed === null) {
      return false;
    }
    if (liveCard !== null) {
      // A newer frame already reached the adopted card; never rewind it to this
      // deferred start's older snapshot.
      if (snapshot.revision < liveCard.revision) {
        return true;
      }
      liveCard.revision = snapshot.revision;
      getGlanceableDelivery().registerTokens(
        snapshot,
        ctx.organizationId,
        ctx.userId,
        liveCard.instance
      );
      submitLiveCardUpdate(liveCard, contentState, snapshot);
      return true;
    }
    const remaining = refreshed.filter(instance => instance.state !== 'dismissed');
    if (remaining.length > 0) {
      return true;
    }
    // The first start raises iOS's "Allow Live Activities?" prompt. Wait for the
    // user's notification opt-in; the grant replays eligible work (see register).
    if (!getNotificationPermissionGranted()) {
      return true;
    }
    const started = getActiveAgentsLiveActivity().start(
      contentState,
      OPEN_AGENTS_URL,
      STALE_AFTER_SECONDS,
      aggregateRelevance(snapshot)
    );
    liveCard = {
      instance: started,
      id: null,
      pendingUpdate: null,
      lastProps: contentState,
      revision: snapshot.revision,
      reportedUpdateFailures: null,
    };
    getGlanceableDelivery().registerTokens(snapshot, ctx.organizationId, ctx.userId, started);
    // Read the id only after retaining the handle and registering its token, so
    // a failing native read cannot leave the started card untracked.
    const startedId = ensureLiveCardId(liveCard);
    endOtherVisible(startedId, snapshotInstances(getActiveAgentsLiveActivity().getInstances(true)));
    return true;
  } catch (error) {
    // Only ActivityKit unavailability is permanent; transient starts retry later.
    if (isActivityKitUnavailable(error)) {
      activityKitDeniedState = true;
    }
    // A started card (even with a failing id read) is retained; a failed start
    // reports false so the publisher retries the frame on its renewal backoff.
    return liveCard !== null;
  }
}

/**
 * Recheck native state even when JavaScript missed the remote terminal snapshot.
 * Returns the materialized instance snapshot so callers can reuse it without a
 * second native enumeration, or null when the native read failed.
 */
function refreshActivity(
  prefetched?: readonly NativeActivitySnapshot[]
): readonly NativeActivitySnapshot[] | null {
  try {
    const instances = prefetched ?? [
      ...snapshotInstances(getActiveAgentsLiveActivity().getInstances(true)),
    ];
    if (liveCard !== null) {
      const liveId = ensureLiveCardId(liveCard);
      const live = instances.find(item => item.id === liveId);
      const state = live?.state ?? liveCard.instance.getInfo().state;
      if (state !== 'active' && state !== 'stale') {
        retireLiveCard(liveCard);
      }
    }
    // Wrappers change on discovery; only native IDs identify pending ends.
    // Include ended-but-visible cards so a later start cannot stack beside them.
    const visible = instances.filter(
      item => item.state !== 'dismissed' && !endingActivities.has(item.id)
    );
    const live = visible.filter(item => item.state === 'active' || item.state === 'stale');
    const latest = live.at(-1);
    if (liveCard === null && latest !== undefined) {
      liveCard = {
        instance: latest.instance,
        id: latest.id,
        pendingUpdate: null,
        lastProps: null,
        revision: 0,
        reportedUpdateFailures: null,
      };
    }
    // Exactly one card may ever be on screen. Retire every other instance here.
    const keptId = liveCard?.id ?? undefined;
    for (const { instance, id } of visible) {
      if (id !== keptId) {
        endExtra(instance, id);
      }
    }
    return instances;
  } catch (error) {
    if (isActivityKitUnavailable(error)) {
      activityKitDeniedState = true;
    }
    retireInactiveLiveCard();
    // Do not update an unverified cached handle or start a duplicate on a read failure.
    return null;
  }
}

/**
 * End the adopted card. Returns the pending native work, or null when there was
 * nothing to end.
 *
 * `reachEnded` widens the scan to cards ActivityKit has already ended but not
 * yet dismissed. Only a terminal caller may set it: an idle end must never
 * touch a card whose dismissal is already sooner than its own window.
 */
function endNow(
  dismissMs: number | null = null,
  props: GlanceableLiveActivityProps | null = liveCard?.lastProps ?? null,
  {
    reachEnded = dismissMs === null,
    prefetched,
  }: { reachEnded?: boolean; prefetched?: readonly NativeActivitySnapshot[] } = {}
): Promise<void> | null {
  cancelPendingStart();
  const targets = new Map<string, Activity>();
  let discoveredAll = false;
  if (reachEnded) {
    try {
      // Privacy must include terminal content, even after JS state was discarded.
      const instances =
        prefetched ?? snapshotInstances(getActiveAgentsLiveActivity().getInstances(true));
      for (const { instance, id } of instances) {
        targets.set(id, instance);
      }
      discoveredAll = true;
    } catch (error) {
      if (isActivityKitUnavailable(error)) {
        activityKitDeniedState = true;
      }
    }
  } else if (refreshActivity() === null) {
    return null;
  }
  let retainedLiveCard: LiveCard | null = null;
  if (liveCard !== null) {
    let liveId = liveCard.id;
    if (liveId === null) {
      try {
        liveId = ensureLiveCardId(liveCard);
      } catch (error) {
        if (isActivityKitUnavailable(error)) {
          activityKitDeniedState = true;
        }
      }
    }
    if (liveId !== null) {
      targets.set(liveId, liveCard.instance);
    } else if (!discoveredAll) {
      // Neither native discovery nor the cached handle resolved an id, so
      // nothing above targets this card. Keep the handle and its token so a
      // later end can resolve the id and a publish can still update it; the
      // token is cleaned once the end lands or a refresh retires the card.
      retainedLiveCard = liveCard;
    }
  }
  const currentId = liveCard?.id ?? undefined;
  for (const [id, instance] of targets) {
    if (!endingActivities.has(id)) {
      const token = readEndingToken(instance);
      // Capture before end, and retire tokens before fresh work can register.
      getGlanceableDelivery().cleanupTokens('activity', token);
      endingActivities.set(id, {
        id,
        instance,
        update: id === currentId ? (liveCard?.pendingUpdate ?? null) : null,
        token,
        intent: { dismissMs, props },
        pending: null,
      });
    }
  }
  liveCard = retainedLiveCard;
  const pending: Promise<void>[] = [];
  for (const ending of endingActivities.values()) {
    const submitted = ending.intent.dismissMs;
    if (dismissMs === null) {
      if (submitted !== null || (props !== null && props !== ending.intent.props)) {
        ending.intent = { dismissMs: null, props: props ?? ending.intent.props };
      }
    } else if (submitted !== null && dismissMs < submitted) {
      // Work that ended for good outranks the idle window it interrupts: an
      // already-submitted 10 minute dismissal must shrink to the terminal one,
      // or the card keeps idle counts on screen long after the agents are gone.
      ending.intent = { dismissMs, props: props ?? ending.intent.props };
    }
    pending.push(scheduleEnd(ending));
  }
  if (dismissMs === null && endingActivities.size === 0 && liveCard === null) {
    getGlanceableDelivery().cleanupTokens('activity');
  }
  return pending.length === 0 ? null : settleEnds(pending);
}

/**
 * Adopt a card this process did not start and hand its update token to the
 * server. A push-to-start raises the card with no JavaScript running, so
 * nothing has read the native instance yet and the server has no way to update
 * or end it. The native read also retires every instance except the adopted
 * one, so duplicates an earlier process left behind go with it.
 */
export function adoptNativeActivity(
  snapshot: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext
): void {
  if (!getLiveActivityEnabled() || isActivityKitDenied() || refreshActivity() === null) {
    return;
  }
  if (liveCard !== null) {
    getGlanceableDelivery().registerTokens(
      snapshot,
      ctx.organizationId,
      ctx.userId,
      liveCard.instance
    );
  }
}

/**
 * True while the persisted snapshot can still own a card: present, not a
 * terminal blank, and not past its expiry. An absent, signed-out, privacy, or
 * expired snapshot owns nothing — those are the states a card outlives its
 * owner in.
 *
 * `expired` is checked by name, not only by timestamp:
 * `GlanceablePublisher.applyExpiry()` stamps the lapsed snapshot with a renewed
 * `expiresAt` eight hours out, so `now < expiresAt` alone would read an expired
 * snapshot as an owner for the rest of that window.
 *
 * Counts are deliberately not part of this: an empty snapshot may cover a card
 * a push-to-start raised for a session this process has not seen yet, and
 * ending that card would tear down a surface the server already holds a token
 * for. The publisher retires it moments later if the work really is gone, so
 * keeping it never leaves a stray behind.
 */
function snapshotOwnsSurface(snapshot: GlanceableAgentsSnapshot | null, now: number): boolean {
  if (snapshot === null || isTerminalGlanceableStatus(snapshot.status)) {
    return false;
  }
  return snapshot.status !== 'expired' && now < parseTimestamp(snapshot.expiresAt).getTime();
}

/**
 * End every native card this launch cannot own, so at most one survives.
 *
 * The start path cannot hold the one-card invariant by itself: a card outlives
 * the process that raised it. A session that ends while the app is suspended,
 * an app replaced by a new build, or a killed process leaves a card that no
 * `startOrUpdate` or `publish` of the next launch will ever look at, and
 * ActivityKit keeps drawing it at the counts it held when it started. Native
 * discovery (`getInstances(true)`) is the only source of truth for those, and
 * nothing read it at launch or on foreground.
 *
 * Runs after the persisted snapshot is restored on launch (see
 * `adoptPushStartedActivity`) and on every foreground (see `register.ts`).
 * When no snapshot can own a surface — or when the in-app switch is off —
 * every instance is ended at once. Otherwise the persisted work may own one
 * card this process has not adopted yet, so the normal reconciliation adopts it
 * and ends every other instance immediately.
 *
 * A null snapshot is only proof that nothing owns the surface when the restore
 * actually read the mirror: if that read failed, or has not finished yet,
 * native discovery still collapses duplicates to one card, but that card is
 * kept rather than every instance being ended, so a push-to-start this process
 * woke to adopt survives a locked keychain or a launch whose read is still in
 * flight.
 */
export function sweepStrayActivities(): void {
  if (isActivityKitDenied()) {
    return;
  }
  if (!getLiveActivityEnabled()) {
    // `endNow` reads native truth itself and cleans each instance's token, so a
    // card this process never held is retired as thoroughly as its own.
    void endNow();
    return;
  }
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null && !isGlanceableRestoreSettled()) {
    // The read has not finished yet, so a null snapshot means "unknown", not
    // "nothing can own the surface". This runs at import in the headless push
    // process, and on the foreground edge before the launch restore settles,
    // where ending every instance would tear down the card a push-to-start just
    // raised before this process can adopt it. Reconciliation still ends every
    // instance but the one native discovery keeps, so the surface never holds
    // more than one card.
    //
    // The deferral must not drop the sweep: the read this sweep waited for is
    // the only thing that will settle it, and without a rerun an unowned card
    // would stay on the Lock Screen until the next foreground or publisher
    // update. Wait for the last read to land and sweep again.
    void (async () => {
      await whenGlanceableRestoresSettle();
      sweepStrayActivities();
    })();
    refreshActivity();
    return;
  }
  if (snapshot === null && isGlanceableRestoreUnavailable()) {
    // The persisted owner could not be read, so a null snapshot means
    // "unknown", not "nothing can own the surface": the mirror may still name a
    // card owner and this process cannot tell. Reconciliation ends every
    // instance but the one native discovery keeps, and a later foreground or
    // publisher update sweeps again.
    refreshActivity();
    return;
  }
  if (!snapshotOwnsSurface(snapshot, Date.now())) {
    // `endNow` reads native truth itself and cleans each instance's token, so a
    // card this process never held is retired as thoroughly as its own.
    void endNow();
    return;
  }
  refreshActivity();
}

/** True while the system switch or a native report denies the Live Activity surface. */
export function getActivityKitDenied(): boolean {
  return isActivityKitDenied();
}

/**
 * Re-check the system Live Activities switch after the user may have
 * re-enabled it in Settings. Clears the denied latch when the system allows
 * Live Activities again and returns true; keeps the latch and returns false
 * while it is still disallowed (or when the latch was never set). The system
 * switch is the authority here: a successful native instance read does not
 * prove starts are allowed.
 */
export function clearActivityKitDeniedIfAvailable(): boolean {
  if (!activityKitDeniedState || !liveActivitiesAllowedBySystem()) {
    return false;
  }
  activityKitDeniedState = false;
  return true;
}

/** Test-only: drop all sink state between cases. */
export function _resetIosSinkForTests(): void {
  activityKitDeniedState = false;
  liveCard = null;
  endingActivities.clear();
  // Advance the generation instead of resetting it: an in-flight deferred
  // start from a previous case must not match the next case's pending start.
  cancelPendingStart();
  _resetActionNoticeForTests();
  lastSinkContext = null;
  lastSinkScopeKey = null;
  activeTerminalWidgetFrame = null;
  widgetPublishEpoch += 1;
}

/**
 * The context of the last tray update, kept for the follow-change republish.
 * A follow change carries no tray update of its own, so the republish uses the
 * one the last publish ran under to register the card's token.
 */
let lastSinkContext: GlanceableSinkContext | null = null;

/**
 * The scope `lastSinkContext` was recorded for. A plain switch-off keeps both,
 * so turning the switch back on can raise a card from a follow change under
 * the same scope; a snapshot for another scope never inherits the context.
 */
let lastSinkScopeKey: string | null = null;

/**
 * Re-render the aggregate card after a follow or an unfollow, from the last
 * snapshot the publisher wrote.
 *
 * An unfollow makes the reduced card startable again on the spot: the card
 * ended while the last session was followed, and no tray update follows an
 * unfollow that changes nothing else, so the card has to come back here.
 */
export function republishAggregateCard(): void {
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null) {
    return;
  }
  // Clear the follow-republish context before the Live-only update, mirroring
  // publish: a terminal snapshot ends the scope and must not leave account
  // context behind that could raise a card on a later follow change.
  if (isTerminalGlanceableStatus(snapshot.status)) {
    lastSinkContext = null;
    lastSinkScopeKey = null;
  }
  const ctx =
    lastSinkContext !== null && lastSinkScopeKey === snapshot.scopeKey
      ? lastSinkContext
      : undefined;
  // A follow change does not alter the persisted snapshot the Home widget
  // renders; only the aggregate Live Activity excludes followed sessions.
  const card = withoutFollowedSessions(snapshot);
  reselectWaitingAskForFollowChange(snapshot, card, ctx);
  updateLiveActivityFromSnapshot(snapshot, ctx, card);
}

/**
 * Keep the recorded waiting ask in step with the sessions the aggregate card
 * still counts after a follow or unfollow. The excluded session's ask must
 * never stay recorded, or the aggregate Approve control could answer a request
 * the card no longer shows. Terminal snapshots return untouched; snapshots
 * whose rows are unavailable or that are not happy only clear an ask that now
 * belongs to a followed session, so a stale or expired frame never selects a
 * new one.
 */
function reselectWaitingAskForFollowChange(
  snapshot: GlanceableAgentsSnapshot,
  card: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext | undefined
): void {
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return;
  }
  const current = getWaitingAsk();
  const followedIds = getFollowedSessionIds();
  const currentFollowed = current !== null && followedIds.has(current.kiloSessionId);
  const rows = getSnapshotRows(snapshot);
  if (snapshot.status !== 'happy' || rows === null) {
    if (currentFollowed) {
      recordSelectedAsk(null);
    }
    return;
  }
  if (!isEligibleGlanceableWork(card)) {
    recordSelectedAsk(null);
    return;
  }
  let askCtx: WaitingAskContext | null = null;
  if (ctx !== undefined && ctx.userId !== null) {
    askCtx = { userId: ctx.userId, organizationId: ctx.organizationId };
  } else if (current !== null && current.scopeKey === snapshot.scopeKey) {
    askCtx = { userId: current.userId, organizationId: current.organizationId };
  }
  if (askCtx === null) {
    if (currentFollowed) {
      recordSelectedAsk(null);
    }
    return;
  }
  const remaining = rows.filter(row => row.id === undefined || !followedIds.has(row.id));
  recordSelectedAsk(selectWaitingAsk(remaining, askCtx, Date.now()));
}

/** Monotonic counter incremented on every widget publish (and test reset). */
let widgetPublishEpoch = 0;

/**
 * The active terminal widget frame owned by the latest publish, if any.
 * Native credential clears delete the widget's stored timeline — both during
 * the initial sign-out clear and when the mount's `!signedIn` effect clears
 * again after the token flips. Re-writing this frame after every clear while
 * the same publish and blank epoch still own the surface keeps the terminal
 * frame visible without overwriting any newer content publish or sign-in.
 */
let activeTerminalWidgetFrame: {
  props: Partial<GlanceableViewProps>;
  publishEpoch: number;
  blankEpoch: number;
} | null = null;

function restoreActiveTerminalWidgetFrame(): void {
  const frame = activeTerminalWidgetFrame;
  if (
    frame === null ||
    widgetPublishEpoch !== frame.publishEpoch ||
    getTerminalBlankEpoch() !== frame.blankEpoch
  ) {
    return;
  }
  guardSink('terminal_widget_restore', () => {
    ActiveAgentsWidget.updateSnapshot(frame.props);
  });
}

subscribeHomeWidgetRefreshCleared(restoreActiveTerminalWidgetFrame);

async function triggerTerminalWidgetClear(): Promise<void> {
  try {
    await clearHomeWidgetRefresh();
  } catch (error) {
    guardSink('terminal_widget_clear', () => {
      throw error;
    });
  }
}

/**
 * Update only the Live Activity from a snapshot, without touching the Home
 * widget. `ctx` is present only when the caller may raise a card.
 */
function updateLiveActivityFromSnapshot(
  snapshot: GlanceableAgentsSnapshot,
  ctx?: GlanceableSinkContext,
  card: GlanceableAgentsSnapshot = withoutFollowedSessions(snapshot)
): void {
  // The Live Activity counts only the sessions this device does not follow.

  const contentState = liveActivityContentState(card, snapshot);
  // Refresh (or drop) the deferred start's input on every newer frame before
  // any early return, even one that carries no context: otherwise the
  // replacement opens with the older snapshot once its dismissal settles.
  if (pendingStart !== null && snapshot.revision >= pendingStartAt) {
    const startCtx = ctx ?? pendingStartInput?.ctx;
    if (!isStartableGlanceableWork(card)) {
      cancelPendingStart();
    } else if (startCtx !== undefined) {
      pendingStartInput = { contentState, snapshot: card, ctx: startCtx };
      pendingStartAt = snapshot.revision;
    }
  }
  if (!isEligibleGlanceableWork(card)) {
    // ActivityKit owns removal after this call, even if JavaScript stops.
    // The after-date retains Lock Screen content, not the Dynamic Island.
    const immediate = isTerminalGlanceableStatus(snapshot.status);
    // `reachEnded`: work can go empty while an idle card is already counting
    // down its 10 minute window. That card is still on screen and still shows
    // the idle counts, so the terminal window has to reach it.
    void endNow(immediate ? null : GLANCEABLE_TERMINAL_MS, contentState, { reachEnded: true });
    return;
  }
  // Recheck cached native work and preserve update/end ordering.
  const instances = refreshActivity();
  if (instances !== null && liveCard !== null) {
    submitLiveCardUpdate(liveCard, contentState, card);
    return;
  }
  // No live card, or the native read failed. A follow change can make the
  // reduced card startable again with no tray update behind it, so raise the
  // card here when the caller carries a context; `startOrUpdateCard` owns the
  // replacement of a card that is still waiting out its dismissal, and retries
  // the native read when this one failed.
  if (ctx !== undefined && isStartableGlanceableWork(card)) {
    startOrUpdateCard(card, ctx, { fullSnapshot: snapshot, prefetched: instances ?? undefined });
  }
}

/**
 * Start or update the aggregate card from an already-reconciled snapshot.
 * `fullSnapshot` is the unfiltered snapshot used to prune the shared action
 * state. `prefetched` carries the native instances read earlier in the same
 * synchronous publish so the start path does not enumerate them again.
 */
function startOrUpdateCard(
  snapshot: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext,
  {
    fullSnapshot,
    prefetched,
  }: {
    fullSnapshot: GlanceableAgentsSnapshot;
    prefetched?: readonly NativeActivitySnapshot[];
  }
): void {
  lastSinkContext = ctx;
  lastSinkScopeKey = snapshot.scopeKey;
  // The in-app switch and the system Live Activities switch are checked
  // first: they cost no native call. ActivityKit's own switch still decides
  // the rest, and `start` remains the authority on it.
  if (!getLiveActivityEnabled() || isActivityKitDenied()) {
    cancelPendingStart();
    return;
  }
  // The content state is built only where it is applied: building it prunes
  // the notice, and a snapshot this call discards (an older revision, or one
  // that cannot start) must not clear the line a live card carries.

  if (pendingStart !== null) {
    // A start is already waiting on a dismissal. There is no card to update
    // yet, and raising a second one is the duplicate this sink exists to stop.
    // Hand the waiting start the newer counts so it does not open stale; idle-only
    // work must not raise a card, so drop the waiting start instead.
    if (snapshot.revision >= pendingStartAt) {
      if (isStartableGlanceableWork(snapshot)) {
        pendingStartInput = {
          contentState: liveActivityContentState(snapshot, fullSnapshot),
          snapshot,
          ctx,
        };
        pendingStartAt = snapshot.revision;
      } else {
        cancelPendingStart();
      }
    }
    return;
  }

  if (!isEligibleGlanceableWork(snapshot)) {
    return;
  }

  const refreshed = refreshActivity(prefetched);
  if (refreshed === null) {
    return;
  }

  if (liveCard === null) {
    // Idle work never raises a card. It keeps one alive once real work put it
    // there, and `publish` hands ActivityKit the idle dismissal date.
    if (!isStartableGlanceableWork(snapshot)) {
      return;
    }
    const contentState = liveActivityContentState(snapshot, fullSnapshot);
    // Work resumed inside an idle window, so the card it replaces is already
    // `ended` and waiting out its dismissal date. Native discovery hides an
    // ended card, and only a second, immediate end removes it: dismiss it
    // here, keeping its own content, so two cards never share the screen.
    const dismissal = endNow(null, null, { reachEnded: true, prefetched: refreshed });
    if (dismissal !== null) {
      // ActivityKit keeps the ended card on screen until the dismissal lands.
      // Starting before then puts two cards up, so the replacement waits.
      pendingStartInput = { contentState, snapshot, ctx };
      pendingStartAt = snapshot.revision;
      const generation = pendingStartGeneration;
      pendingStart = (async () => {
        await dismissal;
        try {
          if (
            generation !== pendingStartGeneration ||
            !getLiveActivityEnabled() ||
            isActivityKitDenied()
          ) {
            return;
          }
          const input = pendingStartInput;
          startCard(input.contentState, input.snapshot, { ctx: input.ctx });
        } finally {
          if (generation === pendingStartGeneration) {
            pendingStart = null;
            pendingStartInput = null;
            pendingStartAt = 0;
          }
        }
      })();
      return;
    }
    startCard(contentState, snapshot, { ctx, prefetched: refreshed });
    return;
  }

  // publish can adopt an activity before this method sees it. Bind its token
  // listener here too; delivery deduplicates the sink's stable native handle.
  getGlanceableDelivery().registerTokens(
    snapshot,
    ctx.organizationId,
    ctx.userId,
    liveCard.instance
  );
  // The publisher coalesces and guards revisions, but keep the sink monotonic
  // so a late or replayed emit can never move the surface backwards.
  if (snapshot.revision <= liveCard.revision) {
    return;
  }
  const contentState = liveActivityContentState(snapshot, fullSnapshot);
  liveCard.revision = snapshot.revision;
  submitLiveCardUpdate(liveCard, contentState, snapshot);
}

/**
 * One coordinated reconciliation for a context-bearing frame: the widget write
 * and one ActivityKit pass replace the old `publish` + `startOrUpdate` pair,
 * so an existing card is enumerated and updated once instead of twice while
 * terminal dismissal, deferred starts, followed-session subtraction, token
 * registration and revision ordering stay intact.
 */
function reconcileLiveActivityFrame(
  rawSnapshot: GlanceableAgentsSnapshot,
  ctx: GlanceableSinkContext
): boolean {
  const card = withoutFollowedSessions(rawSnapshot);
  lastSinkContext = ctx;
  lastSinkScopeKey = rawSnapshot.scopeKey;
  const contentState = liveActivityContentState(card, rawSnapshot);
  // The switch and the denied latch decide before any native call: with Live
  // Activities unavailable there is no ActivityKit work to do, so a missing
  // read must not fail the frame and retire the pending start.
  if (!getLiveActivityEnabled() || isActivityKitDenied()) {
    cancelPendingStart();
    return true;
  }
  // A deferred start must refresh or cancel its input before any early return
  // (terminal, live-card, or failed discovery), or it would open with a stale
  // snapshot once its dismissal settles.
  if (pendingStart !== null && rawSnapshot.revision >= pendingStartAt) {
    if (isStartableGlanceableWork(card)) {
      pendingStartInput = { contentState, snapshot: card, ctx };
      pendingStartAt = rawSnapshot.revision;
    } else {
      cancelPendingStart();
    }
  }
  if (!isEligibleGlanceableWork(card)) {
    const immediate = isTerminalGlanceableStatus(rawSnapshot.status);
    void endNow(immediate ? null : GLANCEABLE_TERMINAL_MS, contentState, { reachEnded: true });
    return true;
  }
  let instances = refreshActivity();
  if (instances === null) {
    // With no live card and no startable work there is no ActivityKit write to
    // protect, so an unreadable discovery leaves the frame intact. Otherwise
    // retry once (an existing card may be idle-only) before reporting failure.
    if (liveCard === null && !isStartableGlanceableWork(card)) {
      return true;
    }
    instances = refreshActivity();
    if (instances === null) {
      return false;
    }
  }
  if (liveCard !== null) {
    getGlanceableDelivery().registerTokens(card, ctx.organizationId, ctx.userId, liveCard.instance);
    // Equal revisions are valid: a follow change republishes the same snapshot
    // with a reduced card, and the card must reflect it.
    if (rawSnapshot.revision < liveCard.revision) {
      return true;
    }
    liveCard.revision = rawSnapshot.revision;
    submitLiveCardUpdate(liveCard, contentState, card);
    return true;
  }
  if (pendingStart !== null) {
    return true;
  }
  if (!isStartableGlanceableWork(card)) {
    return true;
  }
  const dismissal = endNow(null, null, { reachEnded: true, prefetched: instances });
  if (dismissal !== null) {
    pendingStartInput = { contentState, snapshot: card, ctx };
    pendingStartAt = rawSnapshot.revision;
    const generation = pendingStartGeneration;
    pendingStart = (async () => {
      await dismissal;
      try {
        if (
          generation !== pendingStartGeneration ||
          !getLiveActivityEnabled() ||
          isActivityKitDenied()
        ) {
          return;
        }
        const input = pendingStartInput;
        startCard(input.contentState, input.snapshot, { ctx: input.ctx });
      } finally {
        if (generation === pendingStartGeneration) {
          pendingStart = null;
          pendingStartInput = null;
          pendingStartAt = 0;
        }
      }
    })();
    return true;
  }
  return startCard(contentState, card, { ctx, prefetched: instances });
}

export function publishWidgetSnapshot(snapshot: GlanceableAgentsSnapshot): void {
  // Clear the follow-republish context before any widget write: a terminal
  // snapshot ends the scope, and a throwing updateSnapshot must not skip it.
  if (isTerminalGlanceableStatus(snapshot.status)) {
    lastSinkContext = null;
    lastSinkScopeKey = null;
  }
  widgetPublishEpoch += 1;
  const publishEpoch = widgetPublishEpoch;

  const homeData = getHomeWidgetDataForSnapshot(snapshot);
  const props = toWidgetProps(buildGlanceableViewProps(snapshot, {}, translate, homeData));
  // updateSnapshot leaves a single frame behind, so the shared builder adds
  // the delayed and expiry frames every timeline writer owes WidgetKit (see
  // `widgetTimelineFrames`). Null means a terminal blank: record the active
  // terminal frame and schedule the clear before the native write so even a
  // throwing initial updateSnapshot still restores once the clear finishes.
  const frames = widgetTimelineFrames(snapshot, props, translate, homeData);
  if (frames !== null) {
    activeTerminalWidgetFrame = null;
  } else {
    activeTerminalWidgetFrame = {
      props,
      publishEpoch,
      blankEpoch: getTerminalBlankEpoch(),
    };
    void triggerTerminalWidgetClear();
  }
  ActiveAgentsWidget.updateSnapshot(props);
  if (frames !== null) {
    ActiveAgentsWidget.updateTimeline(frames);
  }
}

export const iosSink: GlanceableSink = {
  async waitForNativeTerminal() {
    await Promise.all(
      [...endingActivities.values()]
        .map(ending => ending.pending)
        .filter((pending): pending is Promise<void> => pending !== null)
    );
    // A replacement card deferred behind a dismissal is part of that terminal work.
    await pendingStart;
  },

  /**
   * Re-render the aggregate card from a snapshot the publisher already wrote.
   *
   * `ctx` is the context of the last tray update. It is present only when the
   * caller may raise a card: the follow subscription passes it, because a
   * follow change can make work startable again on the spot — the card ended
   * while the last session was followed, and no tray update follows an
   * unfollow that changes nothing else. A background press omits it, because a
   * press must never raise a new card.
   */
  publish(snapshot, ctx) {
    publishWidgetSnapshot(snapshot);
    if (ctx === undefined) {
      updateLiveActivityFromSnapshot(snapshot);
    } else {
      reconcileLiveActivityFrame(snapshot, ctx);
    }
  },

  publishWithContext(snapshot, ctx) {
    // Each native surface is guarded on its own: a throwing widget write must
    // not skip the ActivityKit reconciliation, and its failure still lets the
    // publisher retry the frame on the renewal backoff.
    const widgetOk = guardSink('emit_publish', () => {
      publishWidgetSnapshot(snapshot);
    });
    let activityOk = false;
    const activityGuarded = guardSink('emit_start_or_update', () => {
      activityOk = reconcileLiveActivityFrame(snapshot, ctx);
    });
    return widgetOk && activityGuarded && activityOk;
  },

  startOrUpdate(rawSnapshot, ctx) {
    // The Live Activity counts only the sessions this device does not follow.
    startOrUpdateCard(withoutFollowedSessions(rawSnapshot), ctx, { fullSnapshot: rawSnapshot });
  },

  endImmediate() {
    // The in-app switch also calls this; keeping the same-scope context lets a
    // follow republish raise the card again once the switch returns.
    void endNow();
  },
};

/**
 * Re-render the Live Activity from the snapshot the app last published, so a
 * press that cannot reach the backend still shows its pending notice. The
 * snapshot comes from the persisted mirror — a background press may have
 * launched this process with no in-memory state — and it already carries the
 * counts the card shows, so the update adds only the failure line. Home widget
 * snapshots and timelines are not republished: Home widgets do not render the
 * approving or notice states. Callers that already restored persisted state
 * pass `skipRestore` to avoid repeated keychain reads.
 */
export async function renderStoredSnapshotWithNotice(
  options: { skipRestore?: boolean } = {}
): Promise<void> {
  if (!options.skipRestore) {
    await restorePersistedGlanceable();
  }
  const snapshot = getGlanceableSnapshotForSignedInScope();
  if (snapshot === null) {
    return;
  }
  updateLiveActivityFromSnapshot(snapshot);
  // Keep the background press alive until ActivityKit has applied its notice.
  await liveCard?.pendingUpdate;
}
