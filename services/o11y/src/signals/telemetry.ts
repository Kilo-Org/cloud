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

import { SurfaceSchema } from '@kilocode/app-shared/observability';

import type { AxiomClient, AxiomQueryResult } from './axiom';
import {
  isRepetitionLoop,
  REPETITION_MIN_FAILS,
  type ActorLoopAggregate,
  type RefusalAggregate,
  type ReleaseDeltaRouteAggregate,
  type RouteFailureAggregate,
} from './detectors';
import { WAF_DENY_ACTION_VALUES } from './noise-filters';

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

function aplString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function aplList(values: readonly string[]): string {
  return values.map(aplString).join(', ');
}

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
    `| where isnotnull(status) and status != 404 and status != 405 and not(wafAction in (${aplList(WAF_DENY_ACTION_VALUES)}))`,
    "| extend project = tostring(['vercel.projectName']), deploymentId = tostring(['vercel.deploymentId']), method = toupper(tostring(['request.method'])), actorId = tostring(['request.ip']), template = tostring(['vercel.route']), path = tostring(split(tostring(['request.path']), '?')[0])",
    "| extend trpcAt = indexof(path, '/trpc/')",
    "| extend isTrpc = trpcAt >= 0 and (template endswith '/trpc/[trpc]' or isempty(template))",
    "| extend trpcPrefix = iff(isTrpc, substring(path, 0, trpcAt + 6), '')",
    "| extend routeParts = iff(isTrpc, split(substring(path, trpcAt + 6), ','), pack_array(template))",
    '| mv-expand routeParts to typeof(string)',
    '| where isnotempty(routeParts) and isnotempty(method)',
    '| extend route = strcat(trpcPrefix, routeParts)',
    "| extend surface = case(project == 'kilocode-ai-gateway' or route startswith '/api/gateway/' or route startswith '/api/openrouter/', 'gateway', route startswith '/api/', 'api', 'web')",
  ].join('\n');
}

const OUTCOME_FILTER = '| where (status >= 200 and status < 300) or status >= 400';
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
    '| summarize okCount = countif(status < 300), failCount = countif(status >= 400), failingActors = dcountif(actorId, status >= 400 and isnotempty(actorId)) by project, surface, method, route',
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
    '| summarize okCount = countif(status < 300), failCount = countif(status >= 400) by project, surface, method, route, actorId',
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
    status: z.number().int().min(400).max(599),
    failCount: count,
    distinctActors: count,
  })
  .transform((row): RefusalAggregate & { project: SignalProject } => ({
    ...row,
    // The query window is exactly one refusal window: its distinct actors are the peak.
    peakWindowActors: row.distinctActors,
  }));

export function refusalApl(window: TelemetryWindow): string {
  return [
    requestPrelude(window.startMs, window.endMs),
    '| where status >= 400',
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
    '| summarize okCount = countif(status < 300), failCount = countif(status >= 400), distinctActors = dcountif(actorId, status >= 400 and isnotempty(actorId)) by deploymentId, surface, method, route',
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
    '| summarize okCount = countif(status < 300) by surface, method, route, status',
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
