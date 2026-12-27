/**
 * The detector polling adapter: server-owned APL over the `vercel` Axiom
 * dataset, aggregated per route inside Axiom so a run moves a few hundred
 * rows instead of every request.
 *
 * o11y holds no request-level route telemetry of its own (its Analytics
 * Engine datasets carry gateway model metrics and session metrics, keyed by
 * model, not by route), so Vercel's request log lines are the source. Every
 * query shares one prelude that applies the request-level noise filters the
 * row detectors apply (404/405 and WAF denials), keys a request by Vercel's
 * route template (so dynamic segments never fan out), expands tRPC batches
 * into one route per procedure, and uses the client IP as the actor: it is
 * read only to count distinct actors and never leaves this process.
 */
import { z } from 'zod';

import { SurfaceSchema, type Surface } from '@kilocode/app-shared/observability';
import { STS_DENIED_PROBE_APL_EXCLUSION } from '@kilocode/sts-contracts';

import type { AxiomClient, AxiomQueryResult } from './axiom';
import {
  isRepetitionLoop,
  normalizeReasonSlug,
  REPETITION_MIN_FAILS,
  type ActorLoopAggregate,
  type RefusalAggregate,
  type ReleaseDeltaRouteAggregate,
  type RouteFailureAggregate,
} from './detectors';
import {
  FAILURE_STATUS_MIN,
  MIXED_TRPC_BATCH_STATUS,
  NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES,
  SUCCESS_STATUS_MAX_EXCLUSIVE,
  SUCCESS_STATUS_MIN,
  WAF_DENY_ACTION_VALUES,
} from './noise-filters';
import { PRIMARY_REFUSAL_SOURCE_ID, type ExtraRefusalSourceId } from './state-types';

export const SIGNAL_DATASET = 'vercel';
export const SIGNAL_PROJECTS = ['kilocode-app', 'kilocode-ai-gateway'] as const;
export const SignalProjectSchema = z.enum(SIGNAL_PROJECTS);
export type SignalProject = z.infer<typeof SignalProjectSchema>;

const MINUTE_MS = 60 * 1000;
export const ZERO_SUCCESS_WINDOW_MINUTES = 15;
export const REPETITION_WINDOW_MINUTES = 10;
export const NEW_REFUSAL_WINDOW_MINUTES = 60;
/**
 * Deployments are read over three run intervals: a deployment that took over just after the
 * previous tick still shows its first busy minute, so its start is never clamped to one window.
 */
export const DEPLOYMENT_WINDOW_MINUTES = 15;
/** The serving deployment is the busiest one over the last run interval. */
export const DEPLOYMENT_SERVING_MINUTES = 5;
/** A deployment starts at its first minute with this many requests; stray probes do not count. */
export const DEPLOYMENT_START_MIN_REQUESTS = 10;
/** Release-delta compares the current deployment with this much of the prior one. */
export const RELEASE_PRIOR_WINDOW_MINUTES = 60;
/** Per-query row cap; a larger result is an incomplete read, never a partial verdict. */
export const MAX_TELEMETRY_ROWS = 20_000;

/** Vercel deployment ids are `dpl_` plus base62; anything else is never interpolated into APL. */
const DeploymentIdSchema = z.string().regex(/^[A-Za-z0-9_]{1,128}$/);

/** Procedures one batched tRPC request adds; real clients batch far fewer. */
const MAX_TRPC_BATCH_ROUTES = 50;
/** A longer route is caller-chosen path text, never a route the apps serve. */
const MAX_ROUTE_CHARS = 256;

function aplString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function aplList(values: readonly string[]): string {
  return values.map(aplString).join(', ');
}

function timeBounds(window: TelemetryWindow): string {
  return `| where _time >= datetime(${new Date(window.startMs).toISOString()}) and _time < datetime(${new Date(window.endMs).toISOString()})`;
}

const IGNORED_STATUS_APL = NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES.map(
  status => `status != ${status}`
).join(' and ');
const SUCCESS_STATUS_APL = `status >= ${SUCCESS_STATUS_MIN} and status < ${SUCCESS_STATUS_MAX_EXCLUSIVE} and status != ${MIXED_TRPC_BATCH_STATUS}`;
const FAILURE_STATUS_APL = `status >= ${FAILURE_STATUS_MIN}`;
const OK_COUNT_APL = `countif(status < ${SUCCESS_STATUS_MAX_EXCLUSIVE})`;
const FAIL_COUNT_APL = `countif(${FAILURE_STATUS_APL})`;
const FAILING_ACTORS_APL = `dcountif(actorId, ${FAILURE_STATUS_APL} and isnotempty(actorId))`;

/**
 * Shared prelude. Yields one row per request (per procedure for a tRPC batch)
 * with `project`, `deploymentId`, `surface`, `method`, `route`, `status` and
 * `actorId`, for production traffic of the two Next.js projects only. Every
 * tRPC mount (`/api/trpc/[trpc]`, `/app-shell/api/trpc/[trpc]`, or a tRPC path
 * without a template) expands per procedure, and empty batch parts are dropped,
 * as `expandTrpcBatch` does for rows. Any other request Vercel matched to no
 * route template is dropped: its path has no stable identity to judge per route
 * (and a raw path could carry an identifier), and one shared bucket would let
 * unrelated paths' successes close each other's incidents.
 */
export function requestPrelude(startMs: number, endMs: number): string {
  return [
    `['${SIGNAL_DATASET}']`,
    `| where _time >= datetime(${new Date(startMs).toISOString()}) and _time < datetime(${new Date(endMs).toISOString()})`,
    `| where ['vercel.environment'] == 'production' and ['vercel.source'] in ('lambda', 'edge', 'external') and ['vercel.projectName'] in (${aplList(SIGNAL_PROJECTS)})`,
    "| extend status = toint(['request.statusCode']), wafAction = tolower(tostring(['request.wafAction']))",
    `| where isnotnull(status) and ${IGNORED_STATUS_APL} and not(wafAction in (${aplList(WAF_DENY_ACTION_VALUES)}))`,
    "| extend project = tostring(['vercel.projectName']), deploymentId = tostring(['vercel.deploymentId']), method = toupper(tostring(['request.method'])), actorId = tostring(['request.ip']), template = tostring(['vercel.route']), path = tostring(split(tostring(['request.path']), '?')[0])",
    "| extend trpcAt = indexof(path, '/trpc/')",
    "| extend isTrpc = trpcAt >= 0 and (template endswith '/trpc/[trpc]' or isempty(template))",
    "| extend trpcPrefix = iff(isTrpc, substring(path, 0, trpcAt + 6), '')",
    "| extend routeParts = iff(isTrpc, split(substring(path, trpcAt + 6), ','), pack_array(template))",
    `| mv-expand routeParts to typeof(string) limit ${MAX_TRPC_BATCH_ROUTES}`,
    '| where isnotempty(routeParts) and isnotempty(method)',
    '| extend route = strcat(trpcPrefix, routeParts)',
    `| where strlen(route) <= ${MAX_ROUTE_CHARS}`,
    "| extend surface = case(project == 'kilocode-ai-gateway' or route startswith '/api/gateway/' or route startswith '/api/openrouter/', 'gateway', route startswith '/api/', 'api', 'web')",
  ].join('\n');
}

/**
 * A tRPC batch answers 207 when its procedures differ, so the status says nothing about any one of
 * them: such a request is neither a success nor a failure.
 */
const OUTCOME_FILTER = `| where (${SUCCESS_STATUS_APL}) or ${FAILURE_STATUS_APL}`;
const ROW_CAP = `| take ${MAX_TELEMETRY_ROWS + 1}`;

const count = z.number().int().nonnegative();
const baseRow = {
  project: SignalProjectSchema,
  surface: SurfaceSchema,
  method: z.string().min(1),
  route: z.string().min(1),
};

export type TelemetryWindow = { startMs: number; endMs: number };

export function windowEndingAt(nowMs: number, minutes: number): TelemetryWindow {
  return { startMs: nowMs - minutes * MINUTE_MS, endMs: nowMs };
}

// zero_success ------------------------------------------------------------------

const RouteFailureRowSchema = z.object({
  ...baseRow,
  okCount: count,
  failCount: count,
  failingActors: count,
});
export type ProjectRouteFailure = RouteFailureAggregate & { project: SignalProject };

export function routeFailureApl(window: TelemetryWindow): string {
  return [
    requestPrelude(window.startMs, window.endMs),
    OUTCOME_FILTER,
    `| summarize okCount = ${OK_COUNT_APL}, failCount = ${FAIL_COUNT_APL}, failingActors = ${FAILING_ACTORS_APL} by project, surface, method, route`,
    ROW_CAP,
  ].join('\n');
}

export function readRouteFailures(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<ProjectRouteFailure>> {
  return client({
    apl: routeFailureApl(window),
    ...window,
    rowSchema: RouteFailureRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

// repetition_loop ---------------------------------------------------------------

const ActorLoopRowSchema = z
  .object({ ...baseRow, actorId: z.string(), okCount: count, failCount: count })
  .transform((row): ActorLoopAggregate & { project: SignalProject } => ({
    ...row,
    // The query window is one repetition window, so the whole-window counts are the test.
    looping: isRepetitionLoop(row.okCount, row.failCount),
  }));

export function actorLoopApl(window: TelemetryWindow): string {
  return [
    requestPrelude(window.startMs, window.endMs),
    OUTCOME_FILTER,
    '| where isnotempty(actorId)',
    `| summarize okCount = ${OK_COUNT_APL}, failCount = ${FAIL_COUNT_APL} by project, surface, method, route, actorId`,
    `| where failCount >= ${REPETITION_MIN_FAILS}`,
    ROW_CAP,
  ].join('\n');
}

export function readActorLoops(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<ActorLoopAggregate & { project: SignalProject }>> {
  return client({
    apl: actorLoopApl(window),
    ...window,
    rowSchema: ActorLoopRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

// new_refusal_reason ------------------------------------------------------------

const RefusalRowSchema = z
  .object({
    project: SignalProjectSchema,
    surface: SurfaceSchema,
    route: z.string().min(1),
    status: z.number().int().min(FAILURE_STATUS_MIN).max(599),
    failCount: count,
    distinctActors: count,
  })
  .transform((row): RefusalAggregate & { project: SignalProject } => ({
    ...row,
    source: PRIMARY_REFUSAL_SOURCE_ID,
    // The query window is exactly one refusal window: its distinct actors are the peak.
    peakWindowActors: row.distinctActors,
  }));

export function refusalApl(window: TelemetryWindow): string {
  return [
    requestPrelude(window.startMs, window.endMs),
    `| where ${FAILURE_STATUS_APL}`,
    '| summarize failCount = count(), distinctActors = dcountif(actorId, isnotempty(actorId)) by project, surface, route, status',
    ROW_CAP,
  ].join('\n');
}

export function readRefusals(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<RefusalAggregate & { project: SignalProject }>> {
  return client({
    apl: refusalApl(window),
    ...window,
    rowSchema: RefusalRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

// structured refusal sources ----------------------------------------------------

function normalizeStructuredReason(raw: string | null | undefined): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const reason = normalizeReasonSlug(raw);
  return reason === '' ? undefined : reason;
}

export function kiloAuditRefusalApl(window: TelemetryWindow): string {
  return [
    "['kilo-audit']",
    timeBounds(window),
    "| where tostring(['data.outcome']) in ('denied', 'failure')",
    STS_DENIED_PROBE_APL_EXCLUSION,
    "| extend event = tostring(type), detail = tostring(['data.outcomeDetail']), attrReason = tostring(column_ifexists('data.attributes.reason', '')), src = tostring(source), actorId = tostring(['data.actor.id']), cnt = toint(column_ifexists('data.attributes.count', 1))",
    '| extend reason = iff(isnotempty(detail), detail, attrReason), weight = iff(isnull(cnt) or cnt < 1, 1, cnt)',
    '| where isnotempty(event)',
    '| summarize weight = max(weight), actorId = take_any(actorId) by id, src, event, reason',
    '| summarize failCount = tolong(sum(weight)), distinctActors = dcountif(actorId, isnotempty(actorId)) by src, event, reason',
    ROW_CAP,
  ].join('\n');
}

const KiloAuditRefusalRowSchema = z
  .object({
    src: z.string(),
    event: z.string(),
    reason: z.string().nullish(),
    failCount: count,
    distinctActors: count,
  })
  .transform((row): RefusalAggregate => {
    const reason = normalizeStructuredReason(row.reason);
    const surface: Surface =
      row.src.includes(':uts:') ||
      row.src.includes(':sts:') ||
      row.src.includes(':internal-read-proxy:')
        ? 'worker'
        : 'api';
    return {
      route: '/kilo-audit',
      status: 403,
      event: row.event,
      ...(reason === undefined ? {} : { reason }),
      source: 'kilo_audit',
      surface,
      failCount: row.failCount,
      distinctActors: row.distinctActors,
      peakWindowActors: row.distinctActors,
    };
  });

export function readKiloAuditRefusals(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<RefusalAggregate>> {
  return client({
    apl: kiloAuditRefusalApl(window),
    ...window,
    rowSchema: KiloAuditRefusalRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

export function vercelEventRefusalApl(window: TelemetryWindow): string {
  return [
    `['${SIGNAL_DATASET}']`,
    timeBounds(window),
    `| where ['vercel.environment'] == 'production' and ['vercel.projectName'] in (${aplList(SIGNAL_PROJECTS)}) and isnotempty(message) and message startswith '{'`,
    '| extend parsed = parse_json(message)',
    '| extend event = tostring(parsed.event), reason = iff(isnotempty(tostring(parsed.reason)), tostring(parsed.reason), tostring(parsed.code))',
    "| where isnotempty(event) and (event contains 'refused' or event contains 'denied' or event contains 'failed' or event contains 'mismatch' or event contains 'missing' or event contains 'dead_lettered')",
    "| summarize failCount = count() by project = tostring(['vercel.projectName']), event, reason",
    ROW_CAP,
  ].join('\n');
}

const VercelEventRefusalRowSchema = z
  .object({
    project: SignalProjectSchema,
    event: z.string(),
    reason: z.string().nullish(),
    failCount: count,
  })
  .transform((row): RefusalAggregate => {
    const reason = normalizeStructuredReason(row.reason);
    return {
      route: '/vercel-events',
      status: 403,
      event: row.event,
      ...(reason === undefined ? {} : { reason }),
      source: 'vercel_events',
      surface: row.project === 'kilocode-ai-gateway' ? 'gateway' : 'api',
      failCount: row.failCount,
      distinctActors: 0,
      peakWindowActors: 0,
    };
  });

export function readVercelEventRefusals(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<RefusalAggregate>> {
  return client({
    apl: vercelEventRefusalApl(window),
    ...window,
    rowSchema: VercelEventRefusalRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

export function cloudflareLogpushRefusalApl(window: TelemetryWindow): string {
  return [
    "['cloudflare-logpush']",
    timeBounds(window),
    "| where isnotempty(ScriptName) and toint(['Event.Response.Status']) >= 500",
    "| summarize failCount = count() by script = tostring(ScriptName), status = toint(['Event.Response.Status'])",
    ROW_CAP,
  ].join('\n');
}

const CloudflareLogpushRefusalRowSchema = z
  .object({
    script: z.string().min(1),
    status: z.number().int().min(FAILURE_STATUS_MIN).max(599),
    failCount: count,
  })
  .transform((row): RefusalAggregate => {
    const reason = normalizeStructuredReason(`http_${row.status}`);
    return {
      route: '/cloudflare-logpush',
      status: row.status,
      event: `worker.http_error.${row.script}`,
      ...(reason === undefined ? {} : { reason }),
      source: 'cloudflare_logpush',
      surface: 'worker',
      failCount: row.failCount,
      distinctActors: 0,
      peakWindowActors: 0,
    };
  });

export function readCloudflareLogpushRefusals(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<RefusalAggregate>> {
  return client({
    apl: cloudflareLogpushRefusalApl(window),
    ...window,
    rowSchema: CloudflareLogpushRefusalRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

export function cloudflareWorkersUtsRefusalApl(window: TelemetryWindow): string {
  return [
    "['cloudflare-workers-uts']",
    timeBounds(window),
    "| where isnotempty(body) and tostring(body) startswith '{'",
    '| extend parsed = parse_json(tostring(body))',
    '| extend event = tostring(parsed.event), reason = iff(isnotempty(tostring(parsed.reason)), tostring(parsed.reason), tostring(parsed.code))',
    "| where isnotempty(event) and (event contains 'refused' or event contains 'denied' or event contains 'failed' or event contains 'mismatch' or event contains 'unavailable')",
    '| summarize failCount = count() by event, reason',
    ROW_CAP,
  ].join('\n');
}

const CloudflareWorkersUtsRefusalRowSchema = z
  .object({
    event: z.string(),
    reason: z.string().nullish(),
    failCount: count,
  })
  .transform((row): RefusalAggregate => {
    const reason = normalizeStructuredReason(row.reason);
    return {
      route: '/cloudflare-workers-uts',
      status: 403,
      event: row.event,
      ...(reason === undefined ? {} : { reason }),
      source: 'cloudflare_workers_uts',
      surface: 'worker',
      failCount: row.failCount,
      distinctActors: 0,
      peakWindowActors: 0,
    };
  });

export function readCloudflareWorkersUtsRefusals(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<RefusalAggregate>> {
  return client({
    apl: cloudflareWorkersUtsRefusalApl(window),
    ...window,
    rowSchema: CloudflareWorkersUtsRefusalRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

export type ExtraRefusalSourceReader = (
  client: AxiomClient,
  window: TelemetryWindow
) => Promise<AxiomQueryResult<RefusalAggregate>>;

export const EXTRA_REFUSAL_SOURCE_READERS: Readonly<
  Record<ExtraRefusalSourceId, ExtraRefusalSourceReader>
> = {
  kilo_audit: readKiloAuditRefusals,
  vercel_events: readVercelEventRefusals,
  cloudflare_logpush: readCloudflareLogpushRefusals,
  cloudflare_workers_uts: readCloudflareWorkersUtsRefusals,
};

// deployments -------------------------------------------------------------------

const DeploymentRowSchema = z.object({
  project: SignalProjectSchema,
  deploymentId: z.string(),
  /** Requests over the last `DEPLOYMENT_SERVING_MINUTES`. */
  recentRequests: count,
  /** First minute with `DEPLOYMENT_START_MIN_REQUESTS`; null when it never reached that. */
  firstSeenMs: z.number().int().nonnegative().nullable(),
});
export type DeploymentObservation = z.infer<typeof DeploymentRowSchema>;

export function deploymentApl(window: TelemetryWindow): string {
  const servingFrom = new Date(window.endMs - DEPLOYMENT_SERVING_MINUTES * MINUTE_MS);
  return [
    `['${SIGNAL_DATASET}']`,
    `| where _time >= datetime(${new Date(window.startMs).toISOString()}) and _time < datetime(${new Date(window.endMs).toISOString()})`,
    `| where ['vercel.environment'] == 'production' and ['vercel.source'] in ('lambda', 'edge', 'external') and ['vercel.projectName'] in (${aplList(SIGNAL_PROJECTS)})`,
    "| summarize n = count() by project = tostring(['vercel.projectName']), deploymentId = tostring(['vercel.deploymentId']), minute = bin(_time, 1m)",
    `| summarize recentRequests = sumif(n, minute >= datetime(${servingFrom.toISOString()})), firstSeen = minif(minute, n >= ${DEPLOYMENT_START_MIN_REQUESTS}) by project, deploymentId`,
    // A minimum over `_time` aggregates to epoch nanoseconds.
    '| extend firstSeenMs = tolong(firstSeen / 1000000)',
    '| project project, deploymentId, recentRequests, firstSeenMs',
    ROW_CAP,
  ].join('\n');
}

export function readDeployments(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<DeploymentObservation>> {
  return client({
    apl: deploymentApl(window),
    ...window,
    rowSchema: DeploymentRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

// release_delta -----------------------------------------------------------------

const ReleaseRouteRowSchema = z.object({
  deploymentId: z.string(),
  surface: SurfaceSchema,
  method: z.string().min(1),
  route: z.string().min(1),
  okCount: count,
  failCount: count,
  distinctActors: count,
});
export type DeploymentRouteOutcome = ReleaseDeltaRouteAggregate & { deploymentId: string };

/** Null when a deployment id is not a plain Vercel id and so cannot be queried safely. */
export function releaseDeltaApl(args: {
  window: TelemetryWindow;
  project: SignalProject;
  deploymentIds: readonly string[];
}): string | null {
  if (!args.deploymentIds.every(id => DeploymentIdSchema.safeParse(id).success)) return null;
  return [
    requestPrelude(args.window.startMs, args.window.endMs),
    `| where project == ${aplString(args.project)} and deploymentId in (${aplList(args.deploymentIds)})`,
    OUTCOME_FILTER,
    `| summarize okCount = ${OK_COUNT_APL}, failCount = ${FAIL_COUNT_APL}, distinctActors = ${FAILING_ACTORS_APL} by deploymentId, surface, method, route`,
    ROW_CAP,
  ].join('\n');
}

export function readReleaseRoutes(
  client: AxiomClient,
  args: { window: TelemetryWindow; project: SignalProject; deploymentIds: readonly string[] }
): Promise<AxiomQueryResult<DeploymentRouteOutcome>> {
  const apl = releaseDeltaApl(args);
  if (apl === null) return Promise.resolve({ status: 'unavailable', reason: 'invalid_response' });
  return client({
    apl,
    ...args.window,
    rowSchema: ReleaseRouteRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}

// baseline backfill -------------------------------------------------------------

const KeySightingRowSchema = z.object({
  surface: SurfaceSchema,
  method: z.string().min(1),
  route: z.string().min(1),
  status: z.number().int().min(100).max(599),
  okCount: count,
});
export type KeySighting = z.infer<typeof KeySightingRowSchema>;

/** Every (method, route, status) a past window served: seeds the served-route and refusal history. */
export function keySightingApl(window: TelemetryWindow): string {
  return [
    requestPrelude(window.startMs, window.endMs),
    OUTCOME_FILTER,
    `| summarize okCount = ${OK_COUNT_APL} by surface, method, route, status`,
    ROW_CAP,
  ].join('\n');
}

export function readKeySightings(
  client: AxiomClient,
  window: TelemetryWindow
): Promise<AxiomQueryResult<KeySighting>> {
  return client({
    apl: keySightingApl(window),
    ...window,
    rowSchema: KeySightingRowSchema,
    maxRows: MAX_TELEMETRY_ROWS,
  });
}
