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
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import type { FeedPublish } from '../revocation/publish';
import {
  NO_VERIFIER_RETRY_SECONDS,
  admitServiceCaller,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import { isSandboxGrantDenial, isSandboxTokenDenial, type SandboxGrantAccess } from './store';

/**
 * The sandbox grant routes (design 5.10; contract C5): the issue route the Cloud Agent launch
 * step calls, and the broker mint the sandbox's credential broker calls.
 *
 * Both routes take `POST` with an STS token for audience `uts` and their own scope, from the
 * `cloud-agent-next` workload.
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

/**
 * The clock skew allowed between this Worker and the identity store. The request start is moved
 * back by it, so a reset the store dates up to this much "before" the Worker's arrival time still
 * refuses the launch; a launch within this window after a genuine reset is refused and retried.
 */
const ISSUE_CLOCK_SKEW_MS = 10_000;

/**
 * The largest sandbox body: an issue names at most 64 scopes and three ids of at most 256
 * characters each, well under this; nothing larger is read into the isolate.
 */
const MAX_BODY_BYTES = 16 * 1024;

function refused(event: string, reason: string, workload: string | null) {
  console.warn(JSON.stringify({ event, reason, workload }));
}

async function answerIssue(request: Request, deps: SandboxRouteDeps): Promise<Response> {
  // A subject reset at or after this instant refuses the launch, including one that lands while
  // the caller's STS token or the body is still being read.
  const requestedAt = new Date(deps.now() - ISSUE_CLOCK_SKEW_MS);
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    workload => workload === UTS_SANDBOX_WORKLOAD
  );
  if (caller instanceof Response) return caller;
  if (deps.grants === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  const body = SandboxGrantRequestSchema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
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
  const outcome = stored.outcome;
  if (!isSandboxGrantDenial(outcome)) {
    return failureResponse(
      new Error('Sandbox grant returned an unexpected outcome'),
      'sandbox_grant'
    );
  }
  refused('uts.sandbox_grant.refused', outcome, caller.workload);
  return oauthError('access_denied', 403, outcome);
}

async function answerMint(request: Request, deps: SandboxRouteDeps): Promise<Response> {
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_SANDBOX_TOKEN_MINT_SCOPE,
    workload => workload === UTS_SANDBOX_WORKLOAD
  );
  if (caller instanceof Response) return caller;
  if (deps.grants === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  const body = SandboxTokenRequestSchema.safeParse(await readBoundedJson(request, MAX_BODY_BYTES));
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
    const outcome = stored.outcome;
    if (!isSandboxTokenDenial(outcome)) {
      return failureResponse(
        new Error('Sandbox mint returned an unexpected outcome'),
        'sandbox_token'
      );
    }
    refused('uts.sandbox_token.refused', outcome, caller.workload);
    return oauthError('access_denied', 403, outcome);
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
  const caller = await admitServiceCaller(
    request,
    deps.callers,
    UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    workload => workload === UTS_SANDBOX_WORKLOAD
  );
  if (caller instanceof Response) return caller;
  if (deps.grants === null) return temporarilyUnavailable();
  const body = SandboxGrantEndRequestSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
  );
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
  deps: SandboxRouteDeps
): Promise<Response | null> {
  if (pathname !== UTS_SANDBOX_GRANT_PATH && pathname !== UTS_SANDBOX_TOKEN_PATH) return null;
  if (pathname === UTS_SANDBOX_GRANT_PATH && request.method === 'DELETE') {
    return await answerEnd(request, deps);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, {
      Allow: pathname === UTS_SANDBOX_GRANT_PATH ? 'POST, DELETE' : 'POST',
    });
  }
  return pathname === UTS_SANDBOX_GRANT_PATH
    ? await answerIssue(request, deps)
    : await answerMint(request, deps);
}
