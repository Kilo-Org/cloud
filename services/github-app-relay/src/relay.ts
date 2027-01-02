import {
  GITHUB_API_BASE,
  GITHUB_RELAY_AUTHORIZATION_HEADER,
  GITHUB_RELAY_ERROR_HEADER,
  STS_GITHUB_APP_RELAY_STS_MINT,
  STS_INTERNAL_WORKLOAD,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { failureResponse, type Verifier } from '@kilocode/verify';
import {
  BodyTooLargeError,
  MAX_STS_MINT_BODY_BYTES,
  forwardStsGithubAppRequest,
  isGithubInstallationAuthorization,
  matchStsGithubAppTarget,
  parseStsAccessTokensBody,
  relayErrorResponse as stsRefusal,
  validateStsAppAssertion,
  type AccessTokenValidationDetail,
  type ParsedAccessTokensRequest,
  type RelayRevocationFailureLog,
} from './sts-github-app';

export type { RelayRevocationFailureLog } from './sts-github-app';

/**
 * Single-purpose relay forwarding Kilo STS's pinned GitHub App token calls (installation
 * lookup, token creation, and token revocation) for every App configured in
 * `STS_GITHUB_APP_RELAY_INSTALLATIONS` (some of them write-capable) through an IP on the
 * Kilo-Org GitHub IP allow list. Holds no GitHub key and stores no token.
 */

export const GITHUB_ORIGIN = GITHUB_API_BASE;
/** Carries the STS service token; `Authorization` carries the GitHub credential. */
export const RELAY_AUTHORIZATION_HEADER = GITHUB_RELAY_AUTHORIZATION_HEADER;
/** Under the caller's 30 s per GitHub call. */
export const UPSTREAM_TIMEOUT_MS = 25_000;
/** An e2-micro holds this many open GitHub calls comfortably; more waits for a retry. */
export const MAX_IN_FLIGHT = 32;
const BUSY_RETRY_AFTER_SECONDS = 1;

export type RelayRequest = {
  method: string;
  /** The request target as received, e.g. `/sts-github-app/orgs/Kilo-Org/installation`. */
  target: string;
  headers: Headers;
  hasBody: boolean;
  /** Reads up to `maxBytes` of the request body; only called by routes that accept a JSON body. */
  readBody?: (maxBytes: number) => Promise<Uint8Array>;
  /** Aborts the GitHub call when the caller goes away. */
  signal: AbortSignal;
};

/** One line per request: never a path parameter, query, header, token or body. */
export type RelayLog = {
  method: string;
  route: string | null;
  caller: string | null;
  environment: StsEnvironment | null;
  status: number;
  reason: string | null;
  detail?: AccessTokenValidationDetail;
  ms: number;
};

export type StsVerifier = {
  issuer: string;
  environment: StsEnvironment;
  verifier: Verifier<false>;
};

export type RelayDeps = {
  /** STS verifiers; `/sts-github-app/*` pins exclusively to the `production` verifier. */
  verifiers: readonly StsVerifier[];
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  log: (line: RelayLog) => void;
  waitUntil: (promise: Promise<unknown>) => void;
  now?: () => number;
  maxInFlight?: number;
  timeoutMs?: number;
  /** Reports a terminal failure of background compensating revocation; never includes secrets. */
  onRevocationFailure?: (failure: RelayRevocationFailureLog) => void;
  /**
   * Arms the per-request upstream deadline and returns its cancel. A test fires it by hand
   * instead of waiting for the timer.
   */
  armDeadline?: (ms: number, fire: () => void) => () => void;
};

export function createRelay(deps: RelayDeps): (request: RelayRequest) => Promise<Response> {
  if (deps.verifiers.length === 0) throw new Error('the relay needs at least one STS verifier');
  const now = deps.now ?? Date.now;
  const maxInFlight = deps.maxInFlight ?? MAX_IN_FLIGHT;
  const timeoutMs = deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const productionSts = deps.verifiers.find(sts => sts.environment === 'production');
  const armDeadline =
    deps.armDeadline ??
    ((ms: number, fire: () => void): (() => void) => {
      const handle = setTimeout(fire, ms);
      // Like AbortSignal.timeout: the deadline alone never keeps the process alive.
      handle.unref();
      return () => clearTimeout(handle);
    });
  const waitUntil = deps.waitUntil;
  let inFlight = 0;

  return async request => {
    const started = now();
    const line: RelayLog = {
      method: request.method,
      route: null,
      caller: null,
      environment: null,
      status: 0,
      reason: null,
      ms: 0,
    };
    const finish = (
      response: Response,
      reason: string | null = null,
      detail?: AccessTokenValidationDetail
    ): Response => {
      line.status = response.status;
      line.reason = reason;
      if (detail !== undefined) line.detail = detail;
      line.ms = now() - started;
      deps.log(line);
      return response;
    };

    if (request.method === 'GET' && request.target === '/healthz') {
      return new Response('ok\n', { headers: { 'cache-control': 'no-store' } });
    }

    const stsMatch = matchStsGithubAppTarget(request.target);
    if (!stsMatch.matched || !stsMatch.allowed || productionSts === undefined) {
      return finish(stsRefusal(403, 'not_allowed', 'path_not_allowed'), 'path_not_allowed');
    }

    const { route } = stsMatch;
    line.route = route.name;
    const authorization = request.headers.get(RELAY_AUTHORIZATION_HEADER);
    const verified = await productionSts.verifier.verify(
      authorization,
      { issuer: 'sts', scope: STS_GITHUB_APP_RELAY_STS_MINT.scope },
      { waitUntil }
    );
    if (!verified.ok) {
      const response = failureResponse(verified);
      const headers = new Headers(response.headers);
      headers.set(GITHUB_RELAY_ERROR_HEADER, verified.reason);
      return finish(
        new Response(response.body, { status: response.status, headers }),
        verified.reason
      );
    }
    if (verified.caller.kind !== 'service' || verified.caller.workload !== STS_INTERNAL_WORKLOAD) {
      return finish(
        stsRefusal(403, 'caller_not_allowed', 'caller_not_allowed'),
        'caller_not_allowed'
      );
    }
    line.caller = verified.caller.workload;
    line.environment = productionSts.environment;
    if (request.method !== route.method) {
      return finish(
        stsRefusal(405, 'method_not_allowed', 'method_not_allowed', { allow: route.method }),
        'method_not_allowed'
      );
    }
    const githubAuthorization = request.headers.get('authorization');
    const appInstallationName =
      route.name === 'sts-revoke' ? null : validateStsAppAssertion(githubAuthorization, now());
    const validGithubAuth =
      route.name === 'sts-revoke'
        ? isGithubInstallationAuthorization(githubAuthorization)
        : appInstallationName !== null &&
          (route.installationName === null || appInstallationName === route.installationName);
    if (!validGithubAuth || githubAuthorization === null) {
      return finish(
        stsRefusal(400, 'invalid_request', 'github_authorization_invalid'),
        'github_authorization_invalid'
      );
    }
    let mintRequest: Extract<ParsedAccessTokensRequest, { ok: true }> | null = null;
    if (route.name === 'sts-access-tokens') {
      if (!request.hasBody || request.readBody === undefined) {
        return finish(stsRefusal(400, 'invalid_request', 'body_required'), 'body_required');
      }
      const contentLength = request.headers.get('content-length');
      if (contentLength !== null && Number(contentLength) > MAX_STS_MINT_BODY_BYTES) {
        return finish(stsRefusal(413, 'payload_too_large', 'body_too_large'), 'body_too_large');
      }
      let rawBody: Uint8Array;
      try {
        rawBody = await request.readBody(MAX_STS_MINT_BODY_BYTES);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return finish(stsRefusal(413, 'payload_too_large', 'body_too_large'), 'body_too_large');
        }
        return finish(stsRefusal(400, 'invalid_request', 'body_read_failed'), 'body_read_failed');
      }
      const parsedBody = parseStsAccessTokensBody(rawBody);
      if (!parsedBody.ok) {
        return finish(stsRefusal(400, 'invalid_request', 'invalid_body'), 'invalid_body');
      }
      mintRequest = parsedBody;
    } else if (request.hasBody) {
      return finish(stsRefusal(400, 'invalid_request', 'body_not_allowed'), 'body_not_allowed');
    }
    if (inFlight >= maxInFlight) {
      return finish(
        stsRefusal(503, 'busy', 'busy', { 'retry-after': String(BUSY_RETRY_AFTER_SECONDS) }),
        'busy'
      );
    }
    inFlight += 1;
    const stop = new AbortController();
    const abortUpstream = (reason: unknown): void => {
      if (!stop.signal.aborted) stop.abort(reason);
    };
    const forwardRequestAbort = (): void => abortUpstream(request.signal.reason);
    if (request.signal.aborted) forwardRequestAbort();
    else request.signal.addEventListener('abort', forwardRequestAbort, { once: true });
    const cancelDeadline = armDeadline(timeoutMs, () =>
      abortUpstream(new Error('upstream_deadline'))
    );
    try {
      const { response, reason, detail } = await forwardStsGithubAppRequest({
        route,
        githubOrigin: GITHUB_ORIGIN,
        githubAuthorization,
        appInstallationName,
        mintRequest,
        fetch: deps.fetch,
        signal: stop.signal,
        now,
        waitUntil,
        onRevocationFailure: deps.onRevocationFailure,
      });
      return finish(response, reason, detail);
    } finally {
      cancelDeadline();
      request.signal.removeEventListener('abort', forwardRequestAbort);
      inFlight -= 1;
    }
  };
}
