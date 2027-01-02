/**
 * The four core deterministic detectors-as-code (Phase 1.1).
 *
 * Each detector is a pure evaluator over per-route aggregates plus an
 * explicit prior context. The live tick reads those aggregates from Axiom
 * (`telemetry.ts`); the `detect*` row entry points build the same aggregates
 * from individual request rows, for fixtures and replays. No detector reads
 * the clock, the network, or ambient state: the caller supplies every window,
 * so a historical replay and a live tick produce identical findings. All
 * findings are cardinality-bounded.
 */
import { z } from 'zod';

import {
  DetectorIdSchema,
  FlowIdSchema,
  SignalClassSchema,
  SignalEvidenceSchema,
  SignalFingerprintSchema,
  SignalSeveritySchema,
  SurfaceSchema,
  computeSignalFingerprint,
  DETECTOR_SIGNAL_CLASS,
  MAX_DEPLOYMENT_ID_CHARS,
  MAX_EVIDENCE_ROUTE_CHARS,
  MAX_MECHANISM_CHARS,
  MAX_SAMPLE_ROUTES,
  flowForProcedure,
  flowForRefusalEvent,
  flowForRoute,
  type CriticalFlow,
  type DetectorId,
  type SignalEvidence,
  type SignalSeverity,
  type Surface,
} from '@kilocode/app-shared/observability';

import {
  filterSignalRows,
  isEmailLike,
  isFailureStatus,
  isNotFoundOrMethodNotAllowed,
  isSuccessStatus,
  isTrpcRoute,
  isUuidLike,
  isWellKnownVercelRoute,
  normalizeRoute,
  servedKey,
  type SignalEventRow,
} from './noise-filters';
import { PRIMARY_REFUSAL_SOURCE_ID, REFUSAL_SOURCE_IDS, type RefusalSourceId } from './state-types';

export const MIN_DISTINCT_ACTORS = 3;
export const ZERO_SUCCESS_MIN_ACTORS = 5;
export const ZERO_SUCCESS_MIN_FAILS = 10;
export const RELEASE_DELTA_MIN_ACTORS = 10;
export const RELEASE_DELTA_MIN_FAILS = 20;
/** Structured `(event, reason)` refusals are specific enough to fire on two events. */
export const MIN_STRUCTURED_REFUSAL_EVENTS = 2;
export const MAX_FINDINGS_PER_DETECTOR = 50;
export const NEW_REFUSAL_WINDOW_MS = 60 * 60 * 1000;
export const REPETITION_WINDOW_MS = 10 * 60 * 1000;
export const REPETITION_MIN_FAILS = 30;
export const REPETITION_MAX_SUCCESS_RATIO = 0.05;
export const RELEASE_DELTA_WINDOW_MINUTES = 60;
export const RELEASE_DELTA_MIN_RATIO_MULTIPLE = 2;
export const RELEASE_DELTA_MIN_PERCENTAGE_POINTS = 0.05;
export {
  MAX_DEPLOYMENT_ID_CHARS,
  MAX_EVIDENCE_ROUTE_CHARS,
  MAX_MECHANISM_CHARS,
  MAX_SAMPLE_ROUTES,
};

/** The persisted shape of a finding: what a later close payload is built from. */
export const SignalFindingSchema = z
  .object({
    detectorId: DetectorIdSchema,
    signalClass: SignalClassSchema,
    fingerprint: SignalFingerprintSchema,
    surface: SurfaceSchema,
    severity: SignalSeveritySchema,
    mechanism: z.string().min(1).max(200),
    failure: z.string().min(1).max(200),
    flowId: FlowIdSchema.optional(),
    /** Internal provenance for per-source baseline/availability gating; never on the wire. */
    source: z.enum(REFUSAL_SOURCE_IDS).optional(),
    evidence: SignalEvidenceSchema,
  })
  .strict();
export type SignalFinding = z.infer<typeof SignalFindingSchema>;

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
    const event = boundedRefusalSlug(args.event);
    if (event !== '') {
      const byEvent = flowForRefusalEvent(event);
      if (byEvent !== undefined) return byEvent;
    }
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
  source?: RefusalSourceId;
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
    ...(args.source === undefined ? {} : { source: args.source }),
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

/** The most distinct actors any inclusive window of `windowMs` holds. */
function peakDistinctActorsInWindow(rows: readonly SignalEventRow[], windowMs: number): number {
  const sorted = [...rows]
    .filter(row => row.actorId !== undefined && row.actorId !== null && row.actorId !== '')
    .sort((a, b) => a.timestampMs - b.timestampMs);
  const counts = new Map<string, number>();
  let left = 0;
  let peak = 0;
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
    peak = Math.max(peak, counts.size);
  }
  return peak;
}

/**
 * Merge aggregates whose routes normalize to the same key. Counts add; an
 * actor count takes the largest member, because the same actor can sit in
 * several merged groups and a sum would overcount it. The live queries group
 * by Vercel route template, so merges are rare (tRPC procedure names that redact).
 * Vercel's own `/.well-known/vercel` probes are dropped, as the row filter does.
 */
function mergeByKey<T extends { route: string }>(
  aggregates: readonly T[],
  keyOf: (aggregate: T) => string,
  merge: (into: T, next: T) => T
): Map<string, T> {
  const merged = new Map<string, T>();
  for (const aggregate of aggregates) {
    const route = normalizeRoute(aggregate.route);
    if (isWellKnownVercelRoute(route)) continue;
    const normalized = { ...aggregate, route };
    const key = keyOf(normalized);
    const existing = merged.get(key);
    merged.set(key, existing === undefined ? normalized : merge(existing, normalized));
  }
  return merged;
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

const SEVERITY_RANK: Record<SignalSeverity, number> = {
  page: 0,
  ticket: 1,
  info: 2,
};

function bounded(findings: SignalFinding[]): SignalFinding[] {
  return findings
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        b.evidence.failCount - a.evidence.failCount
    )
    .slice(0, MAX_FINDINGS_PER_DETECTOR);
}

// ---------------------------------------------------------------------------
// 1. Zero-success bypass (class A)
// ---------------------------------------------------------------------------

/** Request outcomes of one (method, route) inside the detector window. */
export type RouteFailureAggregate = {
  surface?: Surface;
  method: string;
  route: string;
  okCount: number;
  failCount: number;
  /** Distinct actors among the failing requests. */
  failingActors: number;
};

/** The `servedKey` a route aggregate is judged under: method plus normalized route. */
export function routeAggregateKey(aggregate: { method: string; route: string }): string {
  return servedKey(aggregate.method, normalizeRoute(aggregate.route));
}

export type ZeroSuccessContext = DetectorContext & {
  /** `servedKey`s that returned 2xx at least once in the prior 7 days. */
  workedPrior7d: ReadonlySet<string>;
  /** `servedKey`s first observed in the current deployment. */
  firstSeenInDeployment?: ReadonlySet<string>;
  currentDeploymentId?: string;
};

/**
 * Fires when a (method, route) has zero successes, at least
 * `ZERO_SUCCESS_MIN_ACTORS` distinct failing actors and
 * `ZERO_SUCCESS_MIN_FAILS` failures, and the surface either worked in the
 * prior 7 days (a regression) or first appeared in the current deployment
 * (shipped broken). Long-dead or never-served surfaces stay silent.
 */
export function evaluateZeroSuccess(
  aggregates: readonly RouteFailureAggregate[],
  context: ZeroSuccessContext
): SignalFinding[] {
  const merged = mergeByKey(aggregates, routeAggregateKey, (into, next) => ({
    ...into,
    okCount: into.okCount + next.okCount,
    failCount: into.failCount + next.failCount,
    failingActors: Math.max(into.failingActors, next.failingActors),
  }));
  const findings: SignalFinding[] = [];

  for (const [key, aggregate] of merged) {
    if (aggregate.okCount !== 0 || aggregate.failCount === 0) continue;
    if (
      aggregate.failingActors < ZERO_SUCCESS_MIN_ACTORS ||
      aggregate.failCount < ZERO_SUCCESS_MIN_FAILS
    ) {
      continue;
    }
    const worked = context.workedPrior7d.has(key);
    const firstSeen =
      !isTrpcRoute(aggregate.route) && context.firstSeenInDeployment?.has(key) === true;
    if (!worked && !firstSeen) continue;
    findings.push(
      finding({
        detectorId: 'zero_success',
        surface: context.surface ?? aggregate.surface ?? 'api',
        mechanism: `zero_success:${key}`,
        failure: worked
          ? 'previously_working_surface_now_fails_for_every_actor'
          : 'new_surface_shipped_broken',
        route: aggregate.route,
        evidence: {
          distinctActors: aggregate.failingActors,
          okCount: 0,
          failCount: aggregate.failCount,
          windowMinutes: context.windowMinutes,
          route: aggregate.route,
          ...(context.currentDeploymentId === undefined
            ? {}
            : { deploymentId: context.currentDeploymentId }),
        },
      })
    );
  }
  return bounded(findings);
}

/** Row entry point for `evaluateZeroSuccess`: noise-filters rows and aggregates them per (method, route). */
export function detectZeroSuccess(
  rows: readonly SignalEventRow[],
  context: ZeroSuccessContext
): SignalFinding[] {
  const groups = groupBy(filterSignalRows(rows), row => servedKey(row.method, row.route));
  const aggregates: RouteFailureAggregate[] = [];
  for (const group of groups.values()) {
    const failures = group.filter(row => isFailureStatus(row.status));
    const first = failures[0] ?? group[0];
    if (first === undefined) continue;
    aggregates.push({
      ...(first.surface === undefined ? {} : { surface: first.surface }),
      method: first.method,
      route: first.route,
      okCount: group.filter(row => isSuccessStatus(row.status)).length,
      failCount: failures.length,
      failingActors: distinctActors(failures),
    });
  }
  return evaluateZeroSuccess(aggregates, context);
}

// ---------------------------------------------------------------------------
// 2. New refusal reason (class B)
// ---------------------------------------------------------------------------

export const MAX_REFUSAL_SLUG_CHARS = 64;
const REFUSAL_SLUG_PATTERN = /^[a-z0-9_.:-]+$/;

/**
 * Lowercase a raw Axiom refusal reason and join words with `_` before slug
 * validation, so multi-word reasons (`fresh sign-in required`) keep a
 * readable, stable key instead of collapsing to `other`.
 */
export function normalizeReasonSlug(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '_');
}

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

type RefusalKeyInput = Pick<SignalEventRow, 'route' | 'status' | 'event' | 'reason' | 'code'>;

/** Canonical refusal key: `(event, reason)` when an event is present, else `(route, status, code)`. */
export function refusalKey(input: RefusalKeyInput): string {
  if (input.event !== undefined && input.event !== '') {
    return `event:${boundedRefusalSlug(input.event)}|reason:${boundedRefusalSlug(
      input.reason === undefined ? undefined : normalizeReasonSlug(input.reason)
    )}`;
  }
  return `route:${normalizeRoute(input.route)}|status:${input.status}|code:${boundedRefusalSlug(input.code)}`;
}

/** Failing requests of one refusal identity inside the detector window. */
export type RefusalAggregate = RefusalKeyInput & {
  surface?: Surface;
  /** Telemetry source of this aggregate, used for per-source baseline/availability gating. */
  source?: RefusalSourceId;
  failCount: number;
  distinctActors: number;
  /** The most distinct actors inside any one `NEW_REFUSAL_WINDOW_MS` window. */
  peakWindowActors: number;
};

export const NEW_REFUSAL_FAILURE = 'refusal_reason_absent_prior_14d';

/**
 * A refusal's identity: its key scoped to the surface it was refused on (and, for non-default
 * sources, the source itself), as the new-refusal fingerprint is. Prior history, merging and
 * active-episode matching all use it, so one surface's or source's sightings never age another's
 * refusal into the prior set.
 */
export function refusalIdentity(surface: Surface, key: string, source?: RefusalSourceId): string {
  const sourceScope =
    source !== undefined && source !== PRIMARY_REFUSAL_SOURCE_ID ? `${source}\u001f` : '';
  return `${surface}\u001f${sourceScope}${key}`;
}

/** Source-scoped mechanism for extra sources; the primary keeps the legacy `new_refusal:<key>` form. */
function newRefusalMechanism(source: RefusalSourceId | undefined, key: string): string {
  return source !== undefined && source !== PRIMARY_REFUSAL_SOURCE_ID
    ? `new_refusal:${source}:${key}`
    : `new_refusal:${key}`;
}

/**
 * Fingerprint of the new-refusal finding for `refusalKey` on `surface`: the identity an episode,
 * an active-refusal lookup and a withheld history sighting all share. It depends on nothing a
 * merge can reorder (no sample route, no evidence).
 */
export function newRefusalFingerprint(
  surface: Surface,
  key: string,
  source?: RefusalSourceId
): string {
  const mechanism = boundMechanism(surface, newRefusalMechanism(source, key), NEW_REFUSAL_FAILURE);
  return computeSignalFingerprint({ surface, mechanism, failure: NEW_REFUSAL_FAILURE });
}

export type NewRefusalContext = DetectorContext & {
  /** `refusalIdentity`s observed at least once in the prior 14 days. */
  priorRefusalKeys: ReadonlySet<string>;
  /**
   * Fingerprints of new-refusal episodes still active. Such a refusal stays new however long it
   * has been seen, so its episode closes only once the refusal itself stops, never because its
   * own sightings aged into the prior history.
   */
  activeFingerprints?: ReadonlySet<string>;
};

/**
 * Fires when a refusal key absent from the prior 14 days reaches
 * `MIN_DISTINCT_ACTORS` distinct actors inside any rolling 1-hour window.
 */
export function evaluateNewRefusalReason(
  aggregates: readonly RefusalAggregate[],
  context: NewRefusalContext
): SignalFinding[] {
  const surfaceOf = (aggregate: RefusalAggregate): Surface =>
    context.surface ?? aggregate.surface ?? 'api';
  // One refusal per (surface, key): the fingerprint hashes the surface, so merging surfaces would
  // let row order decide which identity a still-active episode is matched against.
  const merged = mergeByKey(
    aggregates.filter(
      aggregate =>
        isFailureStatus(aggregate.status) && !isNotFoundOrMethodNotAllowed(aggregate.status)
    ),
    aggregate => refusalIdentity(surfaceOf(aggregate), refusalKey(aggregate), aggregate.source),
    (into, next) => ({
      ...into,
      failCount: into.failCount + next.failCount,
      distinctActors: Math.max(into.distinctActors, next.distinctActors),
      peakWindowActors: Math.max(into.peakWindowActors, next.peakWindowActors),
    })
  );
  const findings: SignalFinding[] = [];

  for (const aggregate of merged.values()) {
    const structured = aggregate.event !== undefined && aggregate.event !== '';
    if (structured) {
      if (aggregate.failCount < MIN_STRUCTURED_REFUSAL_EVENTS) continue;
    } else if (aggregate.peakWindowActors < MIN_DISTINCT_ACTORS) {
      continue;
    }
    const key = refusalKey(aggregate);
    const surface = surfaceOf(aggregate);
    const candidate = finding({
      detectorId: 'new_refusal_reason',
      surface,
      mechanism: newRefusalMechanism(aggregate.source, key),
      failure: NEW_REFUSAL_FAILURE,
      route: aggregate.route,
      ...(aggregate.event === undefined ? {} : { event: aggregate.event }),
      ...(aggregate.source === undefined ? {} : { source: aggregate.source }),
      evidence: {
        distinctActors: aggregate.distinctActors,
        okCount: 0,
        failCount: aggregate.failCount,
        windowMinutes: context.windowMinutes,
        route: aggregate.route,
      },
    });
    if (
      context.priorRefusalKeys.has(refusalIdentity(surface, key, aggregate.source)) &&
      context.activeFingerprints?.has(candidate.fingerprint) !== true
    ) {
      continue;
    }
    findings.push(candidate);
  }
  return bounded(findings);
}

/** Row entry point for `evaluateNewRefusalReason`: aggregates failing rows per refusal key. */
export function detectNewRefusalReason(
  rows: readonly SignalEventRow[],
  context: NewRefusalContext
): SignalFinding[] {
  const kept = filterSignalRows(rows).filter(row => isFailureStatus(row.status));
  const aggregates: RefusalAggregate[] = [];
  for (const group of groupBy(
    kept,
    row => `${row.surface ?? ''}\u001f${refusalKey(row)}`
  ).values()) {
    const first = group[0];
    if (first === undefined) continue;
    aggregates.push({
      ...(first.surface === undefined ? {} : { surface: first.surface }),
      route: first.route,
      status: first.status,
      ...(first.event === undefined ? {} : { event: first.event }),
      ...(first.reason === undefined ? {} : { reason: first.reason }),
      ...(first.code === undefined ? {} : { code: first.code }),
      failCount: group.length,
      distinctActors: distinctActors(group),
      peakWindowActors: peakDistinctActorsInWindow(group, NEW_REFUSAL_WINDOW_MS),
    });
  }
  return evaluateNewRefusalReason(aggregates, context);
}

// ---------------------------------------------------------------------------
// 3. Per-actor repetition loop (class C)
// ---------------------------------------------------------------------------

/** One actor's outcomes against a (method, route) inside the detector window. */
export type ActorLoopAggregate = {
  surface?: Surface;
  method: string;
  route: string;
  actorId: string;
  okCount: number;
  failCount: number;
  /** The actor met `isRepetitionLoop` inside one `REPETITION_WINDOW_MS` window. */
  looping: boolean;
};

/** >= `REPETITION_MIN_FAILS` failures with a success share under `REPETITION_MAX_SUCCESS_RATIO`. */
export function isRepetitionLoop(okCount: number, failCount: number): boolean {
  const total = okCount + failCount;
  return (
    failCount >= REPETITION_MIN_FAILS && total > 0 && okCount / total < REPETITION_MAX_SUCCESS_RATIO
  );
}

function actorLoopsInWindow(rows: readonly SignalEventRow[]): boolean {
  const sorted = [...rows].sort((a, b) => a.timestampMs - b.timestampMs);
  let left = 0;
  let fails = 0;
  let oks = 0;
  for (let i = 0; i < sorted.length;) {
    const first = sorted[i];
    if (first === undefined) break;
    const timestampMs = first.timestampMs;
    let next = i;
    while (next < sorted.length && sorted[next]?.timestampMs === timestampMs) {
      const row = sorted[next];
      if (row !== undefined && isFailureStatus(row.status)) fails += 1;
      else if (row !== undefined && isSuccessStatus(row.status)) oks += 1;
      next += 1;
    }
    while (timestampMs - (sorted[left]?.timestampMs ?? timestampMs) > REPETITION_WINDOW_MS) {
      const leaving = sorted[left];
      if (leaving !== undefined && isFailureStatus(leaving.status)) fails -= 1;
      else if (leaving !== undefined && isSuccessStatus(leaving.status)) oks -= 1;
      left += 1;
    }
    if (isRepetitionLoop(oks, fails)) return true;
    i = next;
  }
  return false;
}

/**
 * Fires when at least `MIN_DISTINCT_ACTORS` actors each loop against the same
 * (method, route): >= 30 failures inside 10 minutes with < 5% successes.
 * The 3-actor floor is what keeps a single user's misconfigured client (the
 * bad-BYOK control case) from paging.
 */
export function evaluateRepetitionLoop(
  aggregates: readonly ActorLoopAggregate[],
  context: DetectorContext
): SignalFinding[] {
  const routes = new Map<
    string,
    { first: ActorLoopAggregate; actors: Set<string>; okCount: number; failCount: number }
  >();
  for (const aggregate of aggregates) {
    if (!aggregate.looping || aggregate.actorId === '') continue;
    const route = normalizeRoute(aggregate.route);
    if (isWellKnownVercelRoute(route)) continue;
    const key = servedKey(aggregate.method, route);
    const entry = routes.get(key) ?? {
      first: { ...aggregate, route },
      actors: new Set<string>(),
      okCount: 0,
      failCount: 0,
    };
    entry.actors.add(aggregate.actorId);
    entry.okCount += aggregate.okCount;
    entry.failCount += aggregate.failCount;
    routes.set(key, entry);
  }
  const findings: SignalFinding[] = [];

  for (const [key, { first, actors, okCount, failCount }] of routes) {
    if (actors.size < MIN_DISTINCT_ACTORS) continue;
    findings.push(
      finding({
        detectorId: 'repetition_loop',
        surface: context.surface ?? first.surface ?? 'api',
        mechanism: `repetition_loop:${key}`,
        failure: 'actors_retrying_without_success',
        route: first.route,
        evidence: {
          distinctActors: actors.size,
          okCount,
          failCount,
          windowMinutes: context.windowMinutes,
          route: first.route,
        },
      })
    );
  }
  return bounded(findings);
}

/** Row entry point for `evaluateRepetitionLoop`: judges each actor with a sliding window. */
export function detectRepetitionLoop(
  rows: readonly SignalEventRow[],
  context: DetectorContext
): SignalFinding[] {
  const kept = filterSignalRows(rows).filter(
    row => row.actorId !== undefined && row.actorId !== null && row.actorId !== ''
  );
  const aggregates: ActorLoopAggregate[] = [];
  for (const routeRows of groupBy(kept, row => servedKey(row.method, row.route)).values()) {
    for (const [actorId, actorRows] of groupBy(routeRows, row => row.actorId as string)) {
      const first = actorRows[0];
      if (first === undefined) continue;
      aggregates.push({
        ...(first.surface === undefined ? {} : { surface: first.surface }),
        method: first.method,
        route: first.route,
        actorId,
        okCount: actorRows.filter(row => isSuccessStatus(row.status)).length,
        failCount: actorRows.filter(row => isFailureStatus(row.status)).length,
        looping: actorLoopsInWindow(actorRows),
      });
    }
  }
  return evaluateRepetitionLoop(aggregates, context);
}

// ---------------------------------------------------------------------------
// 4. Release-delta surge (class D)
// ---------------------------------------------------------------------------

export type ReleaseDeltaAggregate = {
  okCount: number;
  failCount: number;
  distinctActors: number;
  /** Distinct actors among the failing requests, when known. */
  failingActors?: number;
};

/** A deployment's outcomes for one (method, route). */
export type ReleaseDeltaRouteAggregate = ReleaseDeltaAggregate & {
  surface?: Surface;
  method: string;
  route: string;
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
  const failingActors = input.current.failingActors ?? input.current.distinctActors;
  if (failingActors < RELEASE_DELTA_MIN_ACTORS) return null;
  if (input.current.failCount < RELEASE_DELTA_MIN_FAILS) return null;

  // Compare ratios and percentage-point deltas with exact cross-multiplied
  // integer arithmetic so exact +5pp boundaries are not lost to floating point.
  if (
    input.current.failCount * priorTotal <
    input.prior.failCount * currentTotal * RELEASE_DELTA_MIN_RATIO_MULTIPLE
  ) {
    return null;
  }
  const percentagePointsScaled = Math.round(1 / RELEASE_DELTA_MIN_PERCENTAGE_POINTS);
  const deltaNumerator =
    input.current.failCount * priorTotal - input.prior.failCount * currentTotal;
  if (deltaNumerator * percentagePointsScaled < currentTotal * priorTotal) return null;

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

export type ReleaseDeltaContext = DetectorContext & {
  minutesSinceDeploy: number;
  currentDeploymentId?: string;
};

function mergeReleaseRoutes(
  aggregates: readonly ReleaseDeltaRouteAggregate[]
): Map<string, ReleaseDeltaRouteAggregate> {
  return mergeByKey(aggregates, routeAggregateKey, (into, next) => ({
    ...into,
    okCount: into.okCount + next.okCount,
    failCount: into.failCount + next.failCount,
    distinctActors: Math.max(into.distinctActors, next.distinctActors),
    ...(into.failingActors === undefined && next.failingActors === undefined
      ? {}
      : {
          failingActors: Math.max(into.failingActors ?? 0, next.failingActors ?? 0),
        }),
  }));
}

/** `evaluateReleaseDelta` for every (method, route) the current deployment served. */
export function evaluateReleaseDeltaRoutes(
  current: readonly ReleaseDeltaRouteAggregate[],
  prior: readonly ReleaseDeltaRouteAggregate[],
  context: ReleaseDeltaContext
): SignalFinding[] {
  const priorByKey = mergeReleaseRoutes(prior);
  const findings: SignalFinding[] = [];
  for (const [key, aggregate] of mergeReleaseRoutes(current)) {
    const result = evaluateReleaseDelta({
      surface: context.surface ?? aggregate.surface ?? 'api',
      route: aggregate.route,
      method: aggregate.method,
      minutesSinceDeploy: context.minutesSinceDeploy,
      ...(context.currentDeploymentId === undefined
        ? {}
        : { currentDeploymentId: context.currentDeploymentId }),
      prior: priorByKey.get(key) ?? { okCount: 0, failCount: 0, distinctActors: 0 },
      current: aggregate,
      windowMinutes: context.windowMinutes,
    });
    if (result !== null) findings.push(result);
  }
  return bounded(findings);
}
