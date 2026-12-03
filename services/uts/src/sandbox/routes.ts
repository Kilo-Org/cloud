import {
  SandboxGrantEndRequestSchema,
  SandboxGrantRequestSchema,
  type SandboxGrantResponse,
  SandboxTokenRequestSchema,
  type SandboxTokenResponse,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SANDBOX_TOKEN_PATH,
  UTS_SANDBOX_WORKLOAD,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import type { SandboxGrantAccess } from './store';

/**
 * The sandbox grant routes (design 5.10; contract C5): the issue route the Cloud Agent launch
 * step calls, and the broker mint the sandbox's credential broker calls.
 *
 * Both routes take `POST` with an STS token for audience `uts` and their own scope, from the
 * `cloud-agent-next` workload, and answer 404 while `UTS_SANDBOX_GRANT_ROUTES` is not `on`.
 */
export type SandboxRouteDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  sign: SignerAccess;
  /** Null until the identity store's primary config is bound; every call then answers 503. */
  grants: SandboxGrantAccess | null;
  publish: FeedPublish;
  /** Epoch milliseconds. */
  now: () => number;
};

/** The env switch, read once by the Worker's handler. */
export type SandboxRoutes = { status: 'off' } | { status: 'on'; deps: SandboxRouteDeps };

/**
 * The clock skew allowed between this Worker and the identity store. The request start is moved
 * back by it, so a reset the store dates up to this much "before" the Worker's arrival time still
 * refuses the launch; a launch within this window after a genuine reset is refused and retried.
 */
const ISSUE_CLOCK_SKEW_MS = 10_000;

function refused(event: string, reason: string, workload: string | null) {
  console.warn(JSON.stringify({ event, reason, workload }));
}

/** The caller checks both routes share. */
async function callerOf(
  request: Request,
  deps: SandboxRouteDeps,
  scope: string
): Promise<{ workload: string } | Response> {
  const check = await deps.callers(request.headers.get('Authorization'), scope);
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
    case 'workload_refused':
      refused('uts.internal.workload_refused', scope, check.workload);
      return jsonResponse({ error: 'insufficient_scope' }, 403);
    case 'verified':
      break;
  }
  if (check.workload !== UTS_SANDBOX_WORKLOAD) {
    refused('uts.internal.workload_refused', scope, check.workload);
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  return { workload: check.workload };
}

async function answerIssue(request: Request, deps: SandboxRouteDeps): Promise<Response> {
  // A subject reset at or after this instant refuses the launch, including one that lands while
  // the caller's STS token or the body is still being read.
  const requestedAt = new Date(deps.now() - ISSUE_CLOCK_SKEW_MS);
  const caller = await callerOf(request, deps, UTS_SANDBOX_GRANT_ISSUE_SCOPE);
  if (caller instanceof Response) return caller;
  if (deps.grants === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  const body = SandboxGrantRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) {
    return oauthError(
      'invalid_request',
      400,
      'the body names sub, session_id, authorization_id, allocation_id, scopes and ttl'
    );
  }
  const { sub, session_id, authorization_id, allocation_id, org, ttl } = body.data;
  const scopes = [...new Set(body.data.scopes)].sort();

  let stored;
  try {
    stored = await deps.grants(grants =>
      grants.issue({
        accountId: sub,
        orgId: org ?? null,
        sessionId: session_id,
        authorizationId: authorization_id,
        allocationId: allocation_id,
        scopes,
        ttlSeconds: ttl,
        requestedAt,
      })
    );
  } catch (error) {
    return failureResponse(error, 'sandbox_grant');
  }
  if (stored.outcome === 'issued' || stored.outcome === 'existing') {
    const answer: SandboxGrantResponse = {
      grant_id: stored.grantId,
      expires_at: stored.expiresAt,
    };
    return jsonResponse(answer, 200, { Pragma: 'no-cache' });
  }
  if (stored.outcome === 'scope_denied') return oauthError('invalid_scope', 400);
  refused('uts.sandbox_grant.refused', stored.outcome, caller.workload);
  return oauthError('access_denied', 403, stored.outcome);
}

async function answerMint(request: Request, deps: SandboxRouteDeps): Promise<Response> {
  const caller = await callerOf(request, deps, UTS_SANDBOX_TOKEN_MINT_SCOPE);
  if (caller instanceof Response) return caller;
  if (deps.grants === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  const body = SandboxTokenRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) {
    return oauthError('invalid_request', 400, 'the body names grant_id and scope');
  }
  const { grant_id, scope } = body.data;
  const audience = audienceOfScope(scope);
  let stored;
  try {
    stored = await deps.grants(grants => grants.mint({ grantId: grant_id, scope }));
  } catch (error) {
    return failureResponse(error, 'sandbox_token');
  }
  if (stored.outcome !== 'issued') {
    if (stored.outcome === 'reset_pending') return temporarilyUnavailable();
    refused('uts.sandbox_token.refused', stored.outcome, caller.workload);
    return oauthError('access_denied', 403, stored.outcome);
  }

  // The grant can expire between the statement and the answer: a token past its absolute expiry is
  // the grant's end, never a signer fault or a success.
  const ended = () => {
    refused('uts.sandbox_token.refused', 'grant_ended', caller.workload);
    return oauthError('access_denied', 403, 'grant_ended');
  };
  if (stored.expiresAt <= Math.floor(deps.now() / 1000)) return ended();
  const lifetimeSeconds = stored.expiresAt - stored.issuedAt;
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: deps.config.endpoints.issuer,
    exp: stored.expiresAt,
    aud: audience,
    sub: stored.accountId,
    client_id: UTS_SANDBOX_WORKLOAD,
    iat: stored.issuedAt,
    jti: stored.tokenId,
    scope,
    ...(stored.orgId === null ? {} : { org: stored.orgId }),
    act: { sub: UTS_SANDBOX_WORKLOAD },
    req: UTS_SANDBOX_WORKLOAD,
    sid: stored.grantId,
    sandbox_grant: true,
    env: deps.config.environment,
  });
  const signed = await deps.sign(stored.tokenId, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') {
    return signed.reason === 'already_expired' ? ended() : oauthError('server_error', 500);
  }
  if (stored.expiresAt <= Math.floor(deps.now() / 1000)) return ended();
  const answer: SandboxTokenResponse = {
    access_token: signed.tokens[0],
    token_type: 'Bearer',
    expires_in: lifetimeSeconds,
    audience,
    scope,
  };
  return jsonResponse(answer, 200, { Pragma: 'no-cache' });
}

async function answerEnd(request: Request, deps: SandboxRouteDeps): Promise<Response> {
  const caller = await callerOf(request, deps, UTS_SANDBOX_GRANT_ISSUE_SCOPE);
  if (caller instanceof Response) return caller;
  if (deps.grants === null) return temporarilyUnavailable();
  const body = SandboxGrantEndRequestSchema.safeParse(await request.json().catch(() => undefined));
  if (!body.success) return oauthError('invalid_request', 400);
  const { session_id, authorization_id, allocation_id } = body.data;
  let entries;
  try {
    entries = await deps.grants(grants =>
      grants.end({
        environment: deps.config.environment,
        sessionId: session_id,
        authorizationId: authorization_id,
        allocationId: allocation_id,
      })
    );
  } catch (error) {
    return failureResponse(error, 'sandbox_grant');
  }
  if (entries === null) return oauthError('access_denied', 403);
  if ((await deps.publish(entries)) === 'unpublished') return temporarilyUnavailable();
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

/** Answers one of the two sandbox routes, or null for any other path. */
export async function handleSandboxRequest(
  request: Request,
  pathname: string,
  routes: SandboxRoutes
): Promise<Response | null> {
  if (pathname !== UTS_SANDBOX_GRANT_PATH && pathname !== UTS_SANDBOX_TOKEN_PATH) return null;
  if (routes.status === 'off') return jsonResponse({ error: 'not_found' }, 404);
  if (pathname === UTS_SANDBOX_GRANT_PATH && request.method === 'DELETE') {
    return await answerEnd(request, routes.deps);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, {
      Allow: pathname === UTS_SANDBOX_GRANT_PATH ? 'POST, DELETE' : 'POST',
    });
  }
  return pathname === UTS_SANDBOX_GRANT_PATH
    ? await answerIssue(request, routes.deps)
    : await answerMint(request, routes.deps);
}
