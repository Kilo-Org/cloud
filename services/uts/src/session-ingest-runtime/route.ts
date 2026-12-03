import {
  SESSION_INGEST_RUNTIME_ACTOR,
  SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
  SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
  SESSION_INGEST_RUNTIME_WRITE_SCOPE,
  SessionIngestRuntimeTokenRequestSchema,
  type SessionIngestRuntimeTokenResponse,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import { NO_VERIFIER_RETRY_SECONDS, type ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import type { RuntimeTokenStore } from './store';

/**
 * The runtime Session Ingest mint at `POST /internal/session-ingest/runtime-tokens` (wire
 * contract in `@kilocode/uts-contracts`, `session-ingest-runtime.ts`).
 *
 * Steps, each refusing before the next costs anything:
 * 1. the switch: off (404) unless `UTS_SESSION_INGEST_RUNTIME_MINT` is `on`;
 * 2. the caller: an STS token for audience `uts` and scope `uts:session-ingest.runtime-mint` of
 *    the one runtime workload;
 * 3. the request: one parent lease, one root session, one organization or null;
 * 4. one SQL statement (src/session-ingest-runtime/store.ts): the parent is live and bound to
 *    exactly that workload, environment, root session and organization;
 * 5. one signer call for the one token, in the signer the parent's id picks.
 *
 * Every refusal of step 4 answers the same `invalid_grant`: the caller learns only that this
 * parent does not mint, and the log line names why.
 */

export type RuntimeTokenService =
  | { status: 'off' }
  | { status: 'on'; store: RuntimeTokenStore | null };

export type RuntimeTokenDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  sign: SignerAccess;
  mint: RuntimeTokenService;
  nowSeconds: () => number;
};

const MAX_BODY_BYTES = 1024;

export async function handleRuntimeTokenRequest(
  request: Request,
  deps: RuntimeTokenDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  if (deps.mint.status !== 'on') return jsonResponse({ error: 'not_found' }, 404);

  const check = await deps.callers(
    request.headers.get('Authorization'),
    SESSION_INGEST_RUNTIME_MINT_STS_SCOPE
  );
  switch (check.status) {
    case 'missing':
    case 'invalid':
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': 'Bearer error="invalid_token"',
      });
    case 'insufficient_scope':
      return jsonResponse({ error: 'insufficient_scope' }, 403, {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${SESSION_INGEST_RUNTIME_MINT_STS_SCOPE}"`,
      });
    case 'unavailable':
      return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
        'Retry-After': String(check.retryAfterSeconds),
      });
    case 'workload_refused':
    case 'verified':
      break;
  }
  if (check.workload !== SESSION_INGEST_RUNTIME_ACTOR) {
    console.warn(
      JSON.stringify({
        event: 'uts.internal.workload_refused',
        scope: SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
        workload: check.workload,
      })
    );
    return jsonResponse({ error: 'insufficient_scope' }, 403);
  }
  const store = deps.mint.store;
  if (store === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  let body: unknown;
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType === 'application/json') {
    const text = await readBoundedText(request.body, MAX_BODY_BYTES);
    if (text !== null) {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }
  }
  const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(body);
  if (!parsed.success) {
    return oauthError('invalid_request', 400, 'the body names parent_id, root_session_id, org_id');
  }
  const { parent_id: parentId, root_session_id: rootSessionId, org_id: orgId } = parsed.data;

  try {
    const stored = await store({
      environment: deps.config.environment,
      workload: check.workload,
      parentId,
      rootSessionId,
      orgId,
      maxLifetimeSeconds: SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
    });
    // The expiry is the statement's absolute one, never past the parent's; this clock only caps
    // the lifetime and refuses an expiry it already sees as past.
    const now = deps.nowSeconds();
    const expiresAt =
      stored.outcome === 'issued'
        ? Math.min(stored.expiresAt, now + SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS)
        : now;
    if (stored.outcome !== 'issued' || expiresAt <= now) {
      console.warn(
        JSON.stringify({
          event: 'uts.session_ingest_runtime.refused',
          reason: stored.outcome === 'issued' ? 'parent_ended' : stored.outcome,
          parent: parentId,
        })
      );
      return oauthError('invalid_grant', 400);
    }

    const claims = UtsAccessTokenClaimsSchema.parse({
      iss: deps.config.endpoints.issuer,
      exp: expiresAt,
      aud: audienceOfScope(SESSION_INGEST_RUNTIME_WRITE_SCOPE),
      sub: stored.accountId,
      client_id: SESSION_INGEST_RUNTIME_ACTOR,
      iat: now,
      jti: stored.tokenId,
      scope: SESSION_INGEST_RUNTIME_WRITE_SCOPE,
      ...(orgId === null ? {} : { org: orgId }),
      act: { sub: SESSION_INGEST_RUNTIME_ACTOR },
      req: SESSION_INGEST_RUNTIME_ACTOR,
      sid: parentId,
      env: deps.config.environment,
      root_session_id: rootSessionId,
    });
    const signed = await deps.sign(parentId, [claims]);
    if (signed.status === 'unavailable') return temporarilyUnavailable();
    if (signed.status === 'misconfigured') return oauthError('server_error', 500);
    const answer: SessionIngestRuntimeTokenResponse = {
      access_token: signed.tokens[0],
      token_type: 'Bearer',
      expires_in: expiresAt - now,
      scope: SESSION_INGEST_RUNTIME_WRITE_SCOPE,
    };
    return jsonResponse(answer, 200, { Pragma: 'no-cache' });
  } catch (error) {
    return failureResponse(error, 'session_ingest_runtime');
  }
}
