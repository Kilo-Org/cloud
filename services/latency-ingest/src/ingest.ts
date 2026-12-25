import {
  APP_PLATFORM_HEADER,
  APP_VERSION_HEADER,
  APP_VERSION_MAX_LENGTH,
  isAppVersion,
  isKnownPlatform,
  isVersionBelow,
} from '@kilocode/app-shared/app-version';
import {
  LATENCY_INGEST_PATH,
  LatencyBatchSchema,
  MAX_BATCH_SAMPLES,
  MAX_PAYLOAD_BYTES,
} from '@kilocode/app-shared/observability';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { readBoundedBody } from '@kilocode/worker-utils';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';
import {
  createUtsUserGate,
  LATENCY_INGEST_AUDIENCE,
  LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
  userBearerFamily,
  type UserBearerEnv,
} from '@kilocode/worker-uts-auth';
import { LatencyIngestSecretConfigError } from './secrets.js';
export { MAX_BATCH_SAMPLES, MAX_PAYLOAD_BYTES } from '@kilocode/app-shared/observability';

/**
 * Reject a version header longer than this. Store builds report versions such
 * as `1.0.13`, so the cap only bounds the shape of the caller-supplied value
 * and cannot reject a real build.
 */
export const MAX_VERSION_LENGTH = APP_VERSION_MAX_LENGTH;

/** Recorded when the platform header is absent or not a known platform. */
const UNKNOWN_PLATFORM = 'unknown';

/** Prefix of the limiter key, so the edge-client bucket is never confusable. */
const CLIENT_KEY_PREFIX = 'client:';

/**
 * Route value for a request that did not match `LATENCY_INGEST_PATH`. The duration
 * line logs this fixed value rather than the requested pathname, because an
 * unauthenticated caller controls the pathname and would otherwise place
 * arbitrary text in the line.
 */
const UNMATCHED_ROUTE = 'unmatched';

/**
 * The one user route: one telemetry batch. The token is a session-bound UTS access token; a
 * legacy Kilo JWT is verified against the account's signing secret, exactly as the API routes do.
 */
const latencyUserGate = createUtsUserGate({
  audience: LATENCY_INGEST_AUDIENCE,
  routes: {
    telemetryWrite: {
      scope: LATENCY_INGEST_TELEMETRY_WRITE_SCOPE,
      requiresSession: true,
      org: 'optional',
    },
  },
});

export type LatencyRateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

export type LatencyIngestDeps = UserBearerEnv & {
  rateLimiter: LatencyRateLimiter;
  minAppVersion: string;
  log(line: Record<string, unknown>): void;
  /** The account signing secret, from the STS bundle (or local `.dev.vars`). */
  readNextAuthSecret(): Promise<string | undefined>;
  /** The request's own lifetime, for the verifier's feed scheduling. */
  waitUntil(promise: Promise<unknown>): void;
};

/**
 * The caller dimensions this handler logs once per request. Both come from
 * request headers, so each is bounded before it reaches a log line: `platform`
 * is a fixed value and `version` passed the pattern, the length cap, and the
 * minimum-version check.
 */
type ClientDimensions = {
  platform: 'ios' | 'android' | 'unknown';
  version: string;
};

/** Result of the routed handler: the response plus the dimensions to log. */
type RouteResult = {
  response: Response;
  /** Null until the request has passed the version check. */
  dimensions: ClientDimensions | null;
};

type LatencyIngestOutcome =
  | 'ok'
  | 'not_found'
  | 'unauthorized'
  | 'version_rejected'
  | 'rate_limited'
  | 'payload_too_large'
  | 'invalid_body'
  | 'auth_unavailable'
  | 'internal_error';

const OUTCOME_BY_STATUS: Record<number, LatencyIngestOutcome> = {
  204: 'ok',
  400: 'invalid_body',
  401: 'unauthorized',
  403: 'version_rejected',
  404: 'not_found',
  413: 'payload_too_large',
  429: 'rate_limited',
  503: 'auth_unavailable',
};

/**
 * Emit exactly one duration line per request, so a production 504 on
 * `/v1/latency` is attributable. This handler performs no upstream I/O, so its
 * 504 can only come from the Cloudflare runtime; the line is the server-side
 * timing that the next production pull compares against the gateway budget.
 * `route` is one of two fixed values — the served route, or `unmatched` — never
 * the requested pathname or query string. `platform` and `version` are the
 * request's client dimensions, logged here once per request: `platform` is a
 * fixed value and `version` has already passed the version check. Both stay
 * null until that check passes.
 */
function logIngestDuration(
  deps: LatencyIngestDeps,
  url: URL,
  request: Request,
  status: number,
  startedAt: number,
  dimensions: ClientDimensions | null
): void {
  deps.log({
    route: url.pathname === LATENCY_INGEST_PATH ? LATENCY_INGEST_PATH : UNMATCHED_ROUTE,
    method: request.method,
    status,
    durationMs: Date.now() - startedAt,
    outcome: OUTCOME_BY_STATUS[status] ?? 'internal_error',
    platform: dimensions?.platform ?? null,
    version: dimensions?.version ?? null,
  });
}

function errorResponse(status: number): Response {
  return new Response(null, { status });
}

/**
 * The trusted dimension for the rate limiter. Cloudflare sets
 * `cf-connecting-ip` at the edge and overwrites any caller-supplied value, so
 * a caller cannot mint a new limiter bucket by rotating a header the way it
 * can rotate an unverified bearer. The header is absent only on a local
 * request, where every caller shares the one fallback bucket.
 */
function clientKey(request: Request): string {
  return `${CLIENT_KEY_PREFIX}${request.headers.get('cf-connecting-ip') ?? 'unknown'}`;
}

/**
 * Attribute a failed legacy signing-secret read with bounded fields only: the secret
 * name, the error class, and for a typed STS refusal its reason, retryability, and
 * code. Raw error messages and secret values never reach the log.
 */
function logSecretReadError(deps: LatencyIngestDeps, error: unknown): void {
  if (error instanceof SecretUnavailableError) {
    deps.log({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: 'SecretUnavailableError',
      secretReason: error.reason,
      retryable: error.retryable,
      errorCode: error.code,
    });
    return;
  }
  if (error instanceof LatencyIngestSecretConfigError) {
    deps.log({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: 'LatencyIngestSecretConfigError',
      secretReason: error.reason,
    });
    return;
  }
  deps.log({
    type: 'secret_read_error',
    secret: 'NEXTAUTH_SECRET',
    errorClass: boundedErrorClass(error),
  });
}

/**
 * Classify an unexpected error from a fixed set of labels. `Error.name` is mutable
 * and may carry arbitrary text (including a secret), so never copy it into a log.
 */
function boundedErrorClass(error: unknown): string {
  if (error instanceof AggregateError) return 'AggregateError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof ReferenceError) return 'ReferenceError';
  if (error instanceof URIError) return 'URIError';
  if (error instanceof EvalError) return 'EvalError';
  if (error instanceof Error) return 'Error';
  return typeof error;
}

/**
 * Verify the bearer before any telemetry is read. A UTS access token is verified against the
 * revocation feed; a legacy Kilo JWT against the account signing secret, with the mode that has
 * always admitted an audience-less legacy token. Neither family falls back into the other.
 * `503` means the check could not run, so the client may retry; every other refusal is a plain
 * `401`.
 */
async function authenticateBearer(
  request: Request,
  deps: LatencyIngestDeps
): Promise<number | null> {
  const token = extractBearerToken(request.headers.get('authorization'));
  if (token === null) return 401;
  if (userBearerFamily(token) === 'uts') {
    const decision = await latencyUserGate.decide(token, deps, 'telemetryWrite', promise =>
      deps.waitUntil(promise)
    );
    if (decision.kind === 'uts') return null;
    if (decision.kind === 'refused') {
      const status = decision.response.status;
      return status === 503 ? 503 : 401;
    }
    return 401;
  }
  let secret: string | undefined;
  try {
    secret = await deps.readNextAuthSecret();
  } catch (error) {
    logSecretReadError(deps, error);
    return 503;
  }
  if (secret === undefined || secret.length === 0) {
    deps.log({
      type: 'secret_read_error',
      secret: 'NEXTAUTH_SECRET',
      errorClass: secret === undefined ? 'MissingSecret' : 'EmptySecret',
    });
    return 503;
  }
  try {
    await verifyKiloTokenForResource(token, secret, {
      audience: KILO_API_AUDIENCE,
      mode: 'allow-legacy',
    });
    return null;
  } catch {
    return 401;
  }
}

export async function handleLatencyIngest(
  request: Request,
  deps: LatencyIngestDeps
): Promise<Response> {
  const url = new URL(request.url);
  const startedAt = Date.now();
  try {
    const { response, dimensions } = await routeLatencyIngest(request, url, deps);
    logIngestDuration(deps, url, request, response.status, startedAt, dimensions);
    return response;
  } catch (err) {
    // A rejected dependency (e.g. the rate-limiter binding) escapes as a
    // Worker 500; still emit the one line so the request stays attributable.
    logIngestDuration(deps, url, request, 500, startedAt, null);
    throw err;
  }
}

async function routeLatencyIngest(
  request: Request,
  url: URL,
  deps: LatencyIngestDeps
): Promise<RouteResult> {
  if (request.method !== 'POST' || url.pathname !== LATENCY_INGEST_PATH) {
    return { response: errorResponse(404), dimensions: null };
  }

  // The trusted edge-IP bound runs before any credential, feed or secret read, so an
  // unauthenticated flood costs one limiter call and no verifier work.
  const { success } = await deps.rateLimiter.limit({ key: clientKey(request) });
  if (!success) {
    return { response: errorResponse(429), dimensions: null };
  }

  const authFailure = await authenticateBearer(request, deps);
  if (authFailure !== null) {
    return { response: errorResponse(authFailure), dimensions: null };
  }

  const version = request.headers.get(APP_VERSION_HEADER);
  if (
    !version ||
    version.length > MAX_VERSION_LENGTH ||
    !isAppVersion(version) ||
    isVersionBelow(version, deps.minAppVersion)
  ) {
    return { response: errorResponse(403), dimensions: null };
  }

  const platformHeader = request.headers.get(APP_PLATFORM_HEADER);
  const dimensions: ClientDimensions = {
    platform: isKnownPlatform(platformHeader) ? platformHeader : UNKNOWN_PLATFORM,
    version,
  };

  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null && Number(declaredLength) > MAX_PAYLOAD_BYTES) {
    return { response: errorResponse(413), dimensions };
  }

  let rawBody: string;
  if (request.body === null) {
    rawBody = '';
  } else {
    const read = await readBoundedBody(request.body, MAX_PAYLOAD_BYTES);
    if (!read.ok) {
      return { response: errorResponse(413), dimensions };
    }
    rawBody = new TextDecoder().decode(read.bytes);
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { response: errorResponse(400), dimensions };
  }

  const parsed = LatencyBatchSchema.safeParse(body);
  if (!parsed.success) {
    return { response: errorResponse(400), dimensions };
  }

  const samples = parsed.data.samples;
  if (samples.length > MAX_BATCH_SAMPLES) {
    return { response: errorResponse(413), dimensions };
  }

  const batchSize = samples.length;

  for (const sample of samples) {
    deps.log({
      type: 'client_latency',
      client: 'mobile',
      requestId: sample.requestId,
      procedures: sample.procedures,
      batchSize,
      ttfbMs: sample.ttfbMs,
      totalMs: sample.totalMs,
      status: sample.status,
      ok: sample.ok,
    });
  }

  return { response: new Response(null, { status: 204 }), dimensions };
}
