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
import type { IdentityStore } from '../db/client';
import type { UtsConfig } from '../env';
import {
  classifyFailure,
  failureResponse,
  oauthError,
  temporarilyUnavailable,
} from '../oauth/errors';
import { readBoundedJsonResult } from '../request-body';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import { type ExchangeService, verifyExchangeCaller } from './endpoint';
import { windowRetryAfter } from '../windows';
import type { ExchangeWindows } from './limits';
import {
  botRuntimeRenewalResponse,
  issueBotRuntimeRenewal,
  readBotRuntimeRenewalLink,
  type BotRuntime,
} from './bot-runtime';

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

async function withSharedStore<Result>(
  deps: RuntimeDelegationDeps,
  work: (store: IdentityStore | undefined) => Promise<Result>
): Promise<Result> {
  const personal = deps.runtime?.store;
  const bot = deps.botRuntime?.store;
  if (personal !== undefined && bot !== undefined) {
    if (personal.withStore !== undefined) return personal.withStore(work);
    if (bot.withStore !== undefined) return bot.withStore(work);
  }
  return work(undefined);
}

type StoreAttempt<Result> = { ok: true; value: Result } | { ok: false };

async function storeAttempt<Result>(
  work: () => Promise<Result>,
  endpoint: string
): Promise<StoreAttempt<Result>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    classifyFailure(error, endpoint);
    return { ok: false };
  }
}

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
    const caller = await verifyExchangeCaller(deps, request, {
      scope: UTS_RUNTIME_DELEGATION_STS_SCOPE,
      workload: UTS_RUNTIME_DELEGATION_ACTOR,
    });
    if (caller instanceof Response) return caller;
    const nowMs = deps.now();
    const callerWait = windowRetryAfter(
      deps.windows.caller,
      UTS_RUNTIME_DELEGATION_LIMITS.caller,
      caller.workload,
      nowMs
    );
    if (callerWait !== null) return slowDown('caller', callerWait);
    const body = await readBoundedJsonResult(request, 1024, { requireJsonContentType: true });
    const parsed = RuntimeDelegationRequestSchema.safeParse(
      body.status === 'ok' ? body.value : undefined
    );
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
      const botRuntime = deps.botRuntime;
      const revoked = await withSharedStore(deps, async store => {
        const personal = await storeAttempt(
          () => (runtime === undefined ? Promise.resolve([]) : runtime.store.revoke(input, store)),
          'runtime_delegation_revoke_personal'
        );
        // A personal lease (or its still-live runtime_lease revocation) owns this id; revoking it
        // in the bot store too would write a spurious tombstone that blocks future registration.
        if (botRuntime === undefined || (personal.ok && personal.value.length !== 0))
          return { personal, bot: undefined };
        return {
          personal,
          bot: await storeAttempt(
            () => botRuntime.store.revoke(input, store),
            'runtime_delegation_revoke_bot'
          ),
        };
      }).then(
        value => ({ ok: true as const, value }),
        error => {
          classifyFailure(error, 'runtime_delegation_revoke_store');
          return { ok: false as const };
        }
      );
      if (!revoked.ok) return temporarilyUnavailable();
      const { personal, bot } = revoked.value;
      const personalEntries = personal.ok ? personal.value : null;
      const personalPublished =
        personalEntries !== null &&
        (runtime === undefined ||
          personalEntries.length === 0 ||
          (await runtime.publish(personalEntries)) === 'published');
      const botRevoked = bot !== undefined && bot.ok ? bot.value : null;
      const botPublished =
        botRuntime === undefined ||
        bot === undefined ||
        (botRevoked !== null &&
          (botRevoked.entries.length === 0 ||
            (await botRuntime.publish(botRevoked.entries)) === 'published'));
      if (!personalPublished || !botPublished) return temporarilyUnavailable();
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    // A lease renews under the Cloud Agent delegation pepper, so renewal needs that runtime.
    if (runtime === undefined) return oauthError('invalid_grant', 400);
    const pepper = await runtime.pepper(id);
    if (pepper === null) return temporarilyUnavailable();
    const now = Math.floor(deps.now() / 1000);
    const botRuntime = deps.botRuntime;
    const renewal = await withSharedStore(deps, async store => {
      const authorized = await runtime.store.renew(
        {
          ...input,
          pepper,
          issuedAt: new Date(now * 1000),
          maxLifetimeSeconds: UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
        },
        store
      );
      if (authorized !== null || botRuntime === undefined)
        return { kind: 'personal' as const, authorized };
      return {
        kind: 'bot' as const,
        runtime: botRuntime,
        link: await readBotRuntimeRenewalLink(botRuntime, id, store),
      };
    });
    if (renewal.kind === 'bot') {
      const botRenewal = await issueBotRuntimeRenewal(
        renewal.runtime,
        id,
        pepper,
        deps.now,
        renewal.link
      );
      return botRuntimeRenewalResponse(renewal.runtime, id, deps.now, botRenewal);
    }
    const authorized = renewal.authorized;
    if (authorized === null) return oauthError('invalid_grant', 400);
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
