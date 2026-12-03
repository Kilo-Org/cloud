import {
  MIGRATION_PROXY_GITHUB_MINT,
  MIGRATION_PROXY_GITHUB_MINT_PROOF,
  MIGRATION_PROXY_WORKLOAD,
  STS_GITHUB_RELAY_MIGRATION_PROXY_MINT,
  STS_GITHUB_RELAY_MIGRATION_PROXY_MINT_PROOF,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { failureResponse, type Verifier } from '@kilocode/verify';
import { CALLERS, matchTarget, type Caller } from './callers';
import {
  MINT_AUTHORIZATION_MAX_LENGTH,
  MINT_TIMEOUT_MS,
  isAppAssertion,
  mintInstallationToken,
  type MintPost,
} from './installation-mint';

/**
 * The relay forwards authorized GitHub reads and separately serves opt-in environment-bound mints.
 * It holds no GitHub key and stores no token.
 */

export const GITHUB_ORIGIN = 'https://api.github.com';
/** Carries the STS service token; `Authorization` carries the GitHub credential. */
export const RELAY_AUTHORIZATION_HEADER = 'kilo-relay-authorization';
/** Under the migration proxy's 30 s per GitHub call. */
export const UPSTREAM_TIMEOUT_MS = 25_000;
/** An e2-micro holds this many open GitHub calls comfortably; more waits for a retry. */
export const MAX_IN_FLIGHT = 32;
const BUSY_RETRY_AFTER_SECONDS = 1;

/** Optional request headers; the relay sets its own `User-Agent`. */
const FORWARDED_REQUEST_HEADERS = ['accept', 'x-github-api-version'];
/** Response headers that reach the caller; never `set-cookie`, `location` or encodings. */
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'last-modified',
  'link',
  'retry-after',
  'x-github-request-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'x-ratelimit-resource',
  'x-ratelimit-used',
];

export type RelayRequest = {
  method: string;
  /** The request target as received, such as `/migration-proxy/repos/...?per_page=1`. */
  target: string;
  headers: Headers;
  hasBody: boolean;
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
  ms: number;
};

export type StsVerifier = {
  issuer: string;
  environment: StsEnvironment;
  verifier: Verifier<false>;
};

/**
 * One opt-in installation-mint route. The App and installation IDs are plain strings because the
 * production pair is configured, while the staging pair is pinned; the runtime check is unchanged.
 */
type MintRouteConfig = {
  name: 'mint' | 'mint-proof';
  post: MintPost | undefined;
  sts: StsVerifier | undefined;
  appId: string;
  installationId: string;
  scope: string;
  authRefusal: string;
  upstreamRefusal: string;
  inFlight: boolean;
};

export type RelayDeps = {
  /** One per STS environment the relay serves; the first answers tokens of no known issuer. */
  verifiers: readonly StsVerifier[];
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  migrationProxyMintPost?: MintPost;
  productionMigrationProxyMint?: { appId: string; installationId: string; post: MintPost };
  migrationProxyMintProofPost?: MintPost;
  log: (line: RelayLog) => void;
  waitUntil: (promise: Promise<unknown>) => void;
  now?: () => number;
  callers?: readonly Caller[];
  maxInFlight?: number;
  timeoutMs?: number;
  /**
   * Arms the per-request upstream deadline and returns its cancel. A test fires it by hand
   * instead of waiting for the timer.
   */
  armDeadline?: (ms: number, fire: () => void) => () => void;
};

/** The unverified `iss` of a bearer JWT, only to pick the verifier, which checks it again. */
export function bearerIssuer(authorization: string | null): string | null {
  const token = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]*$/.exec(
    authorization ?? ''
  );
  if (token === null) return null;
  try {
    // atob is forgiving-base64: padding is optional.
    const payload: unknown = JSON.parse(atob(token[2].replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof payload !== 'object' || payload === null) return null;
    const iss: unknown = Reflect.get(payload, 'iss');
    return typeof iss === 'string' ? iss : null;
  } catch {
    return null;
  }
}

function refusal(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export function createRelay(deps: RelayDeps): (request: RelayRequest) => Promise<Response> {
  if (deps.verifiers.length === 0) throw new Error('the relay needs at least one STS verifier');
  const now = deps.now ?? Date.now;
  const callers = deps.callers ?? CALLERS;
  const maxInFlight = deps.maxInFlight ?? MAX_IN_FLIGHT;
  const timeoutMs = deps.timeoutMs ?? UPSTREAM_TIMEOUT_MS;
  const stagingSts = deps.verifiers.find(sts => sts.environment === 'staging');
  const productionSts = deps.verifiers.find(sts => sts.environment === 'production');
  const mint = {
    name: 'mint' as const,
    post: deps.migrationProxyMintPost,
    sts: stagingSts,
    appId: MIGRATION_PROXY_GITHUB_MINT.appId,
    installationId: MIGRATION_PROXY_GITHUB_MINT.installationId,
    scope: STS_GITHUB_RELAY_MIGRATION_PROXY_MINT.scope,
    authRefusal: 'mint_not_authorized',
    upstreamRefusal: 'mint_upstream_refused',
    inFlight: false,
  };
  const productionMint =
    deps.productionMigrationProxyMint === undefined
      ? undefined
      : { ...mint, ...deps.productionMigrationProxyMint, sts: productionSts };
  const mintProof = {
    name: 'mint-proof' as const,
    post: deps.migrationProxyMintProofPost,
    sts: stagingSts,
    appId: MIGRATION_PROXY_GITHUB_MINT_PROOF.appId,
    installationId: MIGRATION_PROXY_GITHUB_MINT_PROOF.installationId,
    scope: STS_GITHUB_RELAY_MIGRATION_PROXY_MINT_PROOF.scope,
    authRefusal: 'proof_not_authorized',
    upstreamRefusal: 'proof_upstream_refused',
    inFlight: false,
  };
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
    const finish = (response: Response, reason: string | null = null): Response => {
      line.status = response.status;
      line.reason = reason;
      line.ms = now() - started;
      deps.log(line);
      return response;
    };

    if (request.method === 'GET' && request.target === '/healthz') {
      return new Response('ok\n', { headers: { 'cache-control': 'no-store' } });
    }

    if (
      request.target === MIGRATION_PROXY_GITHUB_MINT.path ||
      request.target === MIGRATION_PROXY_GITHUB_MINT_PROOF.path
    ) {
      const authorization = request.headers.get(RELAY_AUTHORIZATION_HEADER);
      let mintRoute: MintRouteConfig = mint;
      if (request.target === MIGRATION_PROXY_GITHUB_MINT_PROOF.path) {
        mintRoute = mintProof;
      } else if (
        productionMint?.sts !== undefined &&
        authorization !== null &&
        authorization.length <= MINT_AUTHORIZATION_MAX_LENGTH &&
        bearerIssuer(authorization) === productionMint.sts.issuer
      ) {
        mintRoute = productionMint;
      }
      const { name, post, sts, appId, installationId, scope, authRefusal, upstreamRefusal } =
        mintRoute;
      if (sts === undefined || post === undefined) {
        return finish(refusal(403, 'not_allowed'), 'path_not_allowed');
      }
      line.route = name;
      if (request.method !== 'POST') {
        return finish(refusal(405, 'method_not_allowed', { allow: 'POST' }), 'method_not_allowed');
      }
      if (request.hasBody) return finish(refusal(400, 'invalid_request'), 'body_not_allowed');
      if (authorization === null || authorization.length > MINT_AUTHORIZATION_MAX_LENGTH) {
        return finish(refusal(401, 'not_allowed'), authRefusal);
      }
      const assertion = request.headers.get('authorization');
      if (assertion === null || assertion.length > MINT_AUTHORIZATION_MAX_LENGTH) {
        return finish(refusal(400, 'invalid_request'), 'github_authorization_invalid');
      }
      const stop = new AbortController();
      const cancelDeadline = armDeadline(MINT_TIMEOUT_MS, () => stop.abort());
      const signal = AbortSignal.any([request.signal, stop.signal]);
      try {
        signal.throwIfAborted();
        const verified = await sts.verifier.verify(
          authorization,
          { issuer: 'sts', scope },
          { waitUntil }
        );
        signal.throwIfAborted();
        if (!verified.ok) {
          return finish(refusal(verified.status, 'not_allowed'), authRefusal);
        }
        if (
          verified.caller.kind !== 'service' ||
          verified.caller.workload !== MIGRATION_PROXY_WORKLOAD
        ) {
          return finish(refusal(403, 'not_allowed'), authRefusal);
        }
        line.caller = verified.caller.workload;
        line.environment = sts.environment;
        if (!isAppAssertion(assertion, now(), appId)) {
          return finish(refusal(400, 'invalid_request'), 'github_authorization_invalid');
        }
        if (mintRoute.inFlight) return finish(refusal(503, 'busy'), 'busy');
        mintRoute.inFlight = true;
        try {
          const reply = await mintInstallationToken(
            post,
            name,
            installationId,
            assertion,
            signal,
            now
          );
          if (reply !== null) {
            return finish(
              Response.json(reply, { status: 201, headers: { 'cache-control': 'no-store' } })
            );
          }
        } finally {
          mintRoute.inFlight = false;
        }
      } catch {
        return finish(refusal(502, 'upstream_unavailable'), upstreamRefusal);
      } finally {
        cancelDeadline();
      }
      return finish(refusal(502, 'upstream_unavailable'), upstreamRefusal);
    }

    const [rawPath] = request.target.split('?', 1);
    if (
      !rawPath.startsWith('/') ||
      rawPath.startsWith('//') ||
      /[\\\t\r\n]/.test(rawPath) ||
      request.target.includes('#')
    ) {
      return finish(refusal(400, 'invalid_request'), 'invalid_target');
    }
    // URL parsing removes these segments before the route allow-list can see them.
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPath)) {
      return finish(refusal(403, 'not_allowed'), 'path_not_allowed');
    }
    let target: URL;
    try {
      target = new URL(request.target, 'http://relay.invalid');
    } catch {
      return finish(refusal(400, 'invalid_request'), 'invalid_target');
    }
    const match = matchTarget(target, callers);
    // 403, never 404: the proxy reads a GitHub 404 as "no such commit or path".
    if (!match.ok) return finish(refusal(403, 'not_allowed'), match.reason);
    line.route = match.route.name;

    const authorization = request.headers.get(RELAY_AUTHORIZATION_HEADER);
    const issuer = bearerIssuer(authorization);
    const sts = deps.verifiers.find(entry => entry.issuer === issuer) ?? deps.verifiers[0];
    const verified = await sts.verifier.verify(
      authorization,
      { issuer: 'sts', scope: match.caller.scope },
      { waitUntil }
    );
    if (!verified.ok) return finish(failureResponse(verified), verified.reason);
    if (verified.caller.kind !== 'service' || verified.caller.workload !== match.caller.workload) {
      return finish(refusal(403, 'caller_not_allowed'), 'caller_not_allowed');
    }
    line.caller = verified.caller.workload;
    line.environment = sts.environment;

    if (request.method !== 'GET') {
      return finish(refusal(405, 'method_not_allowed', { allow: 'GET' }), 'method_not_allowed');
    }
    if (request.hasBody) return finish(refusal(400, 'invalid_request'), 'body_not_allowed');
    const githubAuthorization = request.headers.get('authorization');
    if (
      githubAuthorization === null ||
      !/^(?:Bearer|token) +[A-Za-z0-9._~+/-]+=*$/i.test(githubAuthorization)
    ) {
      return finish(refusal(400, 'invalid_request'), 'github_authorization_invalid');
    }
    if (inFlight >= maxInFlight) {
      return finish(
        refusal(503, 'busy', { 'retry-after': String(BUSY_RETRY_AFTER_SECONDS) }),
        'busy'
      );
    }

    const headers = new Headers({
      authorization: githubAuthorization,
      'user-agent': `kilo-github-relay (${match.caller.workload})`,
    });
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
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
    let upstream: Response;
    try {
      upstream = await deps.fetch(`${GITHUB_ORIGIN}${match.upstreamPath}`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: stop.signal,
      });
    } catch {
      cancelDeadline();
      request.signal.removeEventListener('abort', forwardRequestAbort);
      inFlight -= 1;
      return finish(refusal(502, 'upstream_unavailable'), 'upstream_unavailable');
    }

    const answer = new Headers({ 'cache-control': 'no-store' });
    for (const name of FORWARDED_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) answer.set(name, value);
    }
    // The slot frees when the body has been read to its end, failed, been cancelled, or when the
    // deadline or the caller's departure ends the exchange without another pull.
    const body = upstream.body;
    const reader =
      body === null || [204, 205, 304].includes(upstream.status) ? null : body.getReader();
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    let settled = false;
    /** Ends the exchange once: the slot, the deadline and both abort listeners go together. */
    function settle(): boolean {
      if (settled) return false;
      settled = true;
      cancelDeadline();
      stop.signal.removeEventListener('abort', terminate);
      request.signal.removeEventListener('abort', forwardRequestAbort);
      inFlight -= 1;
      return true;
    }
    /**
     * A deadline or a caller that went away ends the exchange even when nothing pulls the body:
     * the slot frees now, GitHub's body is cancelled, and the caller's pending read fails.
     */
    function terminate(): void {
      if (!settle()) return;
      if (controller !== null) {
        try {
          controller.error(stop.signal.reason);
        } catch {
          // A concurrent terminal action already closed or errored the stream.
        }
      }
      if (reader !== null) waitUntil(reader.cancel(stop.signal.reason).catch(() => undefined));
    }
    stop.signal.addEventListener('abort', terminate, { once: true });

    if (reader === null) {
      settle();
      if (body !== null) waitUntil(body.cancel().catch(() => undefined));
      return finish(new Response(null, { status: upstream.status, headers: answer }));
    }
    if (stop.signal.aborted) {
      // The caller or the deadline ended the call between the answer and here.
      settle();
      waitUntil(reader.cancel(stop.signal.reason).catch(() => undefined));
      return finish(refusal(502, 'upstream_unavailable'), 'upstream_aborted');
    }
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      async pull(streamController) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            if (!settle()) return;
            streamController.close();
          } else {
            // Node types a fetch body's chunks as `any`; they are always bytes.
            streamController.enqueue(chunk.value as Uint8Array);
          }
        } catch (error) {
          if (!settle()) return;
          streamController.error(error);
        }
      },
      async cancel(reason) {
        if (!settle()) return;
        await reader.cancel(reason);
      },
    });
    return finish(new Response(stream, { status: upstream.status, headers: answer }));
  };
}
