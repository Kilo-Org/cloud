/**
 * The request contract between a GitHub caller and the Kilo GitHub egress. The caller sends its
 * GitHub request to the egress at the path below; the egress forwards it to one of the two GitHub
 * hosts. Every name here is shared with the egress service, which p3 adds.
 */

import {
  STS_GITHUB_EGRESS_GIT_AUDIENCE,
  STS_GITHUB_EGRESS_REST_AUDIENCE,
} from '@kilocode/service-token-client';
import {
  GITHUB_EGRESS_CLIENT_FAILED_EVENT,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_EVENT_PREFIX,
  GITHUB_EGRESS_REQUEST_EVENT,
} from './events';

export {
  GITHUB_EGRESS_CLIENT_FAILED_EVENT,
  GITHUB_EGRESS_DENIED_EVENT,
  GITHUB_EGRESS_EVENT_PREFIX,
  GITHUB_EGRESS_REQUEST_EVENT,
};

/** Authorizes REST and GraphQL calls to `api.github.com`. */
export const GITHUB_EGRESS_REST_AUDIENCE = STS_GITHUB_EGRESS_REST_AUDIENCE;
/** Authorizes git smart-HTTP calls to `github.com`. */
export const GITHUB_EGRESS_GIT_AUDIENCE = STS_GITHUB_EGRESS_GIT_AUDIENCE;

/** Every audience the GitHub egress accepts. */
export const GITHUB_EGRESS_AUDIENCES = [
  GITHUB_EGRESS_REST_AUDIENCE,
  GITHUB_EGRESS_GIT_AUDIENCE,
] as const;

export type GitHubEgressAudience = (typeof GITHUB_EGRESS_AUDIENCES)[number];

const HOST_AUDIENCES = {
  'api.github.com': GITHUB_EGRESS_REST_AUDIENCE,
  'github.com': GITHUB_EGRESS_GIT_AUDIENCE,
} as const satisfies Record<string, GitHubEgressAudience>;

/** The exact hosts the egress forwards to. A host outside this list is refused. */
export const GITHUB_EGRESS_HOSTS = Object.keys(HOST_AUDIENCES) as readonly GitHubEgressHost[];

export type GitHubEgressHost = keyof typeof HOST_AUDIENCES;

/** The audience for a GitHub host, or null when the egress does not serve it. */
export function githubEgressAudience(host: string): GitHubEgressAudience | null {
  return Object.hasOwn(HOST_AUDIENCES, host) ? HOST_AUDIENCES[host as GitHubEgressHost] : null;
}

/** A lowercase slug: the caller path segment and the scope's permission part. */
export const GITHUB_EGRESS_CALLER_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** The organization and request id formats the egress accepts. */
export const GITHUB_EGRESS_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Carries the STS service token; `Authorization` carries the GitHub credential. */
export const GITHUB_EGRESS_AUTHORIZATION_HEADER = 'kilo-egress-authorization';
/**
 * The Kilo organization the call acts for. v1 uses it for the egress's logging and rate limits. The
 * egress checks only its shape (a UUID): it does not bind the STS token to the organization yet, so
 * a value that does not name an organization is refused as a malformed request, never as an access
 * decision.
 */
export const GITHUB_EGRESS_ORGANIZATION_HEADER = 'x-kilo-org';
/**
 * The caller-generated UUID that correlates the caller's log line with the egress log line. The
 * egress logs and echoes it only when it is a UUID and generates its own otherwise, so a caller
 * keeps correlation only with the default UUID.
 */
export const GITHUB_EGRESS_REQUEST_ID_HEADER = 'kilo-egress-request-id';
/** Set by the egress on a refusal, never on a forwarded GitHub response. */
export const GITHUB_EGRESS_REFUSAL_HEADER = 'kilo-egress-refusal';

/**
 * Every reason a caller may record for a refused or failed egress call. It is closed: the egress
 * sets one of these values in `Kilo-Egress-Refusal`, and the client logs it unchanged.
 * `egress_invalid_request` covers a request the egress cannot accept as framed: an invalid caller
 * segment, or a missing or malformed organization header. `egress_org_mismatch` is reserved for a
 * future token-to-organization binding; v1 does not produce it.
 */
export const GITHUB_EGRESS_REASONS = [
  'egress_auth_rejected',
  'egress_invalid_request',
  'egress_org_mismatch',
  'egress_host_denied',
  'egress_unavailable',
  'egress_timeout',
  'egress_tls_failed',
  'egress_response_too_large',
] as const;

export type GitHubEgressReason = (typeof GITHUB_EGRESS_REASONS)[number];

/** Whether `value` is one of the closed reasons; an unknown value is never logged as-is. */
export function isGitHubEgressReason(value: string): value is GitHubEgressReason {
  return (GITHUB_EGRESS_REASONS as readonly string[]).includes(value);
}

/**
 * A local failure before an egress response exists. The code is stable, and the line carries no
 * input, cause or token.
 */
export const GITHUB_EGRESS_CLIENT_FAILURE_CODES = [
  'egress_invalid_configuration',
  'egress_invalid_request',
  'egress_token_unavailable',
  'egress_sts_binding_missing',
] as const;

export type GitHubEgressClientFailureCode = (typeof GITHUB_EGRESS_CLIENT_FAILURE_CODES)[number];

type GitHubEgressLogFields = {
  /** Correlates this line with the egress service's line for the same call. */
  egress_request_id: string;
  caller: string;
  host: string;
  method: string;
  /** The egress response status; null when no response arrived. */
  status: number | null;
  duration_ms: number;
};

/** One line per call that reaches the egress, whatever the status. */
export type GitHubEgressRequestLog = GitHubEgressLogFields & {
  event: typeof GITHUB_EGRESS_REQUEST_EVENT;
};

/** One line per failure, in addition to the request line when a response arrived. */
export type GitHubEgressDeniedLog = GitHubEgressLogFields & {
  event: typeof GITHUB_EGRESS_DENIED_EVENT;
  reason: GitHubEgressReason;
};

/** One line per local failure: configuration, request validation or token acquisition. */
export type GitHubEgressClientFailedLog = {
  event: typeof GITHUB_EGRESS_CLIENT_FAILED_EVENT;
  code: GitHubEgressClientFailureCode;
  /** The caller slug only when it passed validation. */
  caller?: string;
  /** The GitHub host and method only after the request passed validation. */
  host?: string;
  method?: string;
  egress_request_id?: string;
  duration_ms: number;
};

/**
 * A caller log line. It carries no header, token, path, query or body: the caller and the host are
 * enough to count requests, denials and local failures per caller and destination.
 */
export type GitHubEgressLogLine =
  | GitHubEgressRequestLog
  | GitHubEgressDeniedLog
  | GitHubEgressClientFailedLog;

/**
 * Above the egress service's overall request deadline plus request and response transit headroom,
 * so the service's own typed answer wins over this client's timeout. It bounds the time to the
 * response headers, not a streamed body.
 */
export const GITHUB_EGRESS_TIMEOUT_MS = 40_000;

/** The egress service's default setup (queueing, connect, TLS) and upload-idle bound. */
export const GITHUB_EGRESS_CONNECT_TIMEOUT_MS = 10_000;

/** The egress service's default upstream deadline, below the client timeout. */
export const GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS = 25_000;

/** Headroom reserved for request transit to the service before the client times out. */
export const GITHUB_EGRESS_REQUEST_TRANSIT_HEADROOM_MS = 5_000;

/** Headroom reserved for response transit back to the caller before the client times out. */
export const GITHUB_EGRESS_RESPONSE_TRANSIT_HEADROOM_MS = 5_000;

/**
 * The overall deadline the egress service enforces from request receipt through STS verification,
 * DNS, setup, upload and the wait for upstream response headers. DNS, setup, upload and response
 * wait share this one deadline instead of stacking, so a slow phase leaves less time for later
 * phases and a long upload cannot outlive it.
 */
export const GITHUB_EGRESS_SERVICE_DEADLINE_MS =
  GITHUB_EGRESS_TIMEOUT_MS -
  GITHUB_EGRESS_REQUEST_TRANSIT_HEADROOM_MS -
  GITHUB_EGRESS_RESPONSE_TRANSIT_HEADROOM_MS;

/**
 * The largest configured upstream deadline and setup bound. Both are bounded by the service's
 * overall request deadline, so neither may exceed it.
 */
export const GITHUB_EGRESS_MAX_UPSTREAM_TIMEOUT_MS = GITHUB_EGRESS_SERVICE_DEADLINE_MS;
