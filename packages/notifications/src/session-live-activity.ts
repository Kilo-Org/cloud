import {
  glanceableStatusKind,
  LIVE_ACTIVITY_MAX_LIFETIME_MS,
  type GlanceableSessionRow,
  type GlanceableStatusKind,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { glanceableSessionTitle } from '@kilocode/app-shared/home-widget';
import { timestampMs, timestampToIso } from '@kilocode/app-shared/utils';
import {
  SESSION_LIVE_COMMAND_LIMIT,
  SESSION_LIVE_PLAN_STEP_LIMIT,
  SESSION_LIVE_TARGET_LIMIT,
  sessionLiveText,
  type SessionLiveChanges,
  type SessionLiveFailureKind,
  type SessionLivePlan,
  type SessionLiveStep,
} from '@kilocode/session-ingest-contracts/session-live-summary';

import {
  agentNotificationKindForGlanceableSnapshot,
  LIVE_ACTIVITY_RELEVANCE,
  LIVE_ACTIVITY_TIE_BREAK_LIMIT,
} from './push-presentation';
import {
  isFinishedSessionCardStatus,
  SESSION_CARD_QUIET_AFTER_MS,
  type SessionCardStatusKind,
  type SessionLiveActivityContentState,
  type SessionLiveOutcomeKind,
} from './session-live-content';

/**
 * The session card title (spec "Content" rule 2): the card draws exactly what
 * the Home widget row draws. An untitled session and the backend
 * `New session - <ISO>` placeholder give null, so the card draws
 * `common.agent` instead.
 */
export function sessionLiveActivityTitle(raw: string | null | undefined): string | null {
  return glanceableSessionTitle(raw);
}

/**
 * The facts of one session row that the session card shows: the shared
 * active-session row (`GlanceableSessionRow`, whose nullability policy this
 * row follows) plus the identity and the card-only facts. Every fact the
 * card carries forward from the previous build follows one absence policy: a
 * row that does not carry the fact omits it, and the card then keeps the value
 * it already shows, because a tray rebuild carries only what the tray knows.
 * `failure` is the one such fact whose explicit `null` means something,
 * because it reports that nothing failed. `permissionCommand` is the one fact
 * whose carry is scoped: it answers the request the approval key names, so a
 * row that omits it keeps the remembered command only under that same key.
 * `title` is read only from the row, so it accepts `null` from producers that
 * serialize an absent value and never falls back to the previous build.
 */
export type SessionLiveActivityRow = GlanceableSessionRow & {
  id: string;
  title?: string | null;
  /** The stored summary the ingest service derived, when the row carries it. */
  currentStep?: SessionLiveStep;
  plan?: SessionLivePlan;
  changes?: SessionLiveChanges;
  permissionCommand?: string;
  lastActivityAt?: string;
  costMicrodollars?: number;
  outcome?: SessionLiveOutcomeKind;
  failure?: SessionLiveFailureKind | null;
  startedAt?: string;
  /** True when this session has an open pull request; set on a finished row. */
  prOpened?: boolean;
};

export type SessionLiveActivityBuildOptions = {
  approvalKey: string | null;
  updatedAt: string;
  statusSinceFallback: string;
  /** The content the card already shows, so server-only facts survive a local rebuild. */
  previous?: Partial<SessionLiveActivityContentState> | undefined;
};

/**
 * The one status fold shared by the content builder and the follow-eligibility
 * predicate: an idle row with a failure is a failed turn, every other kind
 * keeps its glanceable kind.
 */
export function foldSessionCardStatusKind(
  base: GlanceableStatusKind,
  failure: SessionLiveFailureKind | null
): SessionCardStatusKind {
  return base === 'idle' && failure !== null ? 'failed' : base;
}

/**
 * The switches and permits that gate following a session card. Android has no
 * system Live Activity switch, so its caller passes `systemAllowed: true`; iOS
 * reads its real switch.
 */
export type SessionFollowGate = {
  liveActivityEnabled: boolean;
  notificationPermissionGranted: boolean;
  systemAllowed: boolean;
};

/**
 * The single definition of session follow eligibility shared by the follow
 * button and both platform controllers: the row must fold to a live (unfinished)
 * card status, and every gate must allow the surface.
 */
export function canFollowSession(row: SessionLiveActivityRow, gate: SessionFollowGate): boolean {
  if (!gate.liveActivityEnabled || !gate.notificationPermissionGranted || !gate.systemAllowed) {
    return false;
  }
  const statusKind = foldSessionCardStatusKind(
    glanceableStatusKind(row.status),
    row.failure ?? null
  );
  return !isFinishedSessionCardStatus(statusKind);
}

/**
 * The larger of the new and the stored cost, so a local update never lowers
 * it. The arguments take the order of `carried` below: the row's own value
 * first and the remembered one second.
 */
function maxCost(
  next: number | null | undefined,
  previous: number | null | undefined
): number | null {
  if (next === null || next === undefined) return previous ?? null;
  if (previous === null || previous === undefined) return next;
  return Math.max(next, previous);
}

/**
 * The keep-the-previous rule for a fact a row may not carry: an absent fact
 * leaves what the card shows, and a carried one replaces it. `null` is not a
 * row value for these facts; the `failure` fact below is the one exception —
 * it reports "no failure" with `null`, so its caller passes the remembered
 * kind as `previous` and an explicit `null` clears it while an absent key
 * keeps it. A caller whose fact answers one specific request narrows what it
 * passes as `previous` instead, so the remembered value is only eligible while
 * that request is still the one the card shows (`permissionCommand`).
 */
function carried<T>(value: T | undefined, previous: T | null | undefined): T | null {
  return value === undefined ? (previous ?? null) : value;
}

/**
 * How a finished session ended: the PR it opened, its diff, or nothing. A row
 * that states neither fact keeps the outcome the card already shows; an
 * explicit `prOpened: false` is a stated fact, so it re-derives instead.
 */
function outcomeKind(
  row: SessionLiveActivityRow,
  changes: SessionLiveChanges | null,
  previous: SessionLiveOutcomeKind | undefined
): SessionLiveOutcomeKind {
  if (row.outcome !== undefined) return row.outcome;
  if (row.prOpened === true) return 'pr_opened';
  if (row.prOpened === undefined && previous !== undefined) return previous;
  return changes === null ? 'none' : 'changes';
}

/**
 * Build the session card content-state from one session row. The app (local
 * start and foreground updates) and the notifications service (remote
 * updates) both use this, so the two producers cannot disagree.
 *
 * - `statusSinceFallback` is used when the row has no usable status time.
 * - One absence policy covers every optional fact: a row that does not carry
 *   a fact omits it, and the card keeps the value it already shows. A tray row
 *   carries no step, plan, diff or outcome, so a local update must not wipe
 *   the ones a push delivered. The outcome follows that order: the row's own
 *   outcome first, then an opened pull request, then the remembered outcome,
 *   and the diff derivation last.
 * - `prOpened: false` is a stated fact, not an absent one: it reports that no
 *   pull request is open, so it does not carry the remembered outcome forward.
 *   Only a row that omits `prOpened` entirely keeps it.
 * - `failure` is one exception to that policy. A finished row with a
 *   failure reads as the `failed` kind, which the layout draws as a stopped
 *   turn. A row that carries `failure: null` reports no failure and clears the
 *   remembered one; a row with no `failure` key at all cannot report it either
 *   way, so the remembered failure survives, which is what keeps a
 *   push-delivered `failed` card through a tray rebuild.
 * - `permissionCommand` is the other exception: it names the request
 *   `approvalKey` names, so the remembered command carries only while the key
 *   is the same one it was recorded under, and a new key keeps only the
 *   command its own row states.
 * - Every text field is read through the shared display rule before it reaches
 *   the card, so a value from any producer draws as the line it stands for.
 */
export function buildSessionLiveActivityContentState(
  row: SessionLiveActivityRow,
  options: SessionLiveActivityBuildOptions
): SessionLiveActivityContentState {
  const previous = options.previous;
  const base = glanceableStatusKind(row.status);
  const failure = carried(row.failure, previous?.failure?.kind ?? null);
  const statusKind = foldSessionCardStatusKind(base, failure);
  const approvalKey = row.status === 'permission' ? options.approvalKey : null;
  const changes = carried(row.changes, previous?.changes);
  const finished = isFinishedSessionCardStatus(statusKind);
  const step = carried(row.currentStep, previous?.currentStep);
  const plan = carried(row.plan, previous?.plan);
  const command = carried(
    row.permissionCommand,
    approvalKey !== null && approvalKey === previous?.approvalKey
      ? previous?.permissionCommand
      : null
  );
  return {
    sessionId: row.id,
    title: sessionLiveActivityTitle(row.title),
    statusKind,
    statusSince: timestampToIso(row.statusUpdatedAt) ?? options.statusSinceFallback,
    scheduledAt: statusKind === 'scheduled' ? timestampToIso(row.scheduledAt) : null,
    awaitingPermission: approvalKey !== null,
    approvalKey,
    updatedAt: options.updatedAt,
    currentStep:
      step === null
        ? null
        : { ...step, target: sessionLiveText(step.target, SESSION_LIVE_TARGET_LIMIT) },
    plan:
      plan === null
        ? null
        : { ...plan, current: sessionLiveText(plan.current, SESSION_LIVE_PLAN_STEP_LIMIT) },
    permissionCommand:
      approvalKey === null ? null : sessionLiveText(command, SESSION_LIVE_COMMAND_LIMIT),
    changes,
    lastActivityAt: timestampToIso(row.lastActivityAt) ?? previous?.lastActivityAt ?? null,
    costMicrodollars: maxCost(row.costMicrodollars, previous?.costMicrodollars),
    outcome: finished ? { kind: outcomeKind(row, changes, previous?.outcome?.kind) } : null,
    failure: failure === null || statusKind !== 'failed' ? null : { kind: failure },
    startedAt: timestampToIso(row.startedAt) ?? previous?.startedAt ?? null,
  };
}

/**
 * The moment a card can no longer claim to be current, in epoch milliseconds.
 *
 * This is the single quiet-window rule shared by server push planning and the
 * mobile foreground rebuild. A running card with a parseable `lastActivityAt`
 * goes stale at the end of the quiet window after that activity; every other
 * card keeps the caller's default stale window. A running card whose quiet
 * deadline falls after the default window is capped by the default window.
 */
export function sessionCardStaleAtMs(
  content: Pick<Partial<SessionLiveActivityContentState>, 'statusKind' | 'lastActivityAt'>,
  defaultStaleAtMs: number
): number {
  if (content.statusKind !== 'running') return defaultStaleAtMs;
  const at = timestampMs(content.lastActivityAt);
  if (at === null) return defaultStaleAtMs;
  return Math.min(defaultStaleAtMs, at + SESSION_CARD_QUIET_AFTER_MS);
}

/**
 * The moment a card can no longer claim to be current, in Unix seconds.
 *
 * A working card goes stale at the end of the quiet window after the last
 * activity the server saw, so a card whose agent stopped reporting activity
 * reaches its stale date and the layout can draw the quiet warning. Every
 * other card keeps the caller's own window (`defaultStaleAtSeconds`), which is
 * the same stale window the aggregate card uses.
 */
export function sessionCardStaleAtSeconds(
  content: Pick<Partial<SessionLiveActivityContentState>, 'statusKind' | 'lastActivityAt'>,
  defaultStaleAtSeconds: number
): number {
  return Math.floor(sessionCardStaleAtMs(content, defaultStaleAtSeconds * 1000) / 1000);
}

/**
 * ActivityKit ends a Live Activity after at most 8 hours. A session card token
 * older than this can no longer reach a card, so the server ignores and drops
 * it, and its session counts as unfollowed again.
 */
export const SESSION_LIVE_ACTIVITY_MAX_AGE_MS = LIVE_ACTIVITY_MAX_LIFETIME_MS;

// The recency term counts from this fixed origin, so two scores computed at
// different times compare correctly.
const RECENCY_ORIGIN_MS = Date.parse('2026-01-01T00:00:00.000Z');
const RECENCY_HALF_MS = 365 * 24 * 60 * 60_000;

/**
 * A tie-break inside one relevance band (spec "Presentation order" rule 3):
 * a newer change first, and a bounded term so no tie-break can leave its
 * band — the bound is `LIVE_ACTIVITY_TIE_BREAK_LIMIT`, one below the smallest
 * gap between adjacent `LIVE_ACTIVITY_RELEVANCE` bands, so the term and the
 * table state that invariant together.
 */
function recencyTerm(changedAt: string | null): number {
  const at = timestampMs(changedAt);
  if (at === null) return 0;
  const elapsed = Math.max(0, at - RECENCY_ORIGIN_MS);
  const limit = LIVE_ACTIVITY_TIE_BREAK_LIMIT;
  return Math.min(limit, (limit * elapsed) / (elapsed + RECENCY_HALF_MS));
}

/**
 * The session card relevance score (spec "Presentation order"): the band of
 * the status kind, then a newer `statusSince` first.
 */
export function sessionLiveActivityRelevance(
  statusKind: SessionCardStatusKind,
  statusSince: string | null
): number {
  const band =
    statusKind === 'needsInput'
      ? LIVE_ACTIVITY_RELEVANCE.sessionNeedsInput
      : isFinishedSessionCardStatus(statusKind)
        ? LIVE_ACTIVITY_RELEVANCE.sessionIdle
        : LIVE_ACTIVITY_RELEVANCE.sessionActive;
  return band + recencyTerm(statusSince);
}

/**
 * The aggregate card relevance score: the needs-input band while unfollowed
 * work waits, then a newer `changedAt` (the newest agent state change) first.
 * The band comes from `agentNotificationKindForGlanceableSnapshot`, not a local
 * retest, so the card order and the notification kind cannot disagree.
 */
export function aggregateLiveActivityRelevance(
  needsInput: number,
  changedAt: string | null
): number {
  const band =
    agentNotificationKindForGlanceableSnapshot({ needsInput }) === 'needs-input'
      ? LIVE_ACTIVITY_RELEVANCE.aggregateNeedsInput
      : LIVE_ACTIVITY_RELEVANCE.aggregate;
  return band + recencyTerm(changedAt);
}
