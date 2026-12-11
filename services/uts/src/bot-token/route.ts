import {
  type BotTokenDenial,
  BotTokenRequestSchema,
  type BotTokenResponse,
  UTS_BOT_TOKEN_MINT_SCOPE,
  CiBotTokenRequestSchema,
  isGatewayCiBotWorkload,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import { type ExchangeWindows, exchangeRetryAfter, newExchangeWindows } from '../exchange/limits';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import type { ScopeRegistry } from '../scopes/policy';
import {
  NO_VERIFIER_RETRY_SECONDS,
  callerFailure,
  serviceTokenFailure,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import { type BotTokenPolicy, botTokenLifetimeSeconds } from './policy';
import type { BotTokenAccess } from './store';

/**
 * The bot-token mint at `POST /internal/bot-tokens` (design 5.3, 6.5). Wire contract in
 * `@kilocode/uts-contracts`, `bot-token.ts`.
 *
 * Steps, each refusing before the next costs anything:
 * 1. the switch: without policies the route is not offered (404);
 * 2. the caller: an STS token for audience `uts` and scope `uts:bot-token.mint` (`@kilocode/verify`
 *    in the deployed entry), from a workload that has at least one policy;
 * 3. the request: one bot account, one audience and one scope of that audience; the caller's
 *    policy for that account must grant the scope. These refusals write a log line, no row;
 * 4. one SQL statement (src/bot-token/store.ts): the account is active and an active owner or
 *    member of the policy's organization in a role the scope allows, and the audit row;
 * 5. one signer call for the one token, signed in the object its `jti` picks.
 */

/**
 * The mint as the environment configures it. `store` is null until the environment binds its
 * identity store, and every call then answers 503.
 */
export type BotTokenService =
  | { status: 'off' }
  | { status: 'misconfigured'; problems: readonly string[] }
  | { status: 'on'; policies: readonly BotTokenPolicy[]; store: BotTokenAccess | null };

export type BotTokenDeps = {
  config: UtsConfig;
  /** The STS token check; it admits any service workload, and the policies narrow it. */
  callers: ServiceTokenVerifier;
  scopes: ScopeRegistry;
  sign: SignerAccess;
  mint: BotTokenService;
  nowSeconds: () => number;
  /** The per-workload mint budget; this isolate's own unless a caller passes one. */
  windows?: ExchangeWindows;
};

/** This isolate's mint budget per calling workload. */
const MINT_WINDOWS = newExchangeWindows();

/** A bot-token request names an account, an audience and a scope: nothing needs more. */
const MAX_BODY_BYTES = 4 * 1024;

/** Logs a refusal of a known caller; the denials of the statement also write their audit row. */
function refused(reason: 'scope_not_granted' | BotTokenDenial, workload: string, account: string) {
  console.warn(JSON.stringify({ event: 'uts.bot_token.refused', reason, workload, account }));
}

/** Answers `POST /internal/bot-tokens` (`UTS_BOT_TOKEN_PATH`). */
export async function handleBotTokenRequest(
  request: Request,
  deps: BotTokenDeps
): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }

  // 1. The switch.
  const { mint } = deps;
  if (mint.status === 'misconfigured') {
    console.error(
      JSON.stringify({ event: 'uts.bot_token.misconfigured', problems: mint.problems })
    );
  }
  if (mint.status !== 'on') return jsonResponse({ error: 'not_found' }, 404);

  // 2. The caller.
  const check = await deps.callers(request.headers.get('Authorization'), UTS_BOT_TOKEN_MINT_SCOPE);
  if (check.status !== 'verified' && check.status !== 'workload_refused') {
    return serviceTokenFailure(check, UTS_BOT_TOKEN_MINT_SCOPE);
  }
  const workload = check.workload;
  const policies =
    check.status === 'verified' && workload !== null
      ? mint.policies.filter(policy => policy.workload === workload)
      : [];
  if (check.status !== 'verified' || workload === null || policies.length === 0) {
    console.warn(
      JSON.stringify({
        event: 'uts.internal.workload_refused',
        scope: UTS_BOT_TOKEN_MINT_SCOPE,
        workload,
      })
    );
    return callerFailure(check);
  }
  if (mint.store === null) {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(NO_VERIFIER_RETRY_SECONDS),
    });
  }
  // The workload's budget is charged before the body is read or the store is reached.
  const wait = exchangeRetryAfter(deps.windows ?? MINT_WINDOWS, 'caller', workload, Date.now());
  if (wait !== null) {
    return jsonResponse({ error: 'slow_down', limit: 'caller' }, 429, {
      'Retry-After': String(wait),
    });
  }

  // 3. The request.
  const ci = isGatewayCiBotWorkload(workload);
  const raw = await readBoundedJson(request, MAX_BODY_BYTES);
  const body = ci ? CiBotTokenRequestSchema.safeParse(raw) : BotTokenRequestSchema.safeParse(raw);
  if (!body.success) {
    return oauthError(
      'invalid_request',
      400,
      ci ? 'the body names audience and scope' : 'the body names account, audience and scope'
    );
  }
  const { audience, scope } = body.data;
  const account = 'account' in body.data ? body.data.account : undefined;
  if (audienceOfScope(scope) !== audience) {
    return oauthError('invalid_target', 400, 'audience must be the audience of the scope');
  }
  const policy = ci
    ? policies.length === 1
      ? policies[0]
      : undefined
    : policies.find(candidate => candidate.account === account);
  if (policy === undefined) {
    if (typeof account === 'string') refused('unknown_account', workload, account);
    return oauthError('access_denied', 403, 'unknown_account');
  }
  const accountId = policy.account;
  const entry = deps.scopes(scope);
  if (entry === null || !policy.scopes.includes(scope)) {
    refused('scope_not_granted', workload, accountId);
    return oauthError('invalid_scope', 400, 'the policy does not grant this scope');
  }
  const lifetimeSeconds = botTokenLifetimeSeconds(policy, entry);

  // 4. The statement.
  const nowSeconds = deps.nowSeconds();
  let stored;
  try {
    stored = await mint.store(store =>
      store.mint({
        environment: deps.config.environment,
        workload,
        accountId,
        orgId: policy.org,
        scope,
        lifetimeSeconds,
      })
    );
  } catch (error) {
    return failureResponse(error, 'bot_token');
  }
  if (stored.outcome !== 'issued') {
    refused(stored.outcome, workload, accountId);
    return oauthError('access_denied', 403, stored.outcome);
  }

  // 5. The signer call.
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: deps.config.endpoints.issuer,
    exp: nowSeconds + lifetimeSeconds,
    aud: audience,
    sub: accountId,
    client_id: workload,
    iat: nowSeconds,
    jti: stored.tokenId,
    scope,
    org: policy.org,
    req: workload,
    env: deps.config.environment,
    bot_user: true,
  });
  const signed = await deps.sign(stored.tokenId, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') return oauthError('server_error', 500);
  const answer: BotTokenResponse = {
    access_token: signed.tokens[0],
    token_type: 'Bearer',
    expires_in: lifetimeSeconds,
    audience,
    scope,
  };
  return jsonResponse(answer, 200, { Pragma: 'no-cache' });
}
