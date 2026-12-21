/**
 * The four core deterministic detectors-as-code (Phase 1.1).
 *
 * Each detector is a pure function over fixture rows (the same shape the
 * replayable APL templates below return from Axiom) plus an explicit prior
 * context. No detector reads the clock, the network, or ambient state: the
 * caller supplies every window, so a historical replay and a live tick
 * produce identical findings. All findings are cardinality-bounded.
 */
import {
  computeSignalFingerprint,
  DETECTOR_SIGNAL_CLASS,
  flowForProcedure,
  flowForRefusalEvent,
  flowForRoute,
  type CriticalFlow,
  type DetectorId,
  type FlowId,
  type SignalClass,
  type SignalEvidence,
  type SignalSeverity,
  type Surface,
} from '@kilocode/app-shared/observability';

import {
  filterSignalRows,
  isEmailLike,
  isFailureStatus,
  isSuccessStatus,
  isUuidLike,
  normalizeRoute,
  servedKey,
  type SignalEventRow,
} from './noise-filters';

export const MIN_DISTINCT_ACTORS = 3;
export const MAX_FINDINGS_PER_DETECTOR = 50;
export const NEW_REFUSAL_WINDOW_MS = 60 * 60 * 1000;
export const REPETITION_WINDOW_MS = 10 * 60 * 1000;
export const REPETITION_MIN_FAILS = 30;
export const REPETITION_MAX_SUCCESS_RATIO = 0.05;
export const RELEASE_DELTA_WINDOW_MINUTES = 60;
export const RELEASE_DELTA_MIN_RATIO_MULTIPLE = 2;
export const RELEASE_DELTA_MIN_PERCENTAGE_POINTS = 0.05;
/** Wire cap from `SignalEpisodeWebhookPayloadSchema` (`mechanism` max 200). */
export const MAX_MECHANISM_CHARS = 200;
/** Wire cap from `SignalEvidenceSchema` (`route` / `sampleRoutes` max 512). */
export const MAX_EVIDENCE_ROUTE_CHARS = 512;
/** Wire caps from `SignalEvidenceSchema` (`deploymentId` max 128, `sampleRoutes` max 5). */
export const MAX_DEPLOYMENT_ID_CHARS = 128;
export const MAX_SAMPLE_ROUTES = 5;

export type SignalFinding = {
  detectorId: DetectorId;
  signalClass: SignalClass;
  fingerprint: string;
  surface: Surface;
  severity: SignalSeverity;
  mechanism: string;
  failure: string;
  flowId?: FlowId;
  evidence: SignalEvidence;
};

type DetectorContext = {
  surface?: Surface;
  windowMinutes: number;
};

/** Individual tRPC procedure named by a `/api/trpc/<procedure>` route, else undefined. */
export function trpcProcedureFromRoute(route: string): string | undefined {
  const marker = '/trpc/';
  const markerIndex = route.indexOf(marker);
  if (markerIndex === -1) return undefined;
  const procedure = route.slice(markerIndex + marker.length).split('/')[0];
  return procedure === undefined || procedure === '' ? undefined : procedure;
}

/**
 * Resolve a finding's flow in specificity order: the tRPC procedure a
 * `/api/trpc/<procedure>` route names, then the refusal event, then the
 * route prefix. Procedure/event resolution is what lets Tier-1 flows whose
 * traffic arrives as tRPC (sign-in, checkout, session create, native login)
 * page instead of filing as off-manifest tickets.
 */
function resolveFlow(args: { route?: string; event?: string }): CriticalFlow | undefined {
  const procedure = args.route === undefined ? undefined : trpcProcedureFromRoute(args.route);
  if (procedure !== undefined) {
    const byProcedure = flowForProcedure(procedure);
    if (byProcedure !== undefined) return byProcedure;
  }
  if (args.event !== undefined && args.event !== '') {
    const byEvent = flowForRefusalEvent(args.event);
    if (byEvent !== undefined) return byEvent;
  }
  return args.route === undefined ? undefined : flowForRoute(args.route);
}

/**
 * Bound a mechanism to the wire schema's 200-char cap. Oversized route/reason
 * components are truncated with a deterministic fingerprint suffix so two
 * distinct oversized mechanisms sharing a prefix keep distinct identities
 * instead of colliding — and a finding can never be rejected by
 * `buildWebhookPayload` after its episode state has already transitioned.
 */
export function boundMechanism(surface: Surface, mechanism: string, failure: string): string {
  if (mechanism.length <= MAX_MECHANISM_CHARS) return mechanism;
  const suffix = computeSignalFingerprint({ surface, mechanism, failure }).slice(-8);
  return `${mechanism.slice(0, MAX_MECHANISM_CHARS - suffix.length - 1)}:${suffix}`;
}

export function boundEvidence(evidence: SignalEvidence): SignalEvidence {
  return {
    ...evidence,
    ...(evidence.route === undefined
      ? {}
      : { route: evidence.route.slice(0, MAX_EVIDENCE_ROUTE_CHARS) }),
    ...(evidence.deploymentId === undefined
      ? {}
      : { deploymentId: evidence.deploymentId.slice(0, MAX_DEPLOYMENT_ID_CHARS) }),
    ...(evidence.sampleRoutes === undefined
      ? {}
      : {
          sampleRoutes: evidence.sampleRoutes
            .slice(0, MAX_SAMPLE_ROUTES)
            .map(route => route.slice(0, MAX_EVIDENCE_ROUTE_CHARS)),
        }),
  };
}

function finding(args: {
  detectorId: DetectorId;
  surface: Surface;
  mechanism: string;
  failure: string;
  route?: string;
  event?: string;
  evidence: SignalEvidence;
}): SignalFinding {
  const flow = resolveFlow(args);
  const mechanism = boundMechanism(args.surface, args.mechanism, args.failure);
  return {
    detectorId: args.detectorId,
    signalClass: DETECTOR_SIGNAL_CLASS[args.detectorId],
    fingerprint: computeSignalFingerprint({
      surface: args.surface,
      mechanism,
      failure: args.failure,
    }),
    surface: args.surface,
    severity: flow?.tier === 1 ? 'page' : 'ticket',
    mechanism,
    failure: args.failure,
    ...(flow === undefined ? {} : { flowId: flow.id }),
    evidence: boundEvidence(args.evidence),
  };
}

function distinctActors(rows: readonly SignalEventRow[]): number {
  const actors = new Set<string>();
  for (const row of rows) {
    if (row.actorId !== undefined && row.actorId !== null && row.actorId !== '')
      actors.add(row.actorId);
  }
  return actors.size;
}

/** True when some inclusive window of `windowMs` holds at least `minActors` distinct actors. */
function hasDistinctActorsInWindow(
  rows: readonly SignalEventRow[],
  windowMs: number,
  minActors: number
): boolean {
  const sorted = [...rows]
    .filter(row => row.actorId !== undefined && row.actorId !== null && row.actorId !== '')
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const counts = new Map<string, number>();
  let left = 0;
  for (const row of sorted) {
    const actor = row.actorId as string;
    counts.set(actor, (counts.get(actor) ?? 0) + 1);
    while (row.timestampMs - (sorted[left]?.timestampMs ?? row.timestampMs) > windowMs) {
      const leaving = sorted[left]?.actorId as string;
      const next = (counts.get(leaving) ?? 1) - 1;
      if (next <= 0) counts.delete(leaving);
      else counts.set(leaving, next);
      left += 1;
    }
    if (counts.size >= minActors) return true;
  }
  return false;
}

function groupBy(
  rows: readonly SignalEventRow[],
  keyOf: (row: SignalEventRow) => string
): Map<string, SignalEventRow[]> {
  const groups = new Map<string, SignalEventRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const existing = groups.get(key);
    if (existing) existing.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function bounded(findings: SignalFinding[]): SignalFinding[] {
  return findings
    .sort((a, b) => b.evidence.failCount - a.evidence.failCount)
    .slice(0, MAX_FINDINGS_PER_DETECTOR);
}

// ---------------------------------------------------------------------------
// 1. Zero-success bypass (class A)
// ---------------------------------------------------------------------------

export type ZeroSuccessContext = DetectorContext & {
  /** `servedKey`s that returned 2xx at least once in the prior 7 days. */
  workedPrior7d: ReadonlySet<string>;
  /** `servedKey`s first observed in the current deployment. */
  firstSeenInDeployment?: ReadonlySet<string>;
  currentDeploymentId?: string;
};

/**
 * Fires when a (method, route) has zero successes, at least
 * `MIN_DISTINCT_ACTORS` distinct failing actors, and the surface either
 * worked in the prior 7 days (a regression) or first appeared in the current
 * deployment (shipped broken). Long-dead or never-served surfaces stay silent.
 */
export function detectZeroSuccess(
  rows: readonly SignalEventRow[],
  context: ZeroSuccessContext
): SignalFinding[] {
  const kept = filterSignalRows(rows);
  const groups = groupBy(kept, row => servedKey(row.method, row.route));
  const findings: SignalFinding[] = [];

  for (const [key, group] of groups) {
    const ok = group.filter(row => isSuccessStatus(row.status));
    const failures = group.filter(row => isFailureStatus(row.status));
    if (ok.length !== 0 || failures.length === 0) continue;
    const actors = distinctActors(failures);
    if (actors < MIN_DISTINCT_ACTORS) continue;
    const worked = context.workedPrior7d.has(key);
    const firstSeen = context.firstSeenInDeployment?.has(key) === true;
    if (!worked && !firstSeen) continue;
    const route = failures[0]?.route ?? normalizeRoute(key);
    findings.push(
      finding({
        detectorId: 'zero_success',
        surface: context.surface ?? failures[0]?.surface ?? 'api',
        mechanism: `zero_success:${key}`,
        failure: worked
          ? 'previously_working_surface_now_fails_for_every_actor'
          : 'new_surface_shipped_broken',
        route,
        evidence: {
          distinctActors: actors,
          okCount: 0,
          failCount: failures.length,
          windowMinutes: context.windowMinutes,
          route,
          ...(context.currentDeploymentId === undefined
            ? {}
            : { deploymentId: context.currentDeploymentId }),
        },
      })
    );
  }
  return bounded(findings);
}

// ---------------------------------------------------------------------------
// 2. New refusal reason (class B)
// ---------------------------------------------------------------------------

export const MAX_REFUSAL_SLUG_CHARS = 64;
const REFUSAL_SLUG_PATTERN = /^[a-z0-9_.:-]+$/;

/**
 * Reduce a raw refusal component (event, reason, or code) to a bounded slug
 * safe for a wire payload: lowercase `[a-z0-9_.:-]`, at most 64 chars. A
 * value that is email-like, UUID-like, an opaque token, too long, or carries
 * any other character collapses to `other` — never a partial copy that could
 * leak an identifier into `mechanism`. Absent values stay empty.
 */
export function boundedRefusalSlug(value: string | undefined): string {
  if (value === undefined) return '';
  const slug = value.trim().toLowerCase();
  if (slug === '') return '';
  if (slug.length > MAX_REFUSAL_SLUG_CHARS) return 'other';
  if (isEmailLike(slug) || isUuidLike(slug)) return 'other';
  // An identifier hides inside one run between separators: a run carrying
  // 6+ digits (`acct_123456789012345`, `user:381641234567`) or a mixed
  // alphanumeric run of 8+ chars (`tok_ab12cd34ef`) collapses the slug.
  // Word-like codes (`token_revoked_v3`) split into short, digit-poor runs
  // and stay readable slugs.
  const hasIdentifierRun = slug.split(/[_.:-]+/).some(part => {
    const digitCount = part.replace(/[^0-9]/g, '').length;
    return digitCount >= 6 || (part.length >= 8 && digitCount > 0 && /[a-z]/.test(part));
  });
  if (hasIdentifierRun) return 'other';
  // The whole slug is checked too, so an identifier split across separators
  // (`acct_1234_5678_9012`, `user_ab12_cd34_ef56`) cannot slip through.
  // `rate_limited_429` (3 digits, one group) stays a readable slug.
  const totalDigits = slug.replace(/[^0-9]/g, '').length;
  const digitGroups = slug.match(/\d+/g)?.length ?? 0;
  if (totalDigits >= 4 || digitGroups >= 3) return 'other';
  return REFUSAL_SLUG_PATTERN.test(slug) ? slug : 'other';
}

/** Canonical refusal key: `(event, reason)` when an event is present, else `(route, status, code)`. */
export function refusalKey(row: SignalEventRow): string {
  if (row.event !== undefined && row.event !== '') {
    return `event:${boundedRefusalSlug(row.event)}|reason:${boundedRefusalSlug(row.reason)}`;
  }
  return `route:${normalizeRoute(row.route)}|status:${row.status}|code:${boundedRefusalSlug(row.code)}`;
}

export type NewRefusalContext = DetectorContext & {
  /** Refusal keys observed at least once in the prior 14 days. */
  priorRefusalKeys: ReadonlySet<string>;
};

/**
 * Fires when a refusal key absent from the prior 14 days reaches
 * `MIN_DISTINCT_ACTORS` distinct actors inside any rolling 1-hour window.
 */
export function detectNewRefusalReason(
  rows: readonly SignalEventRow[],
  context: NewRefusalContext
): SignalFinding[] {
  const kept = filterSignalRows(rows).filter(row => isFailureStatus(row.status));
  const groups = groupBy(kept, refusalKey);
  const findings: SignalFinding[] = [];

  for (const [key, group] of groups) {
    if (context.priorRefusalKeys.has(key)) continue;
    if (!hasDistinctActorsInWindow(group, NEW_REFUSAL_WINDOW_MS, MIN_DISTINCT_ACTORS)) continue;
    const route = group[0]?.route;
    const event = group[0]?.event;
    findings.push(
      finding({
        detectorId: 'new_refusal_reason',
        surface: context.surface ?? group[0]?.surface ?? 'api',
        mechanism: `new_refusal:${key}`,
        failure: 'refusal_reason_absent_prior_14d',
        ...(route === undefined ? {} : { route }),
        ...(event === undefined ? {} : { event }),
        evidence: {
          distinctActors: distinctActors(group),
          okCount: 0,
          failCount: group.length,
          windowMinutes: context.windowMinutes,
          ...(route === undefined ? {} : { route }),
        },
      })
    );
  }
  return bounded(findings);
}

// ---------------------------------------------------------------------------
// 3. Per-actor repetition loop (class C)
// ---------------------------------------------------------------------------

function actorLoopsInWindow(rows: readonly SignalEventRow[]): boolean {
  const sorted = [...rows].sort((a, b) => a.timestampMs - b.timestampMs);
  let left = 0;
  let fails = 0;
  let oks = 0;
  for (const row of sorted) {
    if (isFailureStatus(row.status)) fails += 1;
    else if (isSuccessStatus(row.status)) oks += 1;
    while (
      row.timestampMs - (sorted[left]?.timestampMs ?? row.timestampMs) >
      REPETITION_WINDOW_MS
    ) {
      const leaving = sorted[left];
      if (leaving !== undefined && isFailureStatus(leaving.status)) fails -= 1;
      else if (leaving !== undefined && isSuccessStatus(leaving.status)) oks -= 1;
      left += 1;
    }
    const total = fails + oks;
    if (fails >= REPETITION_MIN_FAILS && total > 0 && oks / total < REPETITION_MAX_SUCCESS_RATIO) {
      return true;
    }
  }
  return false;
}

/**
 * Fires when at least `MIN_DISTINCT_ACTORS` actors each loop against the same
 * (method, route): >= 30 failures inside 10 minutes with < 5% successes.
 * The 3-actor floor is what keeps a single user's misconfigured client (the
 * bad-BYOK control case) from paging.
 */
export function detectRepetitionLoop(
  rows: readonly SignalEventRow[],
  context: DetectorContext
): SignalFinding[] {
  const kept = filterSignalRows(rows).filter(
    row => row.actorId !== undefined && row.actorId !== null && row.actorId !== ''
  );
  const byRoute = groupBy(kept, row => servedKey(row.method, row.route));
  const findings: SignalFinding[] = [];

  for (const [key, routeRows] of byRoute) {
    const byActor = groupBy(routeRows, row => row.actorId as string);
    const loopingActors = [...byActor.values()].filter(actorLoopsInWindow);
    if (loopingActors.length < MIN_DISTINCT_ACTORS) continue;
    const loopRows = loopingActors.flat();
    const route = routeRows[0]?.route;
    findings.push(
      finding({
        detectorId: 'repetition_loop',
        surface: context.surface ?? routeRows[0]?.surface ?? 'api',
        mechanism: `repetition_loop:${key}`,
        failure: 'actors_retrying_without_success',
        ...(route === undefined ? {} : { route }),
        evidence: {
          distinctActors: loopingActors.length,
          okCount: loopRows.filter(row => isSuccessStatus(row.status)).length,
          failCount: loopRows.filter(row => isFailureStatus(row.status)).length,
          windowMinutes: context.windowMinutes,
          ...(route === undefined ? {} : { route }),
        },
      })
    );
  }
  return bounded(findings);
}

// ---------------------------------------------------------------------------
// 4. Release-delta surge (class D)
// ---------------------------------------------------------------------------

export type ReleaseDeltaAggregate = {
  okCount: number;
  failCount: number;
  distinctActors: number;
};

export type ReleaseDeltaInput = {
  surface: Surface;
  route: string;
  method: string;
  minutesSinceDeploy: number;
  currentDeploymentId?: string;
  prior: ReleaseDeltaAggregate;
  current: ReleaseDeltaAggregate;
  windowMinutes: number;
};

/**
 * Fires within 60 minutes of a deploy when the current failure ratio is both
 * >= 2x the prior deployment's ratio and >= +5 percentage points worse, with
 * at least `MIN_DISTINCT_ACTORS` distinct actors affected.
 */
export function evaluateReleaseDelta(input: ReleaseDeltaInput): SignalFinding | null {
  if (input.minutesSinceDeploy < 0 || input.minutesSinceDeploy > RELEASE_DELTA_WINDOW_MINUTES)
    return null;
  const route = normalizeRoute(input.route);
  // Off-manifest 404/405-style surfaces are noise-filtered at the row layer;
  // the aggregate entry point still refuses success-free prior deploys with no
  // traffic, where a ratio comparison is meaningless.
  const priorTotal = input.prior.okCount + input.prior.failCount;
  const currentTotal = input.current.okCount + input.current.failCount;
  if (priorTotal <= 0 || currentTotal <= 0) return null;
  if (input.current.distinctActors < MIN_DISTINCT_ACTORS) return null;
  if (input.current.failCount === 0) return null;

  const priorRatio = input.prior.failCount / priorTotal;
  const currentRatio = input.current.failCount / currentTotal;
  if (currentRatio < priorRatio * RELEASE_DELTA_MIN_RATIO_MULTIPLE) return null;
  if (currentRatio - priorRatio < RELEASE_DELTA_MIN_PERCENTAGE_POINTS) return null;

  return finding({
    detectorId: 'release_delta',
    surface: input.surface,
    mechanism: `release_delta:${servedKey(input.method, route)}`,
    failure: 'failure_ratio_surged_after_deploy',
    route,
    evidence: {
      distinctActors: input.current.distinctActors,
      okCount: input.current.okCount,
      failCount: input.current.failCount,
      windowMinutes: input.windowMinutes,
      route,
      ...(input.currentDeploymentId === undefined
        ? {}
        : { deploymentId: input.currentDeploymentId }),
    },
  });
}

function aggregateRows(rows: readonly SignalEventRow[]): ReleaseDeltaAggregate {
  return {
    okCount: rows.filter(row => isSuccessStatus(row.status)).length,
    failCount: rows.filter(row => isFailureStatus(row.status)).length,
    distinctActors: distinctActors(rows),
  };
}

/** Row-level wrapper over `evaluateReleaseDelta`, grouped per (method, route). */
export function detectReleaseDelta(
  currentRows: readonly SignalEventRow[],
  priorRows: readonly SignalEventRow[],
  context: DetectorContext & { minutesSinceDeploy: number; currentDeploymentId?: string }
): SignalFinding[] {
  const currentGroups = groupBy(filterSignalRows(currentRows), row =>
    servedKey(row.method, row.route)
  );
  const priorGroups = groupBy(filterSignalRows(priorRows), row => servedKey(row.method, row.route));
  const findings: SignalFinding[] = [];

  for (const [key, group] of currentGroups) {
    const first = group[0];
    if (first === undefined) continue;
    const result = evaluateReleaseDelta({
      surface: context.surface ?? first.surface ?? 'api',
      route: first.route,
      method: first.method,
      minutesSinceDeploy: context.minutesSinceDeploy,
      ...(context.currentDeploymentId === undefined
        ? {}
        : { currentDeploymentId: context.currentDeploymentId }),
      prior: aggregateRows(priorGroups.get(key) ?? []),
      current: aggregateRows(group),
      windowMinutes: context.windowMinutes,
    });
    if (result !== null) findings.push(result);
  }
  return bounded(findings);
}

// ---------------------------------------------------------------------------
// Replayable APL templates
// ---------------------------------------------------------------------------

/**
 * Axiom APL templates returning rows in `SignalEventRow` shape. `{dataset}`
 * and `{start}`/`{end}` are substituted by the (future) polling adapter;
 * the templates are the replay contract, so a backtest replays exactly the
 * query the live tick ran. No environment-specific dataset name is baked in.
 * Checked against the `vercel` Axiom dataset fields: no bot/bouncer-flag
 * source field exists there, so both project literal `false` until one does;
 * `synthetic`/`surface` project their source fields and arrive `null`
 * (normalized to `undefined` by the row schema) on datasets without them.
 */
export const DETECTOR_APL_TEMPLATES: Record<
  Exclude<DetectorId, 'invariant' | 'slo_burn'>,
  { windowMinutes: number; apl: string }
> = {
  zero_success: {
    windowMinutes: 15,
    apl: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end}))',
      '| project route=route, method=method, status=status, actorId=actorId,',
      "    timestampMs=tolong(datetime_diff('millisecond', _time, datetime(1970-01-01))), deploymentId=deploymentId,",
      '    wafAction=wafAction, botFlagged=false, bouncerFlagged=false, synthetic=synthetic, surface=surface',
    ].join('\n'),
  },
  new_refusal_reason: {
    windowMinutes: 60,
    apl: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end})) and status >= 400',
      '| project route=route, method=method, status=status, actorId=actorId,',
      "    timestampMs=tolong(datetime_diff('millisecond', _time, datetime(1970-01-01))), event=event, reason=reason, code=code,",
      '    wafAction=wafAction, botFlagged=false, bouncerFlagged=false, synthetic=synthetic, surface=surface',
    ].join('\n'),
  },
  repetition_loop: {
    windowMinutes: 10,
    apl: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end})) and isnotempty(actorId)',
      '| project route=route, method=method, status=status, actorId=actorId,',
      "    timestampMs=tolong(datetime_diff('millisecond', _time, datetime(1970-01-01))),",
      '    wafAction=wafAction, botFlagged=false, bouncerFlagged=false, synthetic=synthetic, surface=surface',
      '| sort by actorId asc, timestampMs asc',
    ].join('\n'),
  },
  release_delta: {
    windowMinutes: 60,
    apl: [
      "['{dataset}']",
      '| where _time between (datetime({start}) .. datetime({end}))',
      '| project route=route, method=method, status=status, actorId=actorId,',
      "    timestampMs=tolong(datetime_diff('millisecond', _time, datetime(1970-01-01))), deploymentId=deploymentId,",
      '    wafAction=wafAction, botFlagged=false, bouncerFlagged=false, synthetic=synthetic, surface=surface',
    ].join('\n'),
  },
};
