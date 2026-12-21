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
import { readBoundedJsonResult } from '../request-body';
import { jsonResponse } from '../responses';
import {
  NO_VERIFIER_RETRY_SECONDS,
  admitServiceCaller,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import { slowDown } from '../exchange/endpoint';
import { type ExchangeWindows, exchangeRetryAfter, newExchangeWindows } from '../exchange/limits';
import type { SignerAccess } from '../token/mint';
import type { RuntimeTokenStore } from './store';

/**
 * The runtime Session Ingest mint at `POST /internal/session-ingest/runtime-tokens` (wire
 * contract in `@kilocode/uts-contracts`, `session-ingest-runtime.ts`).
 *
 * Steps, each refusing before the next costs anything:
 * 1. the caller: an STS token for audience `uts` and scope `uts:session-ingest.runtime-mint` of
 *    the one runtime workload;
 * 2. the request: one parent lease, one root session, one organization or null;
 * 3. the store (src/session-ingest-runtime/store.ts): for an organization parent, a
 *    pre-transaction live parent-binding and organization membership lookup; then a
 *    shared-subject-locked transaction that verifies the parent binding and account standing,
 *    evaluates membership and expiry, and writes the audit row;
 * 4. one signer call for the one token, in the signer the parent's id picks.
 *
 * Every refusal of step 3 answers the same `invalid_grant`: the caller learns only that this
 * parent does not mint, and the log line names why.
 */

export type RuntimeTokenDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  sign: SignerAccess;
  /** Null until the identity store's primary config is bound; every call then answers 503. */
  mint: RuntimeTokenStore | null;
  nowSeconds: () => number;
  /** Per-isolate caller attempt budget, charged before the store. */
  windows?: ExchangeWindows;
};

/** This isolate's runtime-mint budgets when the caller wires none. */
const RUNTIME_TOKEN_WINDOWS = newExchangeWindows();

const MAX_BODY_BYTES = 1024;

export async function handleRuntimeTokenRequest(
  request: Request,
  deps: RuntimeTokenDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  const caller = await admitServiceCaller(
    request,
    deps.callers,
    SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
    workload => workload === SESSION_INGEST_RUNTIME_ACTOR
  );
  if (caller instanceof Response) return caller;
  const callerWait = exchangeRetryAfter(
    deps.windows ?? RUNTIME_TOKEN_WINDOWS,
    'caller',
    caller.workload,
    Date.now()
  );
  if (callerWait !== null) return slowDown('caller', callerWait);
  const store = deps.mint;
  if (store === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }

  const body = await readBoundedJsonResult(request, MAX_BODY_BYTES, {
    requireJsonContentType: true,
  });
  const parsed = SessionIngestRuntimeTokenRequestSchema.safeParse(
    body.status === 'ok' ? body.value : undefined
  );
  if (!parsed.success) {
    return oauthError('invalid_request', 400, 'the body names parent_id, root_session_id, org_id');
  }
  const { parent_id: parentId, root_session_id: rootSessionId, org_id: orgId } = parsed.data;

  try {
    const stored = await store({
      environment: deps.config.environment,
      workload: caller.workload,
      parentId,
      rootSessionId,
      orgId,
      maxLifetimeSeconds: SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS,
    });
    // The expiry is the statement's absolute one, never past the parent's; the lifetime cap is
    // anchored to the same DB mint time as `iat` so both claims share one clock. This clock only
    // refuses an expiry it already sees as past (or one not strictly after `iat`).
    const now = deps.nowSeconds();
    const issuedAt = stored.outcome === 'issued' ? (stored.issuedAt ?? now) : now;
    const expiresAt =
      stored.outcome === 'issued'
        ? Math.min(stored.expiresAt, issuedAt + SESSION_INGEST_RUNTIME_TOKEN_MAX_LIFETIME_SECONDS)
        : now;
    if (stored.outcome !== 'issued' || expiresAt <= now || expiresAt <= issuedAt) {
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
      iat: issuedAt,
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
      expires_in: expiresAt - issuedAt,
      scope: SESSION_INGEST_RUNTIME_WRITE_SCOPE,
    };
    return jsonResponse(answer, 200, { Pragma: 'no-cache' });
  } catch (error) {
    return failureResponse(error, 'session_ingest_runtime');
  }
}
