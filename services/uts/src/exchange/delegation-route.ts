import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  RuntimeDelegationRequestSchema,
  type TokenExchangeResponse,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_LIMITS,
  type RuntimeDelegationSlowDown,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import type { ExchangeService } from './endpoint';
import { type ExchangeWindows, windowRetryAfter } from './limits';
import { renewBotRuntime, type BotRuntime } from './bot-runtime';

function slowDown(limit: RuntimeDelegationSlowDown['limit'], wait: number): Response {
  return jsonResponse({ error: 'slow_down', limit }, 429, {
    'Retry-After': String(wait),
    Pragma: 'no-cache',
  });
}

type RuntimeDelegationDeps = {
  config: UtsConfig;
  callers: ServiceTokenVerifier;
  runtime: ExchangeService['runtime'];
  botRuntime?: BotRuntime;
  sign: SignerAccess;
  now: () => number;
  windows: ExchangeWindows;
};

export async function handleRuntimeDelegation(
  request: Request,
  operation: 'renew' | 'revoke',
  deps: RuntimeDelegationDeps
): Promise<Response> {
  // Revocation can use the workspace store even when both workspace issuers are off.
  const runtime = deps.runtime;
  if (runtime === undefined && deps.botRuntime === undefined) {
    return jsonResponse({ error: 'not_found' }, 404);
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  try {
    const caller = await deps.callers(
      request.headers.get('Authorization'),
      UTS_RUNTIME_DELEGATION_STS_SCOPE
    );
    if (caller.status === 'unavailable') return temporarilyUnavailable();
    if (caller.status !== 'verified' || caller.workload !== UTS_RUNTIME_DELEGATION_ACTOR) {
      return oauthError('invalid_client', 401, undefined, { 'WWW-Authenticate': 'Bearer' });
    }
    const nowMs = deps.now();
    const callerWait = windowRetryAfter(
      deps.windows.caller,
      UTS_RUNTIME_DELEGATION_LIMITS.caller,
      caller.workload,
      nowMs
    );
    if (callerWait !== null) return slowDown('caller', callerWait);
    let body: unknown;
    const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType === 'application/json') {
      const text = await readBoundedText(request.body, 1024);
      if (text !== null) {
        try {
          body = JSON.parse(text);
        } catch {
          return oauthError('invalid_request', 400);
        }
      }
    }
    const parsed = RuntimeDelegationRequestSchema.safeParse(body);
    if (!parsed.success) return oauthError('invalid_request', 400);
    const id = parsed.data.delegation_id.toLowerCase();
    const delegationWait = windowRetryAfter(
      deps.windows.subject,
      UTS_RUNTIME_DELEGATION_LIMITS.delegation,
      id,
      nowMs
    );
    if (delegationWait !== null) return slowDown('delegation', delegationWait);
    const input = { id, actor: caller.workload, environment: deps.config.environment };
    if (operation === 'revoke') {
      const [personalResult, botResult] = await Promise.allSettled([
        runtime === undefined ? Promise.resolve([]) : runtime.store.revoke(input),
        deps.botRuntime === undefined
          ? Promise.resolve({ entries: [] })
          : deps.botRuntime.store.revoke(input),
      ]);
      const personalPublished =
        personalResult.status === 'fulfilled' &&
        (runtime === undefined ||
          personalResult.value.length === 0 ||
          (await runtime.publish(personalResult.value)) === 'published');
      const botPublished =
        botResult.status === 'fulfilled' &&
        (deps.botRuntime === undefined ||
          (botResult.value !== null &&
            (botResult.value.entries.length === 0 ||
              (await deps.botRuntime.publish(botResult.value.entries)) === 'published')));
      if (!personalPublished || !botPublished) return temporarilyUnavailable();
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    // A lease renews under the Cloud Agent delegation pepper, so renewal needs that runtime.
    if (runtime === undefined) return oauthError('invalid_grant', 400);
    const pepper = await runtime.pepper(id);
    if (pepper === null) return temporarilyUnavailable();
    const now = Math.floor(deps.now() / 1000);
    const authorized = await runtime.store.renew({
      ...input,
      pepper,
      issuedAt: new Date(now * 1000),
      maxLifetimeSeconds: UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
    });
    if (authorized === null) {
      return deps.botRuntime === undefined
        ? oauthError('invalid_grant', 400)
        : await renewBotRuntime(deps.botRuntime, id, pepper, deps.now);
    }
    if (authorized.outcome === 'pepper_unavailable') return temporarilyUnavailable();
    const claims = UtsAccessTokenClaimsSchema.parse({
      iss: deps.config.endpoints.issuer,
      aud: KILO_GATEWAY_AUDIENCE,
      sub: authorized.account_id,
      client_id: authorized.client_id,
      iat: now,
      exp: now + authorized.lifetime_seconds,
      jti: authorized.token_id,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      sid: authorized.grant_id,
      dlg: id,
      act: { sub: caller.workload },
      ...(authorized.org_id === null ? {} : { org: authorized.org_id }),
      env: deps.config.environment,
    });
    const signed = await deps.sign(authorized.grant_id, [claims]);
    if (signed.status === 'unavailable') return temporarilyUnavailable();
    if (signed.status === 'misconfigured') return oauthError('server_error', 500);
    const expiresIn = Math.floor((claims.exp * 1000 - deps.now()) / 1000);
    if (expiresIn <= 0) return temporarilyUnavailable();
    const response: TokenExchangeResponse = {
      access_token: signed.tokens[0],
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      expires_in: expiresIn,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    };
    return jsonResponse(response, 200, { Pragma: 'no-cache' });
  } catch (error) {
    return failureResponse(error, 'runtime_delegation');
  }
}
