/* eslint-disable max-lines -- one publisher state machine: derive, gate, renew, coalesce, and terminal end */
import {
  buildGlanceableSnapshot,
  buildOpaqueScopeKey,
  GLANCEABLE_COALESCE_MS,
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  GLANCEABLE_STALE_MS,
  GLANCEABLE_TERMINAL_MS,
  type GlanceableAgentsSnapshot,
  isEligibleGlanceableWork,
  isStartableGlanceableWork,
  isTerminalGlanceableStatus,
  shouldDiscardGlanceableRevision,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetDetails,
  emptyHomeWidgetDetails,
  type HomeWidgetDetails,
} from '@kilocode/app-shared/home-widget';
import { epochMsToIso, parseTimestamp } from '@kilocode/app-shared/utils';

import { isSignOutActive, subscribeSignOutActive } from '@/lib/auth/sign-out-state';

import { isGlanceableFixtureHeld } from './fixture-hold';
import { getFollowedSessionIds, rememberSnapshotRows } from './followed-sessions';
import {
  getHomeWidgetDetails,
  hasSameHomeWidgetDetails,
  setHomeWidgetDetails,
} from './home-widget-data';
import { type NewestSessionRow, newestSessionTitle } from './newest-session';
import { hasSameGlanceableContent, withStatus } from './snapshot-transforms';
import {
  getGlanceableDelivery,
  type GlanceableSink,
  type GlanceableSinkContext,
  guardSink,
  writeGlanceableFrame,
} from './sink-registry';
import { getSurfaceExtras, setSurfaceExtras } from './surface-extras';
import { selectWaitingAsk, type WaitingAsk, type WaitingAskRow } from './waiting-ask';

export { hasSameGlanceableContent, withStatus };

/**
 * Framework-agnostic publisher state machine. Derives one versioned snapshot
 * from the active-sessions tray cache, coalesces later happy updates, starts
 * the activity on the first eligible emit, and schedules the 8 s terminal end
 * when work becomes empty. The React glue is `mount.tsx`.
 */

export type GlanceablePublisherContext = {
  userId: string;
  organizationId: string | null;
};

export type GlanceablePublisherOptions = {
  sinks: readonly GlanceableSink[];
  /** Seeded from the persisted last snapshot so revision stays monotonic. */
  initial?: GlanceableAgentsSnapshot | null;
  /**
   * Revision floor for a publisher that starts with no current snapshot: a sink
   * drops a frame at or below the revision it holds, so the first frame this
   * publisher writes still outranks the one already on the surfaces.
   */
  initialRevision?: number;
  now?: () => number;
  coalesceMs?: number;
  terminalMs?: number;
  /**
   * Monotonic terminal-blank epoch reader (see cleanup). The publisher captures
   * it at construction and refuses to emit once it advances, so a live cache
   * success after a signed-out or privacy blank cannot republish or restart.
   */
  terminalBlankEpoch?: () => number;
  /**
   * Confirmed-lost-org latch reader (see cleanup). Read on every emit, not at
   * construction, so a publisher rebuilt by a token refresh or a remount stays
   * silent until a successful org list confirms membership again.
   */
  orgLost?: () => boolean;
  /**
   * The one waiting ask the activity's action buttons can name, or null when
   * nothing waits (see `selectWaitingAsk`). Data in, data out: the publisher
   * never touches the store itself, so the headless wiring and the app wiring
   * cannot drift. Absent when no surface can action an ask.
   */
  onWaitingAskChange?: (ask: WaitingAsk | null) => void;
  /**
   * A session the ask selection must skip, while its row still counts in the
   * snapshot. The post-answer refresh passes the session it just answered, once
   * the action that answered it ended the ask: its tray row can still read
   * permission/question while the control plane's status sync lands and it is
   * usually the oldest asking row, so selecting it would re-offer the action
   * the user already took and leave a second waiting session unrecorded.
   * Skipping it at selection, not by dropping the row, keeps the counts coming
   * from the tray. Absent while the ask still waits: its row is then the truth,
   * and the retry has to answer that same session.
   */
  skipWaitingAskSessionId?: string;
  /**
   * Subscribe to the events that change a fact a sink reads at draw time rather
   * than from the frame (the recorded ask's request binding). The publisher
   * redraws the frame it already emits on each one, so a surface can offer
   * Approve the moment the ask is bound instead of on the next heartbeat.
   * Returns the unsubscribe, run from `dispose()`.
   */
  subscribeAskBound?: (listener: () => void) => () => void;
  /**
   * Whether to subscribe to the sign-out fence clearing so a cache event held
   * by the fence can be replayed. The app mount keeps its publisher for the
   * signed-in context and wants it; one-shot publishers are discarded when
   * their run ends, so they skip it instead of leaving a listener in the
   * module-level set. Defaults to true.
   */
  replayOnSignOutCleared?: boolean;
};

type TimerHandle = ReturnType<typeof setTimeout>;

/** Above this tray size the retained derivation is dropped and every derive runs in full. */
const MAX_DERIVE_CACHE_ROWS = 256;

/** The ordered copy of every row field the snapshot, title, widget and ask builders read. */
type CachedDeriveRow = {
  id?: string;
  status: string;
  statusUpdatedAt?: string | null;
  scheduledAt?: string | null;
  title?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  connectionId?: string | null;
  cloudAgentSessionId?: string | null;
  approvalKey?: string | null;
};

type DeriveCacheEntry = {
  rows: readonly CachedDeriveRow[];
  userId: string;
  organizationId: string | null;
  followedIds: readonly string[];
  blankEpoch: number;
  orgLost: boolean;
  derivedAt: number;
  snapshot: GlanceableAgentsSnapshot;
  newestSessionTitle: string | null;
  homeDetails: HomeWidgetDetails;
  waitingAsk: WaitingAsk | null;
};

type PublisherSessionRow = NewestSessionRow & WaitingAskRow & { approvalKey?: string | null };

type DeriveFastPathInput = {
  followedIds: readonly string[];
  checkedAt: number;
  now: number;
};

type FinishDeriveInput = {
  previousTitle: string | null;
  nextTitle: string | null;
  sameHomeDetails: boolean;
  now: number;
};

function copyDeriveRow(row: PublisherSessionRow): CachedDeriveRow {
  return {
    id: row.id,
    status: row.status,
    statusUpdatedAt: row.statusUpdatedAt,
    scheduledAt: row.scheduledAt,
    title: row.title,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    lastActivityAt: row.lastActivityAt,
    connectionId: row.connectionId,
    cloudAgentSessionId: row.cloudAgentSessionId,
    approvalKey: row.approvalKey,
  };
}

function copyDeriveRows(rows: readonly PublisherSessionRow[]): readonly CachedDeriveRow[] {
  const copied: CachedDeriveRow[] = [];
  for (const row of rows) {
    copied.push(copyDeriveRow(row));
  }
  return copied;
}

/** Collision-free ordered field comparison against the retained derive entry. */
function sameDeriveRows(
  rows: readonly PublisherSessionRow[],
  cached: readonly CachedDeriveRow[]
): boolean {
  if (rows.length !== cached.length) {
    return false;
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const entry = cached[index];
    if (row === undefined || entry === undefined) {
      return false;
    }
    if (
      row.id !== entry.id ||
      row.status !== entry.status ||
      row.statusUpdatedAt !== entry.statusUpdatedAt ||
      row.scheduledAt !== entry.scheduledAt ||
      row.title !== entry.title ||
      row.createdAt !== entry.createdAt ||
      row.updatedAt !== entry.updatedAt ||
      row.lastActivityAt !== entry.lastActivityAt ||
      row.connectionId !== entry.connectionId ||
      row.cloudAgentSessionId !== entry.cloudAgentSessionId ||
      row.approvalKey !== entry.approvalKey
    ) {
      return false;
    }
  }
  return true;
}

function sortedFollowedIds(followed: ReadonlySet<string>): readonly string[] {
  // Hermes does not implement Array.prototype.toSorted.
  return [...followed].sort();
}

function sameFollowedIds(current: readonly string[], cached: readonly string[]): boolean {
  if (current.length !== cached.length) {
    return false;
  }
  for (let index = 0; index < current.length; index += 1) {
    if (current[index] !== cached[index]) {
      return false;
    }
  }
  return true;
}

function sameDeriveHomeDetails(a: HomeWidgetDetails, b: HomeWidgetDetails): boolean {
  return (
    (a.approvalKey ?? null) === (b.approvalKey ?? null) &&
    (a.primaryKind ?? null) === (b.primaryKind ?? null) &&
    a.primaryTitle === b.primaryTitle &&
    a.waitingAgents.length === b.waitingAgents.length &&
    a.waitingAgents.every((row, index) => {
      const other = b.waitingAgents[index];
      return row.title === other?.title && row.kind === other.kind;
    }) &&
    a.scheduledAgents.length === b.scheduledAgents.length &&
    a.scheduledAgents.every((row, index) => {
      const other = b.scheduledAgents[index];
      return row.title === other?.title && row.scheduledAt === other.scheduledAt;
    })
  );
}

/** The latest cache event seen while the sign-out fence held the publisher. */
type GatedUpdate =
  | {
      readonly type: 'sessions';
      readonly sessions: readonly (NewestSessionRow & WaitingAskRow)[];
      readonly ctx: GlanceablePublisherContext;
      readonly checkedAt: number;
    }
  | { readonly type: 'error'; readonly ctx: GlanceablePublisherContext }
  | { readonly type: 'fetchStarted'; readonly ctx: GlanceablePublisherContext };

/**
 * Renew the published deadline once the surface is within this margin of its
 * stale frame (`updatedAt + GLANCEABLE_STALE_MS`). The tray heartbeats every
 * 10–30 s, so renewing at half the window leaves the heartbeat free to rewrite
 * the native surface only once per half window, not once per heartbeat, while
 * still refreshing well before the widget stale frame and the Live Activity
 * stale date land.
 */
export const GLANCEABLE_RENEW_MARGIN_MS = GLANCEABLE_STALE_MS / 2;

/**
 * Ceiling for the renewal retry backoff. A sink that rejects every write never
 * advances the published deadline, so without a bound the unchanged-content
 * renewal would re-emit on every heartbeat — the in-app amplification the heat
 * fix removed. The wait doubles from the coalesce window to this ceiling, so a
 * transient ActivityKit failure is still retried within seconds while a
 * permanently broken surface is attempted at most once per five minutes.
 */
export const GLANCEABLE_RENEW_RETRY_MAX_MS = 5 * 60_000;

/**
 * Wait before the next renewal attempt, from the number of consecutive writes
 * whose sinks rejected them: one coalesce window for the first, then doubling
 * up to the ceiling. A landed write clears the count, so a surface that
 * recovers is back to the normal renewal cadence at once.
 */
export function glanceableRenewRetryDelayMs(failures: number): number {
  const delay = GLANCEABLE_COALESCE_MS * 2 ** Math.max(0, failures - 1);
  return Math.min(delay, GLANCEABLE_RENEW_RETRY_MAX_MS);
}

export class GlanceablePublisher {
  private readonly sinks: readonly GlanceableSink[];
  private readonly now: () => number;
  private readonly coalesceMs: number;
  private readonly terminalMs: number;
  private readonly terminalBlankEpoch: () => number;
  private readonly blankEpochAtStart: number;
  private readonly initialRevision: number;
  private readonly orgLost: () => boolean;
  private readonly onWaitingAskChange?: (ask: WaitingAsk | null) => void;
  private readonly skipWaitingAskSessionId?: string;
  private readonly unsubscribeAskBound: (() => void) | null;
  private readonly unsubscribeSignOut: (() => void) | null;
  /** The latest derive held back by the sign-out fence, replayed when it clears. */
  private gatedUpdate: GatedUpdate | null = null;
  /** The context of the last emit, so `redraw` can write the frame again. */
  private lastEmitContext: GlanceableSinkContext | null = null;
  private current: GlanceableAgentsSnapshot | null;
  private activityStarted: boolean;
  /**
   * `updatedAt` of the frame the native surface accepted, i.e. the one its stale
   * deadline keys off. A heartbeat whose visible content did not change leaves
   * it alone, so the renewal gate can tell how close that deadline is. A
   * rejected write leaves it alone too, so the frame the surface actually holds
   * is still the one measured.
   */
  private lastPublishedAt: number | null = null;
  /**
   * Consecutive writes whose sinks rejected them. The renewal retry spaces
   * itself by this count, so a sink that throws on every call cannot make the
   * heartbeat re-emit every few seconds. A landed write clears it.
   */
  private writeFailures = 0;
  /**
   * When the last write was attempted, accepted or not. The renewal gate
   * anchors the backoff here, so a rejected renewal spends its wait instead of
   * the heartbeat re-emitting every time. Non-null is also the "a write was
   * attempted in this process" latch the restart reconciliation reads.
   */
  private lastWriteAttemptAt: number | null = null;
  private coalesceTimer: TimerHandle | null = null;
  private terminalTimer: TimerHandle | null = null;
  private pendingCoalesced: {
    snapshot: GlanceableAgentsSnapshot;
    ctx: GlanceableSinkContext;
  } | null = null;
  /** One bounded previous derivation, reused only while every consumed input matches. */
  private deriveCache: DeriveCacheEntry | null = null;

  constructor(options: GlanceablePublisherOptions) {
    this.sinks = options.sinks;
    this.now = options.now ?? (() => Date.now());
    this.coalesceMs = options.coalesceMs ?? GLANCEABLE_COALESCE_MS;
    this.terminalMs = options.terminalMs ?? GLANCEABLE_TERMINAL_MS;
    this.terminalBlankEpoch = options.terminalBlankEpoch ?? (() => 0);
    this.blankEpochAtStart = this.terminalBlankEpoch();
    this.initialRevision = options.initialRevision ?? options.initial?.revision ?? 0;
    this.orgLost = options.orgLost ?? (() => false);
    this.onWaitingAskChange = options.onWaitingAskChange;
    this.skipWaitingAskSessionId = options.skipWaitingAskSessionId;
    this.unsubscribeAskBound =
      options.subscribeAskBound?.(() => {
        this.redraw();
      }) ?? null;
    this.unsubscribeSignOut =
      options.replayOnSignOutCleared === false
        ? null
        : subscribeSignOutActive(() => {
            this.clearDeriveCache();
            if (!isSignOutActive()) {
              this.replayGatedUpdate();
            }
          });
    this.current = options.initial ?? null;
    this.activityStarted = false;
  }

  /**
   * Write the frame the sinks already hold once more. A sink reads some facts at
   * draw time instead of from the frame — the recorded ask's request binding,
   * which decides whether Approve is offered — and those can settle after the
   * frame that recorded the ask. The content is unchanged, but the revision moves
   * on: every sink drops a frame at or below the revision it last applied, so a
   * redraw that kept it would never reach the surface.
   */
  redraw(): void {
    if (this.current === null || this.lastEmitContext === null || this.isGated()) {
      return;
    }
    this.current = { ...this.current, revision: this.current.revision + 1 };
    this.emit(this.current, this.lastEmitContext);
  }

  private clearDeriveCache(): void {
    this.deriveCache = null;
  }

  /**
   * Cache success: derive the next snapshot from the current session rows. The
   * rows carry both the newest-session fields the Home Screen widgets read and
   * the session id the activity's action buttons need.
   */
  handleSessions(
    sessions: readonly PublisherSessionRow[],
    ctx: GlanceablePublisherContext,
    checkedAt: number = this.now()
  ): void {
    // A dev fixture owns the surfaces and the ask it recorded: stay silent
    // without clearing that ask.
    if (isGlanceableFixtureHeld()) {
      this.clearDeriveCache();
      return;
    }
    if (this.isGated()) {
      this.clearDeriveCache();
      // Nothing is asking while the publisher is gated: a terminal blank must
      // not leave an approvable ask behind for the action buttons.
      this.noteWaitingAsk(null);
      if (isSignOutActive()) {
        this.gatedUpdate = { type: 'sessions', sessions, ctx, checkedAt };
      }
      return;
    }
    const publishRows: readonly PublisherSessionRow[] = sessions;
    const followed = getFollowedSessionIds();
    const followedIds = sortedFollowedIds(followed);
    const now = this.now();
    if (this.tryFastDerive(publishRows, ctx, { followedIds, checkedAt, now })) {
      return;
    }
    const cachedRows =
      publishRows.length <= MAX_DERIVE_CACHE_ROWS ? copyDeriveRows(publishRows) : null;
    this.clearDeriveCache();

    const previousTitle = getSurfaceExtras().newestSessionTitle;
    const nextTitle = newestSessionTitle(sessions);
    const derivedHomeDetails = buildHomeWidgetDetails(sessions);
    // The approval key is minted server-side from the session and permission ids
    // and cannot be recomputed here. Keep the key already held while the ask it
    // was minted for is still the visible one; a press re-checks the digest, so a
    // stale key can never approve a different request.
    const heldHomeDetails = getHomeWidgetDetails();
    const nextHomeDetails =
      derivedHomeDetails.approvalKey === null &&
      heldHomeDetails.approvalKey !== null &&
      hasSameHomeWidgetDetails(heldHomeDetails, derivedHomeDetails)
        ? { ...derivedHomeDetails, approvalKey: heldHomeDetails.approvalKey }
        : derivedHomeDetails;
    const sameHomeDetails = hasSameHomeWidgetDetails(heldHomeDetails, nextHomeDetails);
    setHomeWidgetDetails(nextHomeDetails, checkedAt);
    setSurfaceExtras({ ...getSurfaceExtras(), newestSessionTitle: nextTitle });
    getGlanceableDelivery().registerScopeTokens(ctx.organizationId, ctx.userId);
    this.applyExpiry(now, ctx);

    const snapshot = buildGlanceableSnapshot({
      sessions,
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      now,
      previousRevision: this.current?.revision ?? this.initialRevision,
    });
    rememberSnapshotRows(snapshot.scopeKey, sessions);

    // The rows are the only place the session id exists, so the ask is selected
    // here, on every heartbeat, before the unchanged-content gate below: that
    // gate is about the native surface, and the ask is not part of it. The
    // visible content can stay identical — the same counts and wait anchor —
    // while the session that waits changes, because neither the session id nor
    // the tray order is a snapshot field: a tie on `statusUpdatedAt` resolves to
    // the first asking row, and an answered row leaving while another starts
    // keeps the counts. Selecting before the gate, not after it, is what keeps
    // the Approve/Open target on the row that is actually asking.
    const waitingAsk = isEligibleGlanceableWork(snapshot)
      ? selectWaitingAsk(this.askRows(sessions, followed), ctx, now)
      : null;
    this.noteWaitingAsk(waitingAsk);
    this.finishDerive(snapshot, ctx, {
      previousTitle,
      nextTitle,
      sameHomeDetails,
      now,
    });
    if (cachedRows === null) {
      this.clearDeriveCache();
      return;
    }
    this.deriveCache = {
      rows: cachedRows,
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      followedIds,
      blankEpoch: this.terminalBlankEpoch(),
      orgLost: this.orgLost(),
      derivedAt: now,
      snapshot,
      newestSessionTitle: nextTitle,
      homeDetails: nextHomeDetails,
      waitingAsk,
    };
  }

  private tryFastDerive(
    sessions: readonly PublisherSessionRow[],
    ctx: GlanceablePublisherContext,
    { followedIds, checkedAt, now }: DeriveFastPathInput
  ): boolean {
    const entry = this.deriveCache;
    if (entry === null) {
      return false;
    }
    if (
      entry.userId !== ctx.userId ||
      entry.organizationId !== ctx.organizationId ||
      entry.blankEpoch !== this.terminalBlankEpoch() ||
      entry.orgLost !== this.orgLost()
    ) {
      this.clearDeriveCache();
      return false;
    }
    if (
      now < entry.derivedAt ||
      now - entry.derivedAt >= GLANCEABLE_RENEW_MARGIN_MS ||
      sessions.length > MAX_DERIVE_CACHE_ROWS ||
      (this.current !== null && now >= parseTimestamp(this.current.expiresAt).getTime())
    ) {
      this.clearDeriveCache();
      return false;
    }
    if (this.current !== null && this.current.scopeKey !== entry.snapshot.scopeKey) {
      this.clearDeriveCache();
      return false;
    }
    if (
      !sameDeriveRows(sessions, entry.rows) ||
      !sameFollowedIds(followedIds, entry.followedIds) ||
      !sameDeriveHomeDetails(getHomeWidgetDetails(), entry.homeDetails)
    ) {
      return false;
    }
    const previousTitle = getSurfaceExtras().newestSessionTitle;
    const nextTitle = entry.newestSessionTitle;
    setHomeWidgetDetails(entry.homeDetails, checkedAt);
    setSurfaceExtras({ ...getSurfaceExtras(), newestSessionTitle: nextTitle });
    getGlanceableDelivery().registerScopeTokens(ctx.organizationId, ctx.userId);
    const snapshot: GlanceableAgentsSnapshot = {
      ...entry.snapshot,
      revision: (this.current?.revision ?? this.initialRevision) + 1,
      updatedAt: epochMsToIso(now),
      expiresAt: epochMsToIso(now + GLANCEABLE_SNAPSHOT_EXPIRY_MS),
    };
    rememberSnapshotRows(snapshot.scopeKey, sessions);
    this.noteWaitingAsk(
      entry.waitingAsk === null ? null : { ...entry.waitingAsk, recordedAt: now }
    );
    this.finishDerive(snapshot, ctx, {
      previousTitle,
      nextTitle,
      sameHomeDetails: true,
      now,
    });
    return true;
  }

  private finishDerive(
    snapshot: GlanceableAgentsSnapshot,
    ctx: GlanceablePublisherContext,
    { previousTitle, nextTitle, sameHomeDetails, now }: FinishDeriveInput
  ): void {
    // Every heartbeat writes the tray cache, so a write whose visible content
    // did not change must not re-render the widget or update the ongoing
    // notification / Live Activity. It must still renew the deadline before it
    // lapses, because `updatedAt`/`expiresAt`, the widget stale frame, and the
    // Live Activity stale date all key off the published write: skipping the
    // renewal would falsely flag confirmed-current data as stale, while
    // publishing every heartbeat would rewrite the native surface every few
    // seconds. So renew only once the published frame approaches its stale
    // window, and renew through `emit` rather than `publish`: the start/update
    // call is what retries a Live Activity start the sink could not raise (a
    // transient ActivityKit failure, or a start deferred behind a dismissal),
    // and leaving it out of the renewal would strand that surface until the
    // count next changed. Keep the revision monotonic for the next real emit,
    // and leave any pending coalesced emit alone. A renewal the sinks rejected is
    // retried on a doubling backoff rather than on every heartbeat, so a
    // permanently broken surface cannot re-emit forever. The first eligible emit
    // (nothing started yet) is exempt: it is what raises the surface.
    //
    // Nothing attempted yet in this process is exempt too. The native surfaces
    // outlive the JS process: after a restart inside the 8 s terminal window the
    // persisted snapshot is already empty, so an unchanged empty heartbeat would
    // return here and the Android sink's `!notificationActive → endNotification`
    // dismissal would never run, leaving the orphaned ongoing card in the shade.
    // Let the first write through so each sink reconciles the surface it finds.
    if (
      this.lastWriteAttemptAt !== null &&
      this.current !== null &&
      sameHomeDetails &&
      hasSameGlanceableContent(
        { snapshot: this.current, newestSessionTitle: previousTitle },
        { snapshot, newestSessionTitle: nextTitle }
      ) &&
      (this.activityStarted || !isEligibleGlanceableWork(snapshot))
    ) {
      if (isEligibleGlanceableWork(snapshot) && this.isRenewalDue(now)) {
        // The renewal frame carries the same visible content as any pending
        // coalesced emit but a newer revision, so emitting it supersedes that
        // timer: leaving the timer armed would republish the older frame after
        // this one and move `lastPublishedAt` backwards, marking the surface
        // stale again right after it was renewed.
        this.cancelCoalesce();
        this.emit(snapshot, ctx);
      }
      this.current = snapshot;
      return;
    }

    const previousNeedsApproval = this.current?.needsApproval ?? 0;

    if (isEligibleGlanceableWork(snapshot)) {
      this.cancelTerminal();
      if (!this.activityStarted) {
        // First eligible emit starts the activity immediately, no coalesce wait.
        this.emit(snapshot, ctx);
        this.activityStarted = true;
      } else if (
        snapshot.needsInput !== this.current?.needsInput ||
        snapshot.needsApproval !== previousNeedsApproval
      ) {
        // Actionable needs-input/approval changes must reach the launcher
        // immediately: `needsApproval` gates the Approve control on every
        // surface, and a question <-> permission move keeps `needsInput`
        // constant while that control appears or disappears.
        this.cancelCoalesce();
        this.emit(snapshot, ctx);
      } else {
        this.scheduleCoalesced(snapshot, ctx);
      }
    } else {
      this.cancelCoalesce();
      this.publish(snapshot);
      if (this.activityStarted) {
        // Happy → empty: terminal end after the brief empty window.
        this.scheduleTerminal();
      }
      this.activityStarted = false;
    }
    this.current = snapshot;
  }

  /** First fetch in flight with no snapshot yet: waiting, never started. */
  handleFetchStarted(ctx: GlanceablePublisherContext): void {
    if (this.isGated()) {
      if (this.gatedUpdate === null && isSignOutActive()) {
        this.gatedUpdate = { type: 'fetchStarted', ctx };
      }
      return;
    }
    this.clearDeriveCache();
    getGlanceableDelivery().registerScopeTokens(ctx.organizationId, ctx.userId);
    if (this.current !== null) {
      return;
    }
    const snapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      now: this.now(),
      previousRevision: this.initialRevision,
      status: 'waiting',
    });
    this.publish(snapshot);
    this.current = snapshot;
  }

  /** Cache update failed: keep the last counts only until their original deadline. */
  handleFetchError(ctx: GlanceablePublisherContext): void {
    this.clearDeriveCache();
    if (isGlanceableFixtureHeld()) {
      return;
    }
    // A failed refetch supersedes the ask: the surface now shows stale counts,
    // so a still-recorded waiting session must not stay approvable from it.
    this.noteWaitingAsk(null);
    if (this.isGated()) {
      if (isSignOutActive()) {
        this.gatedUpdate = { type: 'error', ctx };
      }
      return;
    }
    if (this.current === null) {
      return;
    }
    // A publisher writes frames of its own scope only. A held frame under any
    // other scope key is not this context's state.
    if (this.current.scopeKey !== buildOpaqueScopeKey(ctx)) {
      this.current = null;
      return;
    }
    // A fetch error supersedes any pending coalesced happy emit: otherwise the
    // pre-error snapshot would fire later and overwrite the stale counts.
    this.cancelCoalesce();
    const snapshot = withStatus(this.current, 'stale', this.now());
    if (snapshot === this.current) {
      return;
    }
    if (snapshot.status === 'expired') {
      this.cancelTerminal();
      this.activityStarted = false;
    }
    if (isStartableGlanceableWork(snapshot)) {
      // A failed refresh must never empty the shade. `publish` only updates a
      // card that is already posted, so a restart that could not reach the
      // server (the post is gone with the process) would leave the shade blank
      // even though the durable mirror still holds waiting or running work.
      // `emit` re-posts it from the last known counts, without an alert.
      this.emit(snapshot, ctx);
      this.activityStarted = true;
    } else {
      this.publish(snapshot);
    }
    this.current = snapshot;
  }

  /**
   * Apply an incoming snapshot (future background delivery). Older revisions
   * are discarded; the local account epoch is applied by the caller.
   */
  applySnapshot(incoming: GlanceableAgentsSnapshot, ctx: GlanceablePublisherContext): void {
    this.clearDeriveCache();
    if (this.isGated()) {
      return;
    }
    if (this.current !== null && shouldDiscardGlanceableRevision(incoming, this.current)) {
      return;
    }
    if (!isTerminalGlanceableStatus(incoming.status)) {
      getGlanceableDelivery().registerScopeTokens(ctx.organizationId, ctx.userId);
    }
    setHomeWidgetDetails(emptyHomeWidgetDetails());
    // A late background delivery supersedes a pending coalesced emit and any
    // pending 8 s terminal, so neither can fire after the newer snapshot.
    this.cancelCoalesce();
    this.cancelTerminal();
    if (isEligibleGlanceableWork(incoming)) {
      this.emit(incoming, ctx);
      this.activityStarted = true;
    } else {
      this.publish(incoming);
      this.activityStarted = false;
    }
    this.current = incoming;
  }

  dispose(): void {
    this.cancelCoalesce();
    this.cancelTerminal();
    this.unsubscribeAskBound?.();
    this.unsubscribeSignOut?.();
    this.gatedUpdate = null;
    this.clearDeriveCache();
  }

  /**
   * Replay the last cache event that landed while the sign-out fence held the
   * publisher. A failed or aborted transition clears the fence without rebuilding
   * the publisher, so the update it withheld is still the latest cache state. A
   * terminal blank or lost org leaves `isGated()` true and owns the surfaces.
   */
  private replayGatedUpdate(): void {
    const pending = this.gatedUpdate;
    this.gatedUpdate = null;
    if (pending === null || this.isGated()) {
      return;
    }
    if (pending.type === 'sessions') {
      this.handleSessions(pending.sessions, pending.ctx, pending.checkedAt);
    } else if (pending.type === 'error') {
      this.handleFetchError(pending.ctx);
    } else {
      this.handleFetchStarted(pending.ctx);
    }
  }

  private isGated(): boolean {
    // The fixture hold is dev-only: only the `__DEV__` fixture harness sets it.
    return (
      this.terminalBlankEpoch() !== this.blankEpochAtStart ||
      this.orgLost() ||
      isSignOutActive() ||
      isGlanceableFixtureHeld()
    );
  }

  /** Hand the current ask to the consumer, when one is wired. */
  private noteWaitingAsk(ask: WaitingAsk | null): void {
    this.onWaitingAskChange?.(ask);
  }

  /**
   * The rows the ask selection may name: every row except the session whose ask
   * was already actioned, and every session this device follows. A followed
   * session has its own card and its own Approve, so the aggregate card's
   * Approve must never answer its request. Both still count in the snapshot.
   */
  private askRows(
    sessions: readonly (NewestSessionRow & WaitingAskRow)[],
    followed: ReadonlySet<string>
  ): readonly (NewestSessionRow & WaitingAskRow)[] {
    const skip = this.skipWaitingAskSessionId;
    if (skip === undefined && followed.size === 0) {
      return sessions;
    }
    return sessions.filter(
      row => row.id !== skip && (row.id === undefined || !followed.has(row.id))
    );
  }

  /**
   * Whether an unchanged heartbeat should retry the native surface. The last
   * accepted frame must be at or past the renewal margin (or none was ever
   * accepted), and the backoff from a rejected write must have elapsed. A
   * rejected write leaves the surface on an older frame than the one the last
   * emit carried, so it skips the margin check and retries on the backoff alone:
   * the wait anchors at the rejected attempt, not at the older accepted frame,
   * so a change the sinks rejected cannot be held back until that frame nears
   * its stale window. The backoff is what keeps a sink that rejects every write
   * from re-emitting on every heartbeat: the rejected attempt spends the wait,
   * which doubles to a ceiling, instead of the published deadline staying frozen
   * and re-arming the renewal each heartbeat.
   */
  private isRenewalDue(now: number): boolean {
    if (
      this.writeFailures === 0 &&
      this.lastPublishedAt !== null &&
      now - this.lastPublishedAt < GLANCEABLE_RENEW_MARGIN_MS
    ) {
      return false;
    }
    return (
      this.lastWriteAttemptAt === null ||
      now - this.lastWriteAttemptAt >= glanceableRenewRetryDelayMs(this.writeFailures)
    );
  }

  private emit(snapshot: GlanceableAgentsSnapshot, ctx: GlanceableSinkContext): void {
    this.writeFrame(snapshot, ctx);
  }

  private publish(snapshot: GlanceableAgentsSnapshot): void {
    this.writeFrame(snapshot, null);
  }

  /**
   * Write one frame through the sinks and record the outcome. The published
   * deadline is the frame the native surface accepted, so it advances only when
   * every sink write landed. A rejected write is not dropped: it raises the
   * failure count, which holds the renewal gate on its backoff so the frame is
   * retried while the counts stay stable, instead of the heartbeat re-emitting
   * every few seconds.
   */
  private writeFrame(snapshot: GlanceableAgentsSnapshot, ctx: GlanceableSinkContext | null): void {
    this.lastWriteAttemptAt = this.now();
    if (ctx !== null) {
      this.lastEmitContext = ctx;
    }
    if (writeGlanceableFrame(this.sinks, snapshot, ctx)) {
      this.lastPublishedAt = parseTimestamp(snapshot.updatedAt).getTime();
      this.writeFailures = 0;
      return;
    }
    this.writeFailures += 1;
  }

  private scheduleCoalesced(snapshot: GlanceableAgentsSnapshot, ctx: GlanceableSinkContext): void {
    this.pendingCoalesced = { snapshot, ctx };
    if (this.coalesceTimer !== null) {
      return;
    }
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = null;
      const pending = this.pendingCoalesced;
      this.pendingCoalesced = null;
      if (pending !== null && !this.isGated()) {
        this.emit(pending.snapshot, pending.ctx);
      }
    }, this.coalesceMs);
  }

  private scheduleTerminal(): void {
    if (this.terminalTimer !== null) {
      return;
    }
    this.terminalTimer = setTimeout(() => {
      this.terminalTimer = null;
      // A fixture applied inside the window owns the surfaces now.
      if (isGlanceableFixtureHeld()) {
        return;
      }
      this.activityStarted = false;
      for (const sink of this.sinks) {
        guardSink('terminal_end', () => {
          if (!sink.waitForNativeTerminal) {
            sink.endImmediate();
          }
        });
      }
    }, this.terminalMs);
  }

  private cancelCoalesce(): void {
    if (this.coalesceTimer !== null) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    this.pendingCoalesced = null;
  }

  private cancelTerminal(): void {
    if (this.terminalTimer !== null) {
      clearTimeout(this.terminalTimer);
      this.terminalTimer = null;
    }
  }

  /** Publish an expired snapshot (zero counts) once the current one lapses. */
  private applyExpiry(now: number, ctx: GlanceablePublisherContext): boolean {
    if (this.current === null || now < parseTimestamp(this.current.expiresAt).getTime()) {
      return false;
    }
    const snapshot = buildGlanceableSnapshot({
      sessions: [],
      userId: ctx.userId,
      organizationId: ctx.organizationId,
      now,
      previousRevision: this.current.revision,
      status: 'expired',
    });
    this.cancelCoalesce();
    this.cancelTerminal();
    this.publish(snapshot);
    this.current = snapshot;
    this.activityStarted = false;
    this.clearDeriveCache();
    return true;
  }
}
