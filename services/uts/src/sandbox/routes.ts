import {
  SandboxGrantRequestSchema,
  type SandboxGrantResponse,
  SandboxTokenRequestSchema,
  type SandboxTokenResponse,
  UTS_ACCOUNT_AUDIENCE,
  UTS_CREDENTIAL_SCOPES,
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
import type { ScopeRegistry } from '../scopes/policy';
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
  scopes: ScopeRegistry;
  sign: SignerAccess;
  /** Null until the identity store's primary config is bound; every call then answers 503. */
  grants: SandboxGrantAccess | null;
  nowSeconds: () => number;
};

/** The env switch, read once by the Worker's handler. */
export type SandboxRoutes = { status: 'off' } | { status: 'on'; deps: SandboxRouteDeps };

function refused(event: string, reason: string, workload: string | null) {
  console.warn(JSON.stringify({ event, reason, workload }));
}

/** A scope of the issue list the grant may not carry, or null when every scope may. */
function scopeRefusal(
  scopes: readonly string[],
  orgId: string | null,
  registry: ScopeRegistry
): string | null {
  for (const scope of scopes) {
    const entry = registry(scope);
    if (
      entry === null ||
      entry.issuance !== 'grant' ||
      UTS_CREDENTIAL_SCOPES.includes(scope) ||
      entry.stepUp ||
      entry.privileged ||
      entry.subjects.kind === 'staff' ||
      entry.audience === UTS_ACCOUNT_AUDIENCE ||
      (entry.requiresOrgClaim && orgId === null)
    ) {
      return scope;
    }
  }
  return null;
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
  const refusedScope = scopeRefusal(scopes, org ?? null, deps.scopes);
  if (refusedScope !== null) {
    return oauthError('invalid_scope', 400, `the grant may not carry ${refusedScope}`);
  }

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
      })
    );
  } catch (error) {
    return failureResponse(error, 'sandbox_grant');
  }
  if (stored.outcome === 'issued' || stored.outcome === 'existing') {
    const answer: SandboxGrantResponse = { grant_id: stored.grantId };
    return jsonResponse(answer, 200, { Pragma: 'no-cache' });
  }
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
  const entry = deps.scopes(scope);
  if (entry === null || entry.issuance !== 'grant' || UTS_CREDENTIAL_SCOPES.includes(scope)) {
    return oauthError('invalid_scope', 400, 'the scope is not one a sandbox grant mints');
  }

  let stored;
  try {
    stored = await deps.grants(grants => grants.mint({ grantId: grant_id, scope }));
  } catch (error) {
    return failureResponse(error, 'sandbox_token');
  }
  if (stored.outcome !== 'issued') {
    refused('uts.sandbox_token.refused', stored.outcome, caller.workload);
    return oauthError('access_denied', 403, stored.outcome);
  }

  const nowSeconds = deps.nowSeconds();
  const lifetimeSeconds = Math.min(stored.lifetimeSeconds, entry.maxLifetimeSeconds);
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: deps.config.endpoints.issuer,
    exp: nowSeconds + lifetimeSeconds,
    aud: audienceOfScope(scope),
    sub: stored.accountId,
    client_id: UTS_SANDBOX_WORKLOAD,
    iat: nowSeconds,
    jti: stored.tokenId,
    scope,
    ...(stored.orgId === null ? {} : { org: stored.orgId }),
    act: { sub: UTS_SANDBOX_WORKLOAD },
    req: UTS_SANDBOX_WORKLOAD,
    sid: grant_id,
    env: deps.config.environment,
  });
  const signed = await deps.sign(stored.tokenId, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') return oauthError('server_error', 500);
  const answer: SandboxTokenResponse = {
    access_token: signed.tokens[0],
    token_type: 'Bearer',
    expires_in: lifetimeSeconds,
    audience: audienceOfScope(scope),
    scope,
  };
  return jsonResponse(answer, 200, { Pragma: 'no-cache' });
}

/** Answers one of the two sandbox routes, or null for any other path. */
export async function handleSandboxRequest(
  request: Request,
  pathname: string,
  routes: SandboxRoutes
): Promise<Response | null> {
  if (pathname !== UTS_SANDBOX_GRANT_PATH && pathname !== UTS_SANDBOX_TOKEN_PATH) return null;
  if (routes.status === 'off') return jsonResponse({ error: 'not_found' }, 404);
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  return pathname === UTS_SANDBOX_GRANT_PATH
    ? await answerIssue(request, routes.deps)
    : await answerMint(request, routes.deps);
}
