/**
 * Server-side PostHog analytics for the kilo-MCP worker.
 *
 * Transport mirrors the repository's Cloudflare-Worker PostHog convention: a
 * direct `fetch` to the capture API with a 5s `AbortSignal.timeout`, no SDK and
 * no dependency (see services/kiloclaw/src/lib/posthog.ts and
 * services/security-auto-analysis/src/posthog.ts). Captures are scheduled
 * through `ExecutionContext.waitUntil` so they never block an MCP response,
 * and every public call is wrapped so analytics can never throw.
 *
 * Privacy: the builders accept identifiers, counts, durations, and error
 * classes only. Raw query text is reduced to a token count and a length bucket
 * by `queryShape`. Authenticated events carry `userId` and (when present)
 * `organizationId`; anonymous events set `$process_person_profile: false` so
 * PostHog creates no person row. No message content, prompt, token, cookie, or
 * credential is ever emitted.
 */
import { tokenize } from './search';
import { JSON_RPC_ERROR_CODES, JsonRpcFailure } from './types';

const POSTHOG_CAPTURE_URL = 'https://us.i.posthog.com/i/v0/e/';
const POSTHOG_TIMEOUT_MS = 5_000;

/** distinct_id for events emitted without an authenticated identity. */
export const ANONYMOUS_DISTINCT_ID = 'kilo-mcp-anonymous';

/** The authenticated caller an event is bound to. */
export type AnalyticsIdentity = {
  kiloUserId: string;
  organizationId: string | null;
};

/** A pure, pre-transport analytics event. */
export type McpAnalyticsEvent = {
  event: string;
  identity: AnalyticsIdentity | null;
  properties: Record<string, unknown>;
};

/** Error classes `classifyToolError` can return. */
export type ToolErrorClass =
  | 'auth_failure'
  | 'unknown_path'
  | 'schema_invalid'
  | 'invalid_params'
  | 'unknown_tool'
  | 'upstream_unreachable'
  | 'upstream_unreachable_ambiguous'
  | 'upstream_error'
  | 'internal_error'
  | 'unknown';

/** Reasons a call is rejected before a tool result is produced. */
export type CallRejectedReason =
  | 'auth_failure'
  | 'unknown_path'
  | 'schema_invalid'
  | 'invalid_params';

/** Query length bucket; carries no user text. */
export type QueryCharBucket = '0' | '1-16' | '17-64' | '65-256' | '257+';

/** The query's shape only: token count and length bucket. */
export type QueryShape = {
  queryTokenCount: number;
  queryCharBucket: QueryCharBucket;
};

export type SessionStartedInput = {
  identity: AnalyticsIdentity | null;
  protocolVersion?: string;
  clientName?: string;
  sessionHash?: string;
};

export type ToolCalledInput = {
  identity: AnalyticsIdentity | null;
  tool: string;
  path?: string;
  success: boolean;
  errorClass: string;
  latencyMs: number;
  truncated?: boolean;
  schemaLocations?: string[];
  sessionHash?: string;
};

export type SearchPerformedInput = {
  identity: AnalyticsIdentity | null;
  hitCount: number;
  empty: boolean;
  queryTokenCount: number;
  queryCharBucket: QueryCharBucket;
  limit: number;
  topPaths?: string[];
  usedSemantic?: boolean;
  sessionHash?: string;
};

export type CallRejectedInput = {
  identity: AnalyticsIdentity | null;
  reason: CallRejectedReason;
  path?: string;
  schemaLocations?: string[];
  sessionHash?: string;
};

export type OAuthSignInPhase = 'started' | 'succeeded' | 'failed';

/**
 * Why an OAuth exchange failed, as a closed vocabulary. `reason` carries the
 * OAuth error code, which several distinct causes share; this is the cause.
 * The union is the privacy boundary: a slug can only reach telemetry by being
 * a member here, so a raw library description cannot be passed in by mistake.
 */
export type OAuthFailureDetail =
  | 'client_id_mismatch'
  | 'client_not_found'
  | 'grant_not_found'
  | 'invalid_refresh_token'
  | 'refresh_token_expired'
  | 'invalid_token_format'
  | 'authorization_code_grant_missing'
  | 'invalid_authorization_code'
  | 'invalid_authorization_code_format'
  | 'authorization_code_reused'
  | 'invalid_pkce_verifier'
  | 'invalid_access_token'
  | 'access_token_expired'
  | 'resource_audience_mismatch'
  | 'access_token_resource_mismatch'
  | 'refresh_token_reuse'
  | 'other';

/** Detail for a rejected replay of a rotated refresh token. */
export const REFRESH_TOKEN_REUSE_DETAIL: OAuthFailureDetail = 'refresh_token_reuse';

export type OAuthSignInInput = {
  identity: AnalyticsIdentity | null;
  phase: OAuthSignInPhase;
  clientId?: string;
  reason?: string;
  /** Why the reason fired, as a member of the fixed vocabulary; never free text. */
  detail?: OAuthFailureDetail;
  /**
   * The account a stored hash of the presented refresh token belongs to. A hash
   * match is the only proof of the account, so this binds no identity either:
   * it rides as a property and the event stays anonymous.
   */
  tokenUserId?: string;
  /**
   * The account named in the presented token's prefix when no stored hash
   * matched. Caller-controlled input, reported as unverified attribution.
   */
  unverifiedTokenUserId?: string;
};

const SCHEMA_LOCATION_PATTERN = /^#[A-Za-z0-9/_~.-]{0,127}$/;
const MAX_TELEMETRY_SCHEMA_LOCATIONS = 5;
const SESSION_HASH_HEX_LENGTH = 16;
const SESSION_HASH_DOMAIN = 'kilo-mcp-session-v1:';

function sanitizeSchemaLocations(locations: string[] | undefined): string[] | undefined {
  if (!locations || locations.length === 0) return undefined;
  const safe: string[] = [];
  for (const location of locations) {
    if (!SCHEMA_LOCATION_PATTERN.test(location) || safe.includes(location)) continue;
    safe.push(location);
    if (safe.length >= MAX_TELEMETRY_SCHEMA_LOCATIONS) break;
  }
  return safe.length > 0 ? safe : undefined;
}

/**
 * Derive a non-reversible, domain-separated 64-bit hex correlation hash from a
 * raw MCP session identifier so multi-step retry loops can be grouped without
 * logging raw session tokens or headers.
 */
export async function hashSessionId(raw: string | null | undefined): Promise<string | undefined> {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${SESSION_HASH_DOMAIN}${trimmed}`)
    );
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < SESSION_HASH_HEX_LENGTH / 2; i += 1) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return undefined;
  }
}

/**
 * Extract allowlisted static JSON Schema keyword locations from a failed call's
 * `JsonRpcFailure.data.schemaLocations`, enforcing the privacy pattern here so
 * arbitrary caller text can never reach telemetry.
 */
export function extractSchemaLocationsFromError(error: unknown): string[] | undefined {
  if (!(error instanceof JsonRpcFailure)) return undefined;
  const raw = error.data?.['schemaLocations'];
  if (!Array.isArray(raw)) return undefined;
  const strings = raw.filter((item): item is string => typeof item === 'string');
  return sanitizeSchemaLocations(strings);
}

/** `kilo_mcp_session_started`. */
export function sessionStartedEvent(input: SessionStartedInput): McpAnalyticsEvent {
  const properties: Record<string, unknown> = {};
  if (input.protocolVersion !== undefined) properties['protocolVersion'] = input.protocolVersion;
  if (input.clientName !== undefined) properties['clientName'] = input.clientName;
  if (input.sessionHash !== undefined) properties['sessionHash'] = input.sessionHash;
  return { event: 'kilo_mcp_session_started', identity: input.identity, properties };
}

/** `kilo_mcp_tool_called`. */
export function toolCalledEvent(input: ToolCalledInput): McpAnalyticsEvent {
  const properties: Record<string, unknown> = {
    tool: input.tool,
    success: input.success,
    errorClass: input.errorClass,
    latencyMs: input.latencyMs,
  };
  if (input.path !== undefined) properties['path'] = input.path;
  if (input.truncated !== undefined) properties['truncated'] = input.truncated;
  const safeLocations = sanitizeSchemaLocations(input.schemaLocations);
  if (safeLocations !== undefined) properties['schemaLocations'] = safeLocations;
  if (input.sessionHash !== undefined) properties['sessionHash'] = input.sessionHash;
  return { event: 'kilo_mcp_tool_called', identity: input.identity, properties };
}

/** `kilo_mcp_search_performed`. */
export function searchPerformedEvent(input: SearchPerformedInput): McpAnalyticsEvent {
  const properties: Record<string, unknown> = {
    hitCount: input.hitCount,
    empty: input.empty,
    queryTokenCount: input.queryTokenCount,
    queryCharBucket: input.queryCharBucket,
    limit: input.limit,
  };
  if (input.topPaths !== undefined) properties['topPaths'] = input.topPaths;
  if (input.usedSemantic !== undefined) properties['usedSemantic'] = input.usedSemantic;
  if (input.sessionHash !== undefined) properties['sessionHash'] = input.sessionHash;
  return {
    event: 'kilo_mcp_search_performed',
    identity: input.identity,
    properties,
  };
}

/** `kilo_mcp_call_rejected`. */
export function callRejectedEvent(input: CallRejectedInput): McpAnalyticsEvent {
  const properties: Record<string, unknown> = { reason: input.reason };
  if (input.path !== undefined) properties['path'] = input.path;
  const safeLocations = sanitizeSchemaLocations(input.schemaLocations);
  if (safeLocations !== undefined) properties['schemaLocations'] = safeLocations;
  if (input.sessionHash !== undefined) properties['sessionHash'] = input.sessionHash;
  return { event: 'kilo_mcp_call_rejected', identity: input.identity, properties };
}

const OAUTH_EVENT_BY_PHASE: Record<OAuthSignInPhase, string> = {
  started: 'kilo_mcp_oauth_sign_in_started',
  succeeded: 'kilo_mcp_oauth_sign_in_succeeded',
  failed: 'kilo_mcp_oauth_sign_in_failed',
};

/** `kilo_mcp_oauth_sign_in_{started,succeeded,failed}`. */
export function oauthSignInEvent(input: OAuthSignInInput): McpAnalyticsEvent {
  const properties: Record<string, unknown> = { phase: input.phase };
  if (input.clientId !== undefined) properties['clientId'] = input.clientId;
  if (input.reason !== undefined) properties['reason'] = input.reason;
  if (input.detail !== undefined) properties['detail'] = input.detail;
  if (input.tokenUserId !== undefined) properties['tokenUserId'] = input.tokenUserId;
  if (input.unverifiedTokenUserId !== undefined) {
    properties['unverifiedTokenUserId'] = input.unverifiedTokenUserId;
  }
  return { event: OAUTH_EVENT_BY_PHASE[input.phase], identity: input.identity, properties };
}

/**
 * Event properties plus the identity binding and the shared PostHog context.
 * Authenticated events get `userId` and, when non-null, `organizationId`;
 * anonymous events set `$process_person_profile: false` so no PostHog person
 * row is created.
 */
function captureProperties(event: McpAnalyticsEvent): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    ...event.properties,
    feature: 'kilo-mcp',
    $lib: 'kilo-mcp-worker',
  };
  if (event.identity) {
    properties['userId'] = event.identity.kiloUserId;
    if (event.identity.organizationId !== null) {
      properties['organizationId'] = event.identity.organizationId;
    }
  } else {
    properties['$process_person_profile'] = false;
  }
  return properties;
}

/** The exact PostHog capture request body. */
export type CapturePayload = {
  api_key: string;
  distinct_id: string;
  event: string;
  properties: Record<string, unknown>;
};

/** Build the exact capture body for an event. */
export function buildCapturePayload(event: McpAnalyticsEvent, apiKey: string): CapturePayload {
  return {
    api_key: apiKey,
    distinct_id: event.identity?.kiloUserId ?? ANONYMOUS_DISTINCT_ID,
    event: event.event,
    properties: captureProperties(event),
  };
}

/** Reduce a raw query to a token count and a length bucket; never the text. */
export function queryShape(query: string): QueryShape {
  const queryTokenCount = tokenize(query).length;
  const length = query.length;
  const queryCharBucket: QueryCharBucket =
    length === 0
      ? '0'
      : length <= 16
        ? '1-16'
        : length <= 64
          ? '17-64'
          : length <= 256
            ? '65-256'
            : '257+';
  return { queryTokenCount, queryCharBucket };
}

const ANALYTICS_EVENT_NAMES = new Set([
  'kilo_mcp_session_started',
  'kilo_mcp_tool_called',
  'kilo_mcp_search_performed',
  'kilo_mcp_call_rejected',
  'kilo_mcp_oauth_sign_in_started',
  'kilo_mcp_oauth_sign_in_succeeded',
  'kilo_mcp_oauth_sign_in_failed',
]);

type DeliveryFailureReason = 'http_error' | 'timeout' | 'network_error';

/**
 * Emit one bounded, structured delivery-failure line. Only the allowlisted
 * event name, a closed reason, and a bounded HTTP status are included; the API
 * key, payload, headers, response body, and raw error text never are.
 */
function logDeliveryFailure(
  log: (line: string) => void,
  event: string,
  reason: DeliveryFailureReason,
  httpStatus?: number
): void {
  try {
    const detail: { event: string; reason: DeliveryFailureReason; status?: number } = {
      event: ANALYTICS_EVENT_NAMES.has(event) ? event : 'unknown',
      reason,
    };
    if (
      reason === 'http_error' &&
      typeof httpStatus === 'number' &&
      Number.isInteger(httpStatus) &&
      httpStatus >= 100 &&
      httpStatus <= 599
    ) {
      detail.status = httpStatus;
    }
    log(`[kilo-mcp] analytics delivery_failed ${JSON.stringify(detail)}`);
  } catch {
    // Logging is best-effort and must never surface to the caller.
  }
}

function deliveryFailureReason(error: unknown): DeliveryFailureReason {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? (error as { name?: unknown }).name
      : undefined;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error';
}

const INVALID_PARAMS = JSON_RPC_ERROR_CODES.INVALID_PARAMS;
const INTERNAL_ERROR = JSON_RPC_ERROR_CODES.INTERNAL_ERROR;

/**
 * Classify a tool failure into an allowlisted error class. Message content is
 * inspected, never emitted; the returned class is what reaches analytics.
 * Non-JSON-RPC Errors map to `internal_error` regardless of their `name`, so
 * arbitrary Error subclass names never become telemetry labels.
 */
export function classifyToolError(error: unknown): ToolErrorClass {
  if (error instanceof JsonRpcFailure) {
    if (error.code === INVALID_PARAMS && error.message.startsWith('Unknown path')) {
      return 'unknown_path';
    }
    if (error.message.includes('published schema')) {
      return 'schema_invalid';
    }
    if (error.message.includes('Unknown tool')) {
      return 'unknown_tool';
    }
    if (error.code === INTERNAL_ERROR && error.data?.['retryable'] === true) {
      return 'upstream_unreachable';
    }
    if (error.code === INTERNAL_ERROR && error.data?.['ambiguous'] === true) {
      // A write whose outcome is unknown is not a plain internal error: the
      // agent was told to check the current state, not to retry.
      return 'upstream_unreachable_ambiguous';
    }
    if (error.code === INTERNAL_ERROR && typeof error.data?.['trpcCode'] === 'string') {
      return 'upstream_error';
    }
    if (error.code === INTERNAL_ERROR) {
      return 'internal_error';
    }
    return 'invalid_params';
  }
  if (error instanceof Error) {
    return 'internal_error';
  }
  return 'unknown';
}

/** Injectable dependencies for `createMcpAnalytics`. */
export type McpAnalyticsDeps = {
  env: { NEXT_PUBLIC_POSTHOG_KEY?: string };
  ctx?: { waitUntil(promise: Promise<unknown>): void };
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
};

/** The five emit methods; each takes its builder's input shape. */
export type McpAnalytics = {
  sessionStarted(input: SessionStartedInput): void;
  toolCalled(input: ToolCalledInput): void;
  searchPerformed(input: SearchPerformedInput): void;
  callRejected(input: CallRejectedInput): void;
  oauthSignIn(input: OAuthSignInInput): void;
};

/**
 * POST one capture with a 5s timeout and consume the body. The fetch runs
 * inside an async function with a local try/catch so a `fetchImpl` that throws
 * synchronously, rejects, or times out can never surface. Non-2xx responses,
 * timeouts, and transport failures emit one bounded delivery-failure line.
 */
async function sendCapture(
  payload: CapturePayload,
  fetchImpl: typeof fetch,
  log: (line: string) => void
): Promise<void> {
  try {
    const response = await fetchImpl(POSTHOG_CAPTURE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(POSTHOG_TIMEOUT_MS),
      body: JSON.stringify(payload),
    });
    // Consume the body so the Worker does not warn about a leaked response.
    await response.text().catch(() => '');
    if (!response.ok) {
      logDeliveryFailure(log, payload.event, 'http_error', response.status);
    }
  } catch (error) {
    // Best-effort: a failed capture must never surface to the caller.
    logDeliveryFailure(log, payload.event, deliveryFailureReason(error));
  }
}

/**
 * Create the analytics emitter for one request. Every method always logs the
 * decisive local-proof line, then either stops (no key: consent / non-prod
 * gate) or schedules a capture through `waitUntil`. It can never throw.
 */
export function createMcpAnalytics(deps: McpAnalyticsDeps): McpAnalytics {
  const log = deps.log ?? console.log;
  const fetchImpl = deps.fetchImpl ?? fetch;

  function emit(event: McpAnalyticsEvent): void {
    try {
      const serialized = JSON.stringify(captureProperties(event)) ?? '{}';
      log(`[kilo-mcp] analytics ${event.event} ${serialized}`);
      const apiKey = deps.env.NEXT_PUBLIC_POSTHOG_KEY;
      if (!apiKey) return;
      const promise = sendCapture(buildCapturePayload(event, apiKey), fetchImpl, log).catch(
        () => {}
      );
      if (deps.ctx) deps.ctx.waitUntil(promise);
      else void promise;
    } catch {
      // Analytics is best-effort and must never break an MCP response.
    }
  }

  return {
    sessionStarted: input => emit(sessionStartedEvent(input)),
    toolCalled: input => emit(toolCalledEvent(input)),
    searchPerformed: input => emit(searchPerformedEvent(input)),
    callRejected: input => emit(callRejectedEvent(input)),
    oauthSignIn: input => emit(oauthSignInEvent(input)),
  };
}
