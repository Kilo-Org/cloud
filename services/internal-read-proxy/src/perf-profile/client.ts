import {
  PERF_PROFILE_DEFAULT_TIMEOUT_MS,
  PERF_PROFILE_MAX_TRACE_RECORDS,
  PERF_PROFILE_WINDOW_MS,
  InternalReadProxyPprofFlamegraphSchema,
  InternalReadProxyPprofResultSchema,
  InternalReadProxyTraceWaterfallResultSchema,
  isAllowedSentryProjectSlug,
  type InternalReadProxyCloudflarePprofRequest,
  type InternalReadProxyPerfProfileRequest,
  type InternalReadProxyPprofProfile,
  type InternalReadProxyPprofResult,
  type InternalReadProxyServiceError,
  type InternalReadProxyTraceWaterfall,
  type InternalReadProxyTraceWaterfallResult,
  type PerfProfileRepo,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import { z } from 'zod';
import { CF_ACCOUNT_ID } from '../billing/cloudflare';
import type { Env } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
  type WaitUntil,
} from '../routes';
import { SENTRY_API_BASE, SENTRY_ORG, nextSentryCursor } from '../sentry/client';
import { projectText } from '../sentry/project';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
  redactSensitive,
} from '../upstream';
import { decodePprofProfile } from './pprof';
import { projectSentrySpans } from './traces';

/**
 * Server-pinned Cloudflare Workers profiled for each repository surface. The list is deliberately
 * bounded to core production Workers so one request captures at most `MAX_PROFILES` (10 workers
 * x CPU/heap) and never lets a caller choose an arbitrary Worker or account.
 */
export const PERF_PROFILE_CLOUDFLARE_TARGETS: Readonly<Record<PerfProfileRepo, readonly string[]>> =
  {
    'Kilo-Org/cloud': [
      'cloud-agent-next',
      'event-service',
      'internal-read-proxy',
      'notifications',
      'o11y',
      'session-ingest',
      'session-sync',
      'sts',
      'usage-ingest',
      'uts',
    ],
    'Kilo-Org/bouncer': [],
    'Kilo-Org/kilocode': [],
  };

/** Server-pinned Sentry projects whose OTel spans form each repository's trace waterfall. */
export const PERF_PROFILE_SENTRY_PROJECTS: Readonly<Record<PerfProfileRepo, readonly string[]>> = {
  'Kilo-Org/cloud': ['kilocode-web', 'kilo-cloud-agent'],
  'Kilo-Org/bouncer': [],
  'Kilo-Org/kilocode': [],
};

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_PPROF_UPSTREAM_BYTES = 4 * 1024 * 1024;
const MAX_SENTRY_UPSTREAM_BYTES = 4 * 1024 * 1024;
const PROFILE_CAPTURE_DURATION_MS = 1_000;
const PROFILE_CAPTURE_TIMEOUT_MS = 15_000;
const SENTRY_TIMEOUT_MS = 15_000;
const MAX_CONCURRENT_CAPTURES = 4;
const SENTRY_SPAN_FIELDS = [
  'id',
  'parent_span',
  'trace',
  'span.description',
  'span.op',
  'span.name',
  'span.duration',
  'project',
  'transaction',
  'timestamp',
  'code.filepath',
  'code.lineno',
] as const;
const SENTRY_PROJECT_MAX_PAGES = 10;
const SentryProjectLookupSchema = z.object({
  id: z
    .union([z.string(), z.number().int().nonnegative()])
    .transform(String)
    .refine(value => /^\d{1,20}$/.test(value)),
  slug: z.string().min(1),
});
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const PROFILE_KINDS = ['cpu', 'heap'] as const;
type ProfileKind = (typeof PROFILE_KINDS)[number];

type CaptureJob = { kind: ProfileKind; service: string };
type CaptureOutcome =
  | { ok: true; profile: InternalReadProxyPprofProfile }
  | { error: InternalReadProxyServiceError; ok: false; skippable: boolean };

function pprofUrl(worker: string): URL {
  return new URL(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/workers/workers/${encodeURIComponent(worker)}/versions/latest-deployed/profile`
  );
}

function isSkippableWorkerError(error: InternalReadProxyServiceError): boolean {
  return (
    error.status === 'not_found' ||
    (error.status === 'query_error' && /^upstream_(400|404|422)$/.test(error.code))
  );
}

async function capturePprofProfile(args: {
  actorId?: string;
  deadlineMs: number;
  fetchImpl: typeof fetch;
  job: CaptureJob;
  namespaceId?: string;
  outerSignal: AbortSignal;
  token: string;
}): Promise<CaptureOutcome> {
  const timeoutMs = Math.min(PROFILE_CAPTURE_TIMEOUT_MS, args.deadlineMs - Date.now() - 1);
  if (timeoutMs <= 0) {
    return { error: { status: 'timeout' }, ok: false, skippable: false };
  }
  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
      const fetchFn = args.fetchImpl;
      try {
        const response = await fetchFn(pprofUrl(args.job.service), {
          method: 'POST',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${args.token}`,
            'Content-Type': 'application/json',
            Accept: 'application/octet-stream',
            'User-Agent': 'kilo-internal-read-proxy/1.0',
          },
          body: JSON.stringify({
            duration_ms: PROFILE_CAPTURE_DURATION_MS,
            profile_type: args.job.kind,
            ...(args.namespaceId === undefined || args.actorId === undefined
              ? {}
              : { namespace_id: args.namespaceId, actor_id: args.actorId }),
          }),
          signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          const error = mapUpstreamStatus(response.status, response.headers.get('Retry-After'));
          return { error, ok: false, skippable: isSkippableWorkerError(error) };
        }
        const read = await readBoundedResponse(response, MAX_PPROF_UPSTREAM_BYTES, args.deadlineMs);
        if (!read.ok) {
          const error: InternalReadProxyServiceError =
            signal.aborted || read.kind === 'timeout'
              ? { status: 'timeout' }
              : read.kind === 'unavailable'
                ? UPSTREAM_UNAVAILABLE
                : { status: 'response_too_large' };
          return { error, ok: false, skippable: false };
        }
        if (signal.aborted) {
          return { error: { status: 'timeout' }, ok: false, skippable: false };
        }
        const decoded = await decodePprofProfile(
          read.bytes,
          args.job.kind,
          args.job.service,
          redactSensitive
        );
        if (signal.aborted) {
          return { error: { status: 'timeout' }, ok: false, skippable: false };
        }
        if (decoded.kind === 'empty') {
          return { error: UPSTREAM_UNAVAILABLE, ok: false, skippable: true };
        }
        if (decoded.kind === 'malformed') {
          return { error: UPSTREAM_UNAVAILABLE, ok: false, skippable: false };
        }
        return { ok: true, profile: decoded.profile };
      } catch {
        return {
          error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
          ok: false,
          skippable: false,
        };
      }
    },
    args.outerSignal
  );
}

function encodePprofOk(
  startedAt: number,
  profiles: readonly InternalReadProxyPprofProfile[]
): RouteExecutionOutput {
  const flamegraph = InternalReadProxyPprofFlamegraphSchema.safeParse({ profiles });
  if (!flamegraph.success) {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  const result: InternalReadProxyPprofResult = {
    status: 'ok',
    durationMs,
    rowCount: flamegraph.data.profiles.length,
    profiles: flamegraph.data.profiles,
  };
  const parsed = InternalReadProxyPprofResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.status !== 'ok') {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
  }
  const encodedBody = ENCODER.encode(JSON.stringify(parsed.data));
  if (encodedBody.byteLength > MAX_RESPONSE_BYTES) {
    return encodeRouteOutput({ status: 'response_too_large' }, MAX_RESPONSE_BYTES);
  }
  return compactRouteOutput(
    { status: 'ok', durationMs: parsed.data.durationMs, rowCount: parsed.data.rowCount },
    encodedBody
  );
}

export async function connectCloudflarePprof(
  env: Env,
  deps: RouteDeps,
  waitUntil: WaitUntil,
  body: InternalReadProxyCloudflarePprofRequest
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const targets = PERF_PROFILE_CLOUDFLARE_TARGETS[body.repo];
  if (targets.length === 0) return { status: 'not_found' };
  const secret = await readRequiredProxySecret(env, 'IRP_CF_PPROF_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const token = secret.value;
  const fetchImpl = deps.fetch ?? fetch;
  const jobs: CaptureJob[] = targets.flatMap(service =>
    PROFILE_KINDS.map(kind => ({ kind, service }))
  );
  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      body.timeoutMs ?? PERF_PROFILE_DEFAULT_TIMEOUT_MS,
      hardDeadlineMs - startedAt - 1
    );
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
    return await withTimeoutSignal(timeoutMs, async signal => {
      const deadlineMs = startedAt + timeoutMs;
      const poolController = new AbortController();
      const onOuterAbort = () => poolController.abort(signal.reason);
      if (signal.aborted) {
        poolController.abort(signal.reason);
      } else {
        signal.addEventListener('abort', onOuterAbort, { once: true });
      }
      const outcomes: (CaptureOutcome | undefined)[] = Array.from({ length: jobs.length });
      let nextIndex = 0;
      let fatalError: InternalReadProxyServiceError | undefined;
      const worker = async () => {
        while (fatalError === undefined && !poolController.signal.aborted) {
          const index = nextIndex;
          const job = jobs[index];
          if (job === undefined) return;
          nextIndex += 1;
          const outcome = await capturePprofProfile({
            actorId: body.actorId,
            deadlineMs,
            fetchImpl,
            job,
            namespaceId: body.namespaceId,
            outerSignal: poolController.signal,
            token,
          });
          if (fatalError !== undefined) return;
          if (!outcome.ok && !outcome.skippable) {
            fatalError = outcome.error;
            poolController.abort();
            return;
          }
          if (poolController.signal.aborted) return;
          outcomes[index] = outcome;
        }
      };
      try {
        const workerCount = Math.min(MAX_CONCURRENT_CAPTURES, jobs.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      } finally {
        signal.removeEventListener('abort', onOuterAbort);
      }
      if (fatalError !== undefined) {
        return encodeRouteOutput(fatalError, MAX_RESPONSE_BYTES);
      }
      if (signal.aborted) {
        return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
      }
      const profiles: InternalReadProxyPprofProfile[] = [];
      let firstSkipped: InternalReadProxyServiceError | undefined;
      for (const outcome of outcomes) {
        if (outcome === undefined) continue;
        if (outcome.ok) {
          profiles.push(outcome.profile);
          continue;
        }
        if (outcome.skippable) {
          firstSkipped ??= outcome.error;
          continue;
        }
        return encodeRouteOutput(outcome.error, MAX_RESPONSE_BYTES);
      }
      if (profiles.length === 0) {
        return encodeRouteOutput(
          firstSkipped ?? { status: 'unavailable', retryAfterSeconds: 10 },
          MAX_RESPONSE_BYTES
        );
      }
      profiles.sort(
        (left, right) =>
          left.service.localeCompare(right.service) || left.kind.localeCompare(right.kind)
      );
      return encodePprofOk(startedAt, profiles);
    });
  };
}

function sentrySpansUrl(args: { end: Date; projectId: string; start: Date }): URL {
  const url = new URL(`${SENTRY_API_BASE}/organizations/${encodeURIComponent(SENTRY_ORG)}/events/`);
  url.searchParams.set('dataset', 'spans');
  url.searchParams.set('project', args.projectId);
  url.searchParams.set('start', args.start.toISOString());
  url.searchParams.set('end', args.end.toISOString());
  url.searchParams.set('per_page', '100');
  url.searchParams.set('sort', '-timestamp');
  for (const field of SENTRY_SPAN_FIELDS) url.searchParams.append('field', field);
  return url;
}

type SentrySpansOutcome =
  | { ok: true; value: unknown }
  | { error: InternalReadProxyServiceError; ok: false };

type SentryProjectIdsOutcome =
  | { idsBySlug: ReadonlyMap<string, string>; ok: true; truncated: boolean }
  | { error: InternalReadProxyServiceError; ok: false };

function sentryProjectsUrl(cursor: string | undefined): URL {
  const url = new URL(
    `${SENTRY_API_BASE}/organizations/${encodeURIComponent(SENTRY_ORG)}/projects/`
  );
  url.searchParams.append('collapse', 'latestDeploys');
  url.searchParams.append('collapse', 'unusedFeatures');
  if (cursor !== undefined) url.searchParams.set('cursor', cursor);
  return url;
}

async function fetchSentryProjectIds(args: {
  allowedProjects: ReadonlySet<string>;
  deadlineMs: number;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  token: string;
}): Promise<SentryProjectIdsOutcome> {
  const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, args.deadlineMs - Date.now() - 1);
  if (timeoutMs <= 0) return { error: { status: 'timeout' }, ok: false };
  const fetchFn = args.fetchImpl;
  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
      const idsBySlug = new Map<string, string>();
      let cursor: string | undefined;
      let truncated = false;
      for (let page = 0; page < SENTRY_PROJECT_MAX_PAGES; page += 1) {
        try {
          const response = await fetchFn(sentryProjectsUrl(cursor), {
            method: 'GET',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${args.token}`,
              'User-Agent': 'kilo-internal-read-proxy/1.0',
              Accept: 'application/json',
            },
            signal,
          });
          if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
            return {
              error: mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
              ok: false,
            };
          }
          const read = await readBoundedResponse(
            response,
            MAX_SENTRY_UPSTREAM_BYTES,
            args.deadlineMs
          );
          if (!read.ok) {
            return {
              error:
                signal.aborted || read.kind === 'timeout'
                  ? { status: 'timeout' }
                  : read.kind === 'unavailable'
                    ? UPSTREAM_UNAVAILABLE
                    : { status: 'response_too_large' },
              ok: false,
            };
          }
          let value: unknown;
          try {
            value = JSON.parse(DECODER.decode(read.bytes)) as unknown;
          } catch {
            return { error: UPSTREAM_UNAVAILABLE, ok: false };
          }
          const parsed = z.array(SentryProjectLookupSchema).safeParse(value);
          if (!parsed.success) return { error: UPSTREAM_UNAVAILABLE, ok: false };
          for (const project of parsed.data) {
            if (args.allowedProjects.has(project.slug)) {
              idsBySlug.set(project.slug, project.id);
            }
          }
          if (idsBySlug.size === args.allowedProjects.size) {
            return { idsBySlug, ok: true, truncated: false };
          }
          const next = nextSentryCursor(response.headers.get('Link'));
          if (next === null) break;
          if (next === cursor || page === SENTRY_PROJECT_MAX_PAGES - 1) {
            truncated = true;
            break;
          }
          cursor = next;
        } catch {
          return {
            error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
            ok: false,
          };
        }
      }
      return { idsBySlug, ok: true, truncated };
    },
    args.outerSignal
  );
}

async function fetchSentrySpans(args: {
  deadlineMs: number;
  end: Date;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  projectId: string;
  start: Date;
  token: string;
}): Promise<SentrySpansOutcome> {
  const timeoutMs = Math.min(SENTRY_TIMEOUT_MS, args.deadlineMs - Date.now() - 1);
  if (timeoutMs <= 0) return { error: { status: 'timeout' }, ok: false };
  const fetchFn = args.fetchImpl;
  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
      try {
        const response = await fetchFn(
          sentrySpansUrl({ end: args.end, projectId: args.projectId, start: args.start }),
          {
            method: 'GET',
            redirect: 'manual',
            headers: {
              Authorization: `Bearer ${args.token}`,
              'User-Agent': 'kilo-internal-read-proxy/1.0',
              Accept: 'application/json',
            },
            signal,
          }
        );
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          return {
            error: mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
            ok: false,
          };
        }
        const read = await readBoundedResponse(
          response,
          MAX_SENTRY_UPSTREAM_BYTES,
          args.deadlineMs
        );
        if (!read.ok) {
          return {
            error:
              signal.aborted || read.kind === 'timeout'
                ? { status: 'timeout' }
                : read.kind === 'unavailable'
                  ? UPSTREAM_UNAVAILABLE
                  : { status: 'response_too_large' },
            ok: false,
          };
        }
        if (signal.aborted) return { error: { status: 'timeout' }, ok: false };
        try {
          const value = JSON.parse(DECODER.decode(read.bytes)) as unknown;
          return { ok: true, value };
        } catch {
          return { error: UPSTREAM_UNAVAILABLE, ok: false };
        }
      } catch {
        return {
          error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
          ok: false,
        };
      }
    },
    args.outerSignal
  );
}

function encodeTraceWaterfallOk(
  startedAt: number,
  waterfall: InternalReadProxyTraceWaterfall
): RouteExecutionOutput {
  const durationMs = Math.max(0, Date.now() - startedAt);
  const result: InternalReadProxyTraceWaterfallResult = {
    status: 'ok',
    durationMs,
    rowCount: Math.min(waterfall.traces.length, PERF_PROFILE_MAX_TRACE_RECORDS),
    traces: waterfall.traces,
  };
  const parsed = InternalReadProxyTraceWaterfallResultSchema.safeParse(result);
  if (!parsed.success || parsed.data.status !== 'ok') {
    return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
  }
  const encodedBody = ENCODER.encode(JSON.stringify(parsed.data));
  if (encodedBody.byteLength > MAX_RESPONSE_BYTES) {
    return encodeRouteOutput({ status: 'response_too_large' }, MAX_RESPONSE_BYTES);
  }
  return compactRouteOutput(
    { status: 'ok', durationMs: parsed.data.durationMs, rowCount: parsed.data.rowCount },
    encodedBody
  );
}

export async function connectTraceWaterfall(
  env: Env,
  deps: RouteDeps,
  waitUntil: WaitUntil,
  body: InternalReadProxyPerfProfileRequest
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const configured = PERF_PROFILE_SENTRY_PROJECTS[body.repo];
  const projects = configured.filter(project => isAllowedSentryProjectSlug(project));
  if (projects.length === 0) return { status: 'not_found' };
  const secret = await readRequiredProxySecret(env, 'IRP_SENTRY_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const token = secret.value;
  const fetchImpl = deps.fetch ?? fetch;
  const allowedProjects = new Set(projects);
  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      body.timeoutMs ?? PERF_PROFILE_DEFAULT_TIMEOUT_MS,
      hardDeadlineMs - startedAt - 1
    );
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
    return await withTimeoutSignal(timeoutMs, async signal => {
      const deadlineMs = startedAt + timeoutMs;
      const end = new Date(startedAt);
      const start = new Date(startedAt - PERF_PROFILE_WINDOW_MS[body.window]);
      const resolved = await fetchSentryProjectIds({
        allowedProjects,
        deadlineMs,
        fetchImpl,
        outerSignal: signal,
        token,
      });
      if (!resolved.ok) return encodeRouteOutput(resolved.error, MAX_RESPONSE_BYTES);
      const projectIds: string[] = [];
      for (const project of projects) {
        const id = resolved.idsBySlug.get(project);
        if (id === undefined) {
          return encodeRouteOutput(
            resolved.truncated ? UPSTREAM_UNAVAILABLE : { status: 'not_found' },
            MAX_RESPONSE_BYTES
          );
        }
        projectIds.push(id);
      }
      const outcomes = await Promise.all(
        projectIds.map(projectId =>
          fetchSentrySpans({
            deadlineMs,
            end,
            fetchImpl,
            outerSignal: signal,
            projectId,
            start,
            token,
          })
        )
      );
      const payloads: unknown[] = [];
      for (const outcome of outcomes) {
        if (!outcome.ok) return encodeRouteOutput(outcome.error, MAX_RESPONSE_BYTES);
        payloads.push(outcome.value);
      }
      const waterfall = projectSentrySpans(payloads, allowedProjects, projectText);
      if (signal.aborted) {
        return encodeRouteOutput({ status: 'timeout' }, MAX_RESPONSE_BYTES);
      }
      if (waterfall === null) {
        return encodeRouteOutput(UPSTREAM_UNAVAILABLE, MAX_RESPONSE_BYTES);
      }
      return encodeTraceWaterfallOk(startedAt, waterfall);
    });
  };
}
