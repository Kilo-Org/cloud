/**
 * Shared request-timing primitives for the tRPC and REST surfaces.
 *
 * Pure module: no `server-only`, no database. The tRPC timing middleware and
 * the REST route wrapper both build their structured log line here, so the two
 * surfaces carry the same client dimensions and join on `requestId`.
 *
 * Each dimension comes from a request header, so `readClientDimensions` bounds
 * and validates every one of them before it reaches the log line: a known value
 * passes, an unrecognized non-empty value is recorded as `'other'`, and a
 * version or request id outside the accepted shape is left out. The sample
 * rate is deployment configuration.
 */

import {
  APP_CLIENT_HEADER,
  APP_PLATFORM_HEADER,
  APP_VERSION_HEADER,
  KNOWN_PLATFORMS,
  MOBILE_CLIENT,
  isAppVersion,
  isMobileClient,
  type AppHeaderList,
} from '@kilocode/web-shared/lib/app-headers';

export type ClientDimensions = {
  client: string | null;
  platform: string | null;
  version: string | null;
  requestId: string | null;
};

/** The dimensions logged when no headers are available or reading them fails. */
const EMPTY_CLIENT_DIMENSIONS: ClientDimensions = {
  client: null,
  platform: null,
  version: null,
  requestId: null,
};

const DEFAULT_SAMPLE_RATE = 0.01;

/**
 * Client values the first-party apps send. A non-empty value outside the list
 * is recorded as `'other'`.
 */
const KNOWN_CLIENTS = [MOBILE_CLIENT, 'web', 'extension'] as const;
const OTHER = 'other';

/**
 * Timing-only bound on the logged version: a log line stays readable, where the
 * minimum-version gate has no length limit of its own.
 */
const VERSION_MAX_LENGTH = 32;

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

function readAllowlisted(
  raw: string | null | undefined,
  allowlist: readonly string[]
): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  return allowlist.includes(raw) ? raw : OTHER;
}

/** Header names the app already sends on every request. */
export function readClientDimensions(headersList?: AppHeaderList | null): ClientDimensions {
  const version = headersList?.get(APP_VERSION_HEADER) ?? null;
  const requestId = headersList?.get('x-kilo-request-id') ?? null;
  return {
    client: readAllowlisted(headersList?.get(APP_CLIENT_HEADER), KNOWN_CLIENTS),
    platform: readAllowlisted(headersList?.get(APP_PLATFORM_HEADER), KNOWN_PLATFORMS),
    version:
      version !== null && version.length <= VERSION_MAX_LENGTH && isAppVersion(version)
        ? version
        : null,
    requestId: requestId !== null && REQUEST_ID_PATTERN.test(requestId) ? requestId : null,
  };
}

/** The mobile-client test, on the already-extracted client dimension. */
export function isMobileDimensions(client: string | null | undefined): boolean {
  return isMobileClient(client);
}

const TRPC_ERROR_CODE_STATUS: Readonly<Record<string, number>> = {
  PARSE_ERROR: 400,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_SUPPORTED: 405,
  TIMEOUT: 408,
  CONFLICT: 409,
  PRECONDITION_FAILED: 412,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE_CONTENT: 422,
  TOO_MANY_REQUESTS: 429,
  CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_SERVER_ERROR: 500,
  NOT_IMPLEMENTED: 501,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504,
};

const REASON_PATTERN = /^[a-z0-9_.:-]{1,64}$/;

/** A bounded slug only: never a raw error message, stack, or PII. */
export function normalizeTimingReason(raw: unknown): string | undefined {
  return typeof raw === 'string' && REASON_PATTERN.test(raw) ? raw : undefined;
}

export type TimingErrorInfo = { code?: string; status?: number; reason?: string };

/**
 * Extract bounded classification fields from a tRPC error without ever reading
 * its `message`. `code` must be a known tRPC enum, `status` a valid HTTP
 * status (`data.httpStatus` wins over the code mapping), and `reason` a slug
 * from the error's structured `data.reason` / `reason` fields. A server-side
 * `TRPCError` carries structured context on `cause` instead of `data`, so a
 * plain-object cause's own `reason` applies too (including one nested under a
 * plain-object `failure`) — but never its status: a wrapped upstream error's
 * status is not the status tRPC returned, so `status` derives only from
 * `data.httpStatus`, the error's own `httpStatus`, or the tRPC code mapping.
 */
export function extractTimingError(error: unknown): TimingErrorInfo {
  if (error === null || typeof error !== 'object') return {};
  const record: Record<string, unknown> = { ...error };
  const data: Record<string, unknown> =
    record.data !== null && typeof record.data === 'object' ? { ...record.data } : {};
  const cause: Record<string, unknown> =
    record.cause !== null && typeof record.cause === 'object' ? { ...record.cause } : {};
  const failure: Record<string, unknown> =
    cause.failure !== null && typeof cause.failure === 'object'
      ? { ...cause.failure }
      : record.failure !== null && typeof record.failure === 'object'
        ? { ...record.failure }
        : {};
  const rawCode = typeof record.code === 'string' ? record.code : data.code;
  const code =
    typeof rawCode === 'string' && Object.hasOwn(TRPC_ERROR_CODE_STATUS, rawCode)
      ? rawCode
      : undefined;
  const rawStatus = data.httpStatus ?? record.httpStatus;
  const status =
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
      ? rawStatus
      : code !== undefined
        ? TRPC_ERROR_CODE_STATUS[code]
        : undefined;
  const reason = normalizeTimingReason(
    data.reason ?? record.reason ?? cause.reason ?? failure.reason
  );
  return {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function isTimingFailure({ ok, status }: { ok?: boolean; status?: number }): boolean {
  return ok === false || (status !== undefined && status >= 400);
}

/**
 * Effective rate for one line: failures use `TRPC_TIMING_FAILURE_SAMPLE_RATE`
 * (default 1, so every failure logs unless ops dial it down during an abusive
 * 401/429 spike), mobile successes are always 1, and every other success uses
 * the configured success rate.
 */
export function timingSampleRate({
  client,
  ok,
  status,
}: {
  client: string | null | undefined;
  ok?: boolean;
  status?: number;
}): number {
  if (isTimingFailure({ ok, status })) return readFailureSampleRate();
  if (isMobileDimensions(client)) return 1;
  return readSampleRate();
}

/**
 * Mobile successes and (by default) every failure are always logged (100%);
 * ops can throttle failures with `TRPC_TIMING_FAILURE_SAMPLE_RATE`, and every
 * other client is sampled at `TRPC_TIMING_SAMPLE_RATE` (default `0.01`). A
 * malformed value falls back to that knob's default. The env vars are read per
 * call so tests can set them.
 */
export function shouldLogTiming({
  client,
  ok,
  status,
}: {
  client: string | null | undefined;
  ok?: boolean;
  status?: number;
}): boolean {
  if (isTimingFailure({ ok, status })) return Math.random() < readFailureSampleRate();
  if (isMobileDimensions(client)) return true;
  return Math.random() < readSampleRate();
}

function readSampleRate(): number {
  const raw = process.env.TRPC_TIMING_SAMPLE_RATE;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SAMPLE_RATE;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return DEFAULT_SAMPLE_RATE;
  return parsed;
}

function readFailureSampleRate(): number {
  const raw = process.env.TRPC_TIMING_FAILURE_SAMPLE_RATE;
  if (raw === undefined || raw.trim() === '') return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(1, Math.max(0, parsed));
}

export type TimingSurface = 'trpc' | 'rest';

export type TimingLineInput = {
  surface: TimingSurface;
  path?: string;
  route?: string;
  procedureType?: string;
  method?: string;
  durationMs: number;
  ok: boolean;
  userId?: string | null;
  dimensions: ClientDimensions;
  status?: number;
  code?: string;
  reason?: string;
  sampleRate?: number;
  deploymentId?: string;
};

export type TimingLine = {
  type: 'trpc_timing' | 'api_timing';
  surface: TimingSurface;
  durationMs: number;
  ok: boolean;
  sampleRate: number;
  path?: string;
  route?: string;
  procedureType?: string;
  method?: string;
  userId?: string;
  status?: number;
  code?: string;
  reason?: string;
  deploymentId?: string;
} & ClientDimensions;

/**
 * Build the object that gets `JSON.stringify`-ed to the structured log line.
 * `userId` is included only on a mobile line, so a sampled non-mobile line
 * never carries it.
 */
export function buildTimingLine(input: TimingLineInput): TimingLine {
  const {
    surface,
    path,
    route,
    procedureType,
    method,
    durationMs,
    ok,
    userId,
    dimensions,
    status,
    code,
    reason,
    sampleRate,
    deploymentId,
  } = input;
  const validCode =
    code !== undefined && Object.hasOwn(TRPC_ERROR_CODE_STATUS, code) ? code : undefined;
  const validStatus =
    status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : validCode !== undefined
        ? TRPC_ERROR_CODE_STATUS[validCode]
        : undefined;
  const envDeploymentId = process.env.VERCEL_DEPLOYMENT_ID;
  const resolvedDeploymentId = deploymentId ?? (envDeploymentId ? envDeploymentId : undefined);
  const line: TimingLine = {
    type: surface === 'rest' ? 'api_timing' : 'trpc_timing',
    surface,
    durationMs,
    ok,
    sampleRate:
      sampleRate ?? timingSampleRate({ client: dimensions.client, ok, status: validStatus }),
    client: dimensions.client,
    platform: dimensions.platform,
    version: dimensions.version,
    requestId: dimensions.requestId,
  };
  if (path !== undefined) line.path = path;
  if (route !== undefined) line.route = route;
  if (procedureType !== undefined) line.procedureType = procedureType;
  if (method !== undefined) line.method = method;
  if (validStatus !== undefined) line.status = validStatus;
  if (validCode !== undefined) line.code = validCode;
  const validReason = normalizeTimingReason(reason);
  if (validReason !== undefined) line.reason = validReason;
  if (resolvedDeploymentId !== undefined && resolvedDeploymentId.length <= 128) {
    line.deploymentId = resolvedDeploymentId;
  }
  if (isMobileDimensions(dimensions.client) && userId != null) line.userId = userId;
  return line;
}

/**
 * A Next route handler. `ctx` is optional because the wrapper is also called
 * without one: dynamic routes receive it, while route helpers and tests invoke
 * a handler with the request alone.
 */
export type RestRouteHandler<Ctx> = (request: Request, ctx?: Ctx) => Promise<Response> | Response;

/**
 * The wrapped handler. It always returns a promise: the wrapper awaits the
 * handler, so callers can chain `.then`/`.catch` as they did before wrapping.
 */
export type TimedRestRouteHandler<Ctx> = (request: Request, ctx?: Ctx) => Promise<Response>;

/**
 * The pattern with its dynamic segments removed: everything from the first
 * `[...path]`/`[param]` segment onwards is dropped. An alias route that
 * re-exports an already wrapped handler then has a pathname outside the inner
 * pattern's prefix, so it does not emit a second line.
 */
function staticPrefix(pattern: string): string {
  const staticSegments: string[] = [];
  for (const segment of pattern.split('/')) {
    if (segment.startsWith('[') && segment.endsWith(']')) break;
    staticSegments.push(segment);
  }
  return staticSegments.join('/');
}

/**
 * Wrap a Next route handler so it emits one `api_timing` line per in-prefix
 * call, even when the handler throws (the line is emitted in `finally` and the
 * error is re-thrown). `(request, ctx)` is forwarded untouched, and neither a
 * malformed header nor a throwing `console.log` can escape into the request
 * path.
 */
export function withRestTiming<Ctx>(
  pattern: string,
  handler: RestRouteHandler<Ctx>
): TimedRestRouteHandler<Ctx> {
  const prefix = staticPrefix(pattern);
  return async (request, ctx) => {
    let pathname = '';
    try {
      pathname = new URL(request.url).pathname;
    } catch {
      pathname = '';
    }
    if (!pathname.startsWith(prefix)) {
      return handler(request, ctx);
    }

    const start = performance.now();
    let status = 500;
    try {
      const response = await handler(request, ctx);
      status = response.status;
      return response;
    } finally {
      logRestTiming(pattern, request, Math.round(performance.now() - start), status);
    }
  };
}

function logRestTiming(
  pattern: string,
  request: Request,
  durationMs: number,
  status: number
): void {
  try {
    let dimensions: ClientDimensions;
    try {
      dimensions = readClientDimensions(request.headers);
    } catch {
      dimensions = EMPTY_CLIENT_DIMENSIONS;
    }
    if (!shouldLogTiming({ client: dimensions.client, status })) return;
    console.log(
      JSON.stringify(
        buildTimingLine({
          surface: 'rest',
          route: pattern,
          method: request.method,
          durationMs,
          ok: status < 500,
          status,
          dimensions,
        })
      )
    );
  } catch {
    // Logging must never throw into the request path.
  }
}
