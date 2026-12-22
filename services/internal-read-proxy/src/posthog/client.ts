import type {
  InternalReadProxyPosthogResult,
  InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import type { z } from 'zod';
import type { Env } from '../env';
import {
  compactRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
  type RouteOkResult,
  type WaitUntil,
} from '../routes';
import {
  UPSTREAM_UNAVAILABLE,
  mapUpstreamStatus,
  readBoundedResponse,
  readRequiredProxySecret,
} from '../upstream';

/** Server-pinned PostHog host and project; callers never choose either. */
export const POSTHOG_API_BASE = 'https://us.posthog.com';
export const POSTHOG_PROJECT_ID = '141915';
const POSTHOG_MAX_BYTES = 2 * 1024 * 1024;
const POSTHOG_TIMEOUT_MS = 15_000;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

export type PosthogRequest = {
  /** Path segments below `/api/projects/<project>/`; each is URI-encoded. */
  segments: readonly string[];
  query?: Readonly<Record<string, string | number | undefined>>;
};

export type PosthogFetchResult<Payload> =
  | { ok: true; data: Payload }
  | { ok: false; error: InternalReadProxyServiceError };

export type PosthogSession = {
  fetchProjected<Payload>(
    request: PosthogRequest,
    projection: z.ZodType<Payload>
  ): Promise<PosthogFetchResult<Payload>>;
  elapsedMs(): number;
};

/** Builds the ok result from the projected payload; `rowCount` is audit-only metadata. */
export type PosthogBuildResult<Payload> = (
  data: Payload,
  durationMs: number
) => { result: Extract<InternalReadProxyPosthogResult, { status: 'ok' }>; rowCount?: number };

type PosthogRunOutcome =
  | { result: Extract<InternalReadProxyPosthogResult, { status: 'ok' }>; rowCount?: number }
  | { error: InternalReadProxyServiceError };

export function posthogUrl(request: PosthogRequest): URL {
  const path = [
    'api',
    'projects',
    POSTHOG_PROJECT_ID,
    ...request.segments.map(segment => encodeURIComponent(segment)),
  ].join('/');
  const url = new URL(`${POSTHOG_API_BASE}/${path}/`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  return url;
}

function createSession(
  fetchImpl: typeof fetch,
  token: string,
  signal: AbortSignal,
  deadlineAt: number,
  startedAt: number
): PosthogSession {
  return {
    async fetchProjected<Payload>(
      request: PosthogRequest,
      projection: z.ZodType<Payload>
    ): Promise<PosthogFetchResult<Payload>> {
      let response: Response;
      try {
        response = await fetchImpl(posthogUrl(request), {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${token}`,
            'User-Agent': 'kilo-internal-read-proxy/1.0',
            Accept: 'application/json',
          },
          signal,
        });
      } catch {
        return {
          ok: false,
          error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
        };
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return {
          ok: false,
          error: mapUpstreamStatus(response.status, response.headers.get('Retry-After')),
        };
      }
      const read = await readBoundedResponse(response, POSTHOG_MAX_BYTES, deadlineAt);
      if (!read.ok) {
        if (read.kind === 'unavailable') {
          return {
            ok: false,
            error: signal.aborted ? { status: 'timeout' } : UPSTREAM_UNAVAILABLE,
          };
        }
        return { ok: false, error: { status: read.kind } };
      }
      let value: unknown;
      try {
        value = JSON.parse(decoder.decode(read.bytes));
      } catch {
        return { ok: false, error: UPSTREAM_UNAVAILABLE };
      }
      const parsed = projection.safeParse(value);
      if (!parsed.success) return { ok: false, error: UPSTREAM_UNAVAILABLE };
      return { ok: true, data: parsed.data };
    },
    elapsedMs: () => Math.max(0, Date.now() - startedAt),
  };
}

export async function withPosthogSession(
  env: Env,
  deps: RouteDeps,
  waitUntil: WaitUntil,
  run: (session: PosthogSession) => Promise<PosthogRunOutcome>
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  const secret = await readRequiredProxySecret(env, 'IRP_POSTHOG_READ_TOKEN', { waitUntil });
  if (!secret.ok) return secret.refusal;
  const token = secret.value;
  const fetchImpl = deps.fetch ?? fetch;
  return async ({ hardDeadlineMs }) => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(POSTHOG_TIMEOUT_MS, hardDeadlineMs - startedAt - 1);
    if (timeoutMs <= 0) return encodeRouteOutput({ status: 'timeout' }, POSTHOG_MAX_BYTES);
    const deadlineAt = startedAt + timeoutMs;
    return await withTimeoutSignal(timeoutMs, async signal => {
      const session = createSession(fetchImpl, token, signal, deadlineAt, startedAt);
      const outcome = await run(session);
      if ('error' in outcome) return refuse(outcome.error);
      const encodedBody = encoder.encode(JSON.stringify(outcome.result));
      if (encodedBody.byteLength > POSTHOG_MAX_BYTES) {
        return refuse({ status: 'response_too_large' });
      }
      const metadata: RouteOkResult = {
        status: 'ok',
        durationMs: outcome.result.durationMs,
        rowCount: outcome.rowCount,
      };
      return compactRouteOutput(metadata, encodedBody);
    });
  };
}

export async function connectPosthog<Payload>(
  env: Env,
  deps: RouteDeps,
  waitUntil: WaitUntil,
  request: PosthogRequest,
  projection: z.ZodType<Payload>,
  buildResult: PosthogBuildResult<Payload>
): Promise<RouteExecutor | InternalReadProxyServiceError> {
  return withPosthogSession(env, deps, waitUntil, async session => {
    const fetched = await session.fetchProjected(request, projection);
    if (!fetched.ok) return { error: fetched.error };
    const built = buildResult(fetched.data, session.elapsedMs());
    return { result: built.result, rowCount: built.rowCount };
  });
}

function refuse(error: InternalReadProxyServiceError): RouteExecutionOutput {
  return encodeRouteOutput(error, POSTHOG_MAX_BYTES);
}
