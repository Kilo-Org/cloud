import type {
  InternalReadProxyPosthogResult,
  InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { z } from 'zod';
import type { Env } from '../env';
import {
  encodeProjectedRouteOutput,
  encodeRouteOutput,
  type RouteDeps,
  type RouteExecutor,
  type WaitUntil,
} from '../routes';
import {
  fetchBoundedJson,
  fetchBoundedUpstreamWithTimeout,
  readRequiredProxySecret,
} from '../upstream';

/** Server-pinned PostHog host and project; callers never choose either. */
export const POSTHOG_API_BASE = 'https://us.posthog.com';
export const POSTHOG_PROJECT_ID = '141915';
const POSTHOG_MAX_BYTES = 2 * 1024 * 1024;
const POSTHOG_TIMEOUT_MS = 15_000;

export type PosthogRequest = {
  /** Path segments below `/api/projects/<project>/`; each is URI-encoded. */
  segments: readonly string[];
  query?: Readonly<Record<string, string | number | undefined>>;
};

export type PosthogFetchResult<Payload> =
  | { ok: true; data: Payload }
  | { ok: false; error: InternalReadProxyServiceError };

export type PosthogSession = {
  readonly signal: AbortSignal;
  fetchProjected<Payload>(
    request: PosthogRequest,
    projection: z.ZodType<Payload>,
    signal?: AbortSignal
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
    signal,
    async fetchProjected<Payload>(
      request: PosthogRequest,
      projection: z.ZodType<Payload>,
      signalOverride?: AbortSignal
    ): Promise<PosthogFetchResult<Payload>> {
      return await fetchBoundedJson(
        {
          fetchImpl,
          url: posthogUrl(request),
          init: {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              'User-Agent': 'kilo-internal-read-proxy/1.0',
              Accept: 'application/json',
            },
          },
          signal: signalOverride ?? signal,
          maxBytes: POSTHOG_MAX_BYTES,
          deadlineMs: deadlineAt,
        },
        value => {
          const parsed = projection.safeParse(value);
          return parsed.success ? parsed.data : null;
        }
      );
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
  return async ({ hardDeadlineMs }) =>
    await fetchBoundedUpstreamWithTimeout({
      timeoutMs: POSTHOG_TIMEOUT_MS,
      hardDeadlineMs,
      timeoutValue: () => encodeRouteOutput({ status: 'timeout' }, POSTHOG_MAX_BYTES),
      run: async ({ signal, deadlineMs, startedAtMs }) => {
        const session = createSession(fetchImpl, token, signal, deadlineMs, startedAtMs);
        const outcome = await run(session);
        if ('error' in outcome) {
          return encodeRouteOutput(outcome.error, POSTHOG_MAX_BYTES);
        }
        return encodeProjectedRouteOutput(outcome.result, outcome.rowCount, POSTHOG_MAX_BYTES);
      },
    });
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
