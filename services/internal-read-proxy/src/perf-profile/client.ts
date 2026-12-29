import {
  PERF_PROFILE_DEFAULT_TIMEOUT_MS,
  PERF_PROFILE_MAX_TRACE_RECORDS,
  PERF_PROFILE_WINDOW_MS,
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
import { CF_ACCOUNT_ID, type Env } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
  type WaitUntil,
} from '../routes';
import { SENTRY_API_BASE, SENTRY_ORG } from '../sentry/client';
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
// Workers allows six simultaneous outgoing connections per invocation; leave one slot free for
// background work (for example STS JWKS refreshes) so queued captures do not starve the timeout.
const MAX_CONCURRENT_CAPTURES = 5;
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
export const SENTRY_PROJECT_ID_CACHE_TTL_MS = 5 * 60_000;
export const SENTRY_PROJECT_ID_CACHE_MAX_ENTRIES = 100;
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

type UpstreamFetchResult =
  | { ok: true; bytes: Uint8Array; response: Response; value?: unknown }
  | {
      error: InternalReadProxyServiceError;
      ok: false;
      reason: 'status' | 'read' | 'transport' | 'decode';
      responseStatus?: number;
    };

async function fetchUpstream(args: {
  body?: string;
  decodeJson?: boolean;
  deadlineMs: number | (() => number);
  fetchImpl: typeof fetch;
  headers: Record<string, string>;
  maxBytes: number;
  method: 'GET' | 'POST';
  signal: AbortSignal;
  url: URL;
}): Promise<UpstreamFetchResult> {
  try {
    const fetchImpl = args.fetchImpl;
    const response = await fetchImpl(args.url, {
      method: args.method,
      redirect: 'manual',
      headers: args.headers,
      ...(args.body === undefined ? {} : { body: args.body }),
      signal: args.signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {
        error: mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
        ok: false,
        reason: 'status',
        responseStatus: response.status,
      };
    }
    const deadlineMs = typeof args.deadlineMs === 'function' ? args.deadlineMs() : args.deadlineMs;
    const read = await readBoundedResponse(response, args.maxBytes, deadlineMs);
    if (!read.ok) {
      return {
        error:
          args.signal.aborted || read.kind === 'timeout'
            ? { status: 'timeout' }
            : read.kind === 'unavailable'
              ? UPSTREAM_UNAVAILABLE
              : { status: 'response_too_large' },
        ok: false,
        reason: 'read',
      };
    }
    if (args.signal.aborted) {
      return { error: { status: 'timeout' }, ok: false, reason: 'read' };
    }
    if (args.decodeJson) {
      try {
        const value = JSON.parse(DECODER.decode(read.bytes)) as unknown;
        return { ok: true, bytes: read.bytes, response, value };
      } catch {
        return { error: UPSTREAM_UNAVAILABLE, ok: false, reason: 'decode' };
      }
    }
    return { ok: true, bytes: read.bytes, response };
  } catch {
    return {
      error: args.signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
      ok: false,
      reason: 'transport',
    };
  }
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
      const result = await fetchUpstream({
        fetchImpl: args.fetchImpl,
        url: pprofUrl(args.job.service),
        method: 'POST',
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
        maxBytes: MAX_PPROF_UPSTREAM_BYTES,
        deadlineMs: args.deadlineMs,
        signal,
      });
      if (!result.ok) {
        return {
          error: result.error,
          ok: false,
          skippable: result.reason === 'status' && isSkippableWorkerError(result.error),
        };
      }
      let decoded: Awaited<ReturnType<typeof decodePprofProfile>>;
      try {
        decoded = await decodePprofProfile(
          result.bytes,
          args.job.kind,
          args.job.service,
          redactSensitive
        );
      } catch {
        return {
          error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
          ok: false,
          skippable: false,
        };
      }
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
    },
    args.outerSignal
  );
}

function encodeOkResponse<
  TResult extends InternalReadProxyPprofResult | InternalReadProxyTraceWaterfallResult,
>(result: TResult, schema: z.ZodType<TResult>): RouteExecutionOutput {
  const parsed = schema.safeParse(result);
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

function encodePprofOk(
  startedAt: number,
  profiles: readonly InternalReadProxyPprofProfile[]
): RouteExecutionOutput {
  const result: InternalReadProxyPprofResult = {
    status: 'ok',
    durationMs: Math.max(0, Date.now() - startedAt),
    rowCount: profiles.length,
    profiles,
  };
  return encodeOkResponse(result, InternalReadProxyPprofResultSchema);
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
  | { error: InternalReadProxyServiceError; invalidateMapping: boolean; ok: false };

type SentryProjectIdsOutcome =
  | { idsBySlug: ReadonlyMap<string, string>; ok: true }
  | { error: InternalReadProxyServiceError; ok: false };

function sentryProjectUrl(slug: string): URL {
  return new URL(
    `${SENTRY_API_BASE}/projects/${encodeURIComponent(SENTRY_ORG)}/${encodeURIComponent(slug)}/`
  );
}

type SentryProjectLookupOutcome =
  | { id: string; kind: 'found'; slug: string }
  | { kind: 'missing'; slug: string }
  | { kind: 'aborted' };

async function fetchSentryProjectIds(args: {
  allowedProjects: ReadonlySet<string>;
  deadlineMs: () => number;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  token: string;
}): Promise<SentryProjectIdsOutcome> {
  const slugs = [...args.allowedProjects].sort();
  if (slugs.length === 0) return { idsBySlug: new Map(), ok: true };
  if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(args.outerSignal.reason);
  args.outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  let fatalError: InternalReadProxyServiceError | undefined;
  const abortWithFatal = (error: InternalReadProxyServiceError): void => {
    fatalError ??= error;
    controller.abort();
  };
  try {
    const outcomes = await Promise.all(
      slugs.map(async (slug): Promise<SentryProjectLookupOutcome> => {
        if (fatalError !== undefined || controller.signal.aborted) return { kind: 'aborted' };
        const result = await fetchUpstream({
          fetchImpl: args.fetchImpl,
          url: sentryProjectUrl(slug),
          method: 'GET',
          headers: {
            Authorization: `Bearer ${args.token}`,
            'User-Agent': 'kilo-internal-read-proxy/1.0',
            Accept: 'application/json',
          },
          maxBytes: MAX_SENTRY_UPSTREAM_BYTES,
          deadlineMs: args.deadlineMs,
          signal: controller.signal,
          decodeJson: true,
        });
        if (fatalError !== undefined) return { kind: 'aborted' };
        if (!result.ok) {
          if (result.reason === 'status' && result.responseStatus === 404) {
            return { kind: 'missing', slug };
          }
          abortWithFatal(result.error);
          return { kind: 'aborted' };
        }
        const parsed = SentryProjectLookupSchema.safeParse(result.value);
        if (!parsed.success || parsed.data.slug !== slug) {
          abortWithFatal(UPSTREAM_UNAVAILABLE);
          return { kind: 'aborted' };
        }
        return { id: parsed.data.id, kind: 'found', slug };
      })
    );
    if (fatalError !== undefined) return { error: fatalError, ok: false };
    if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
    const idsBySlug = new Map<string, string>();
    for (const outcome of outcomes) {
      if (outcome.kind === 'found') idsBySlug.set(outcome.slug, outcome.id);
    }
    return { idsBySlug, ok: true };
  } finally {
    args.outerSignal.removeEventListener('abort', onOuterAbort);
  }
}

type SentryProjectIdCacheEntry = { expiresAt: number; id: string };

type SentryProjectIdFlight = {
  controller: AbortController;
  deadlineMs: number;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  generation: number;
  promise: Promise<SentryProjectIdsOutcome>;
  settled: boolean;
  startedAt: number;
  waiters: number;
};

type SentryProjectIdCacheArgs = {
  allowedProjects: ReadonlySet<string>;
  deadlineMs: number;
  fetchImpl: typeof fetch;
  outerSignal: AbortSignal;
  token: string;
};

/**
 * Bounded LRU + TTL cache for Sentry project slug-to-ID mappings, with generation-checked
 * single-flight refreshes so concurrent cache misses coalesce and late/aborted fetches cannot
 * repopulate invalidated entries.
 */
export class SentryProjectIdCache {
  private readonly entries = new Map<string, SentryProjectIdCacheEntry>();
  private readonly flights = new Map<string, SentryProjectIdFlight>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private generation = 0;

  constructor(options: { maxEntries?: number; now?: () => number; ttlMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? SENTRY_PROJECT_ID_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? SENTRY_PROJECT_ID_CACHE_MAX_ENTRIES;
  }

  invalidate(slug?: string): void {
    this.generation += 1;
    if (slug === undefined) {
      this.entries.clear();
    } else {
      this.entries.delete(slug);
    }
  }

  async resolve(args: SentryProjectIdCacheArgs): Promise<SentryProjectIdsOutcome> {
    const slugs = [...args.allowedProjects].sort();
    if (slugs.length === 0) return { idsBySlug: new Map(), ok: true };
    if (args.outerSignal.aborted) return { error: { status: 'timeout' }, ok: false };
    const cached = this.readCached(slugs);
    if (cached !== null) return { idsBySlug: cached, ok: true };
    const now = this.now();
    if (args.deadlineMs <= now + 1) return { error: { status: 'timeout' }, ok: false };
    const key = slugs.join('\u0000');
    let flight = this.flights.get(key);
    if (flight === undefined) {
      const created: SentryProjectIdFlight = {
        controller: new AbortController(),
        deadlineMs: Math.min(args.deadlineMs, now + SENTRY_TIMEOUT_MS),
        deadlineTimer: undefined,
        generation: this.generation,
        promise: Promise.resolve({ error: UPSTREAM_UNAVAILABLE, ok: false }),
        settled: false,
        startedAt: now,
        waiters: 0,
      };
      this.flights.set(key, created);
      this.armDeadlineTimer(created, key);
      created.promise = this.executeFlight(created, key, slugs, args);
      flight = created;
    } else {
      this.extendFlightDeadline(flight, key, args.deadlineMs);
    }
    return await this.awaitFlight(flight, key, args);
  }

  private capFlightDeadline(flight: SentryProjectIdFlight, deadlineMs: number): number {
    return Math.min(deadlineMs, flight.startedAt + SENTRY_TIMEOUT_MS);
  }

  private extendFlightDeadline(
    flight: SentryProjectIdFlight,
    key: string,
    deadlineMs: number
  ): void {
    const capped = this.capFlightDeadline(flight, deadlineMs);
    if (capped <= flight.deadlineMs) return;
    flight.deadlineMs = capped;
    this.armDeadlineTimer(flight, key);
  }

  private armDeadlineTimer(flight: SentryProjectIdFlight, key: string): void {
    if (flight.deadlineTimer !== undefined) {
      clearTimeout(flight.deadlineTimer);
      flight.deadlineTimer = undefined;
    }
    if (flight.settled || flight.controller.signal.aborted) return;
    const delayMs = Math.max(0, flight.deadlineMs - this.now());
    flight.deadlineTimer = setTimeout(() => {
      flight.deadlineTimer = undefined;
      if (flight.settled || flight.controller.signal.aborted) return;
      flight.controller.abort();
      if (this.flights.get(key) === flight) this.flights.delete(key);
    }, delayMs);
  }

  private clearDeadlineTimer(flight: SentryProjectIdFlight): void {
    if (flight.deadlineTimer === undefined) return;
    clearTimeout(flight.deadlineTimer);
    flight.deadlineTimer = undefined;
  }

  private async executeFlight(
    flight: SentryProjectIdFlight,
    key: string,
    slugs: readonly string[],
    args: SentryProjectIdCacheArgs
  ): Promise<SentryProjectIdsOutcome> {
    let outcome: SentryProjectIdsOutcome;
    try {
      outcome = await fetchSentryProjectIds({
        allowedProjects: args.allowedProjects,
        deadlineMs: () => flight.deadlineMs,
        fetchImpl: args.fetchImpl,
        outerSignal: flight.controller.signal,
        token: args.token,
      });
    } catch {
      outcome = {
        error: flight.controller.signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        ok: false,
      };
    }
    this.clearDeadlineTimer(flight);
    // A flight canceled because its last waiter left must not mutate cache state.
    if (!flight.controller.signal.aborted) {
      if (!outcome.ok) {
        this.invalidateSlugs(slugs);
      } else if (this.generation === flight.generation) {
        const now = this.now();
        let missing = false;
        for (const slug of slugs) {
          const id = outcome.idsBySlug.get(slug);
          if (id === undefined) {
            missing = true;
            this.entries.delete(slug);
          } else {
            this.setEntry(slug, id, now);
          }
        }
        if (missing) this.generation += 1;
      }
    }
    flight.settled = true;
    if (this.flights.get(key) === flight) this.flights.delete(key);
    return outcome;
  }

  private async awaitFlight(
    flight: SentryProjectIdFlight,
    key: string,
    args: SentryProjectIdCacheArgs
  ): Promise<SentryProjectIdsOutcome> {
    const outerSignal = args.outerSignal;
    flight.waiters += 1;
    return await new Promise<SentryProjectIdsOutcome>(resolve => {
      let finished = false;
      let waiterTimer: ReturnType<typeof setTimeout> | undefined;
      const leave = () => {
        if (finished) return false;
        finished = true;
        outerSignal.removeEventListener('abort', onAbort);
        if (waiterTimer !== undefined) {
          clearTimeout(waiterTimer);
          waiterTimer = undefined;
        }
        flight.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (flight.waiters === 0 && !flight.settled) {
          flight.controller.abort();
          this.clearDeadlineTimer(flight);
          if (this.flights.get(key) === flight) this.flights.delete(key);
        }
        resolve({ error: { status: 'timeout' }, ok: false });
      };
      if (outerSignal.aborted) {
        onAbort();
        return;
      }
      outerSignal.addEventListener('abort', onAbort, { once: true });
      waiterTimer = setTimeout(onAbort, Math.max(0, args.deadlineMs - this.now()));
      void flight.promise.then(outcome => {
        if (!leave()) return;
        resolve(outcome);
      });
    });
  }

  private readCached(slugs: readonly string[]): Map<string, string> | null {
    const now = this.now();
    const hits: { entry: SentryProjectIdCacheEntry; slug: string }[] = [];
    for (const slug of slugs) {
      const entry = this.entries.get(slug);
      if (entry === undefined || entry.expiresAt <= now) {
        if (entry !== undefined) this.entries.delete(slug);
        return null;
      }
      hits.push({ entry, slug });
    }
    const idsBySlug = new Map<string, string>();
    for (const { entry, slug } of hits) {
      idsBySlug.set(slug, entry.id);
      this.entries.delete(slug);
      this.entries.set(slug, entry);
    }
    return idsBySlug;
  }

  private setEntry(slug: string, id: string, now: number): void {
    this.entries.delete(slug);
    this.entries.set(slug, { expiresAt: now + this.ttlMs, id });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private invalidateSlugs(slugs: readonly string[]): void {
    this.generation += 1;
    for (const slug of slugs) this.entries.delete(slug);
  }
}

const sentryProjectIdCache = new SentryProjectIdCache();

export function invalidateSentryProjectIdCache(slug?: string): void {
  sentryProjectIdCache.invalidate(slug);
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
  if (timeoutMs <= 0) {
    return { error: { status: 'timeout' }, invalidateMapping: false, ok: false };
  }
  return await withTimeoutSignal(
    timeoutMs,
    async signal => {
      const result = await fetchUpstream({
        fetchImpl: args.fetchImpl,
        url: sentrySpansUrl({ end: args.end, projectId: args.projectId, start: args.start }),
        method: 'GET',
        headers: {
          Authorization: `Bearer ${args.token}`,
          'User-Agent': 'kilo-internal-read-proxy/1.0',
          Accept: 'application/json',
        },
        maxBytes: MAX_SENTRY_UPSTREAM_BYTES,
        deadlineMs: args.deadlineMs,
        signal,
        decodeJson: true,
      });
      if (!result.ok) {
        const { responseStatus } = result;
        return {
          error: result.error,
          invalidateMapping:
            result.reason === 'decode' ||
            (result.reason === 'status' &&
              (responseStatus === 400 || responseStatus === 404 || responseStatus === 410)),
          ok: false,
        };
      }
      return { ok: true, value: result.value };
    },
    args.outerSignal
  );
}

function encodeTraceWaterfallOk(
  startedAt: number,
  waterfall: InternalReadProxyTraceWaterfall
): RouteExecutionOutput {
  const result: InternalReadProxyTraceWaterfallResult = {
    status: 'ok',
    durationMs: Math.max(0, Date.now() - startedAt),
    rowCount: Math.min(waterfall.traces.length, PERF_PROFILE_MAX_TRACE_RECORDS),
    traces: waterfall.traces,
  };
  return encodeOkResponse(result, InternalReadProxyTraceWaterfallResultSchema);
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
      const resolved = await sentryProjectIdCache.resolve({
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
          return encodeRouteOutput({ status: 'not_found' }, MAX_RESPONSE_BYTES);
        }
        projectIds.push(id);
      }
      const outcomes = await Promise.all(
        projects.map(async (slug, index) => ({
          outcome: await fetchSentrySpans({
            deadlineMs,
            end,
            fetchImpl,
            outerSignal: signal,
            projectId: projectIds[index] ?? '',
            start,
            token,
          }),
          slug,
        }))
      );
      const payloads: unknown[] = [];
      let firstError: InternalReadProxyServiceError | undefined;
      for (const { outcome, slug } of outcomes) {
        if (!outcome.ok) {
          if (outcome.invalidateMapping) invalidateSentryProjectIdCache(slug);
          firstError ??= outcome.error;
          continue;
        }
        payloads.push(outcome.value);
      }
      if (firstError !== undefined) return encodeRouteOutput(firstError, MAX_RESPONSE_BYTES);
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
