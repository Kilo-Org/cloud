import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_SANDBOX_PAT_LOOKUP,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  DISCORD_RUN_STREAM_PATHS,
  SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
  UTS_ACCOUNT_AUDIENCE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_BOT_TOKEN_MINT_SCOPE,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_GRANTS_LIVE_WORKLOADS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_INTERNAL_WORKLOADS,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_EXCHANGE_POLICY,
  UTS_PREVIEW_SESSION_ISSUE_SCOPE,
  UTS_PREVIEW_SESSION_VERIFY_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_SANDBOX_WORKLOAD,
  UTS_SUBJECT_OPERATIONS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
  UTS_WORK_GRANT_DERIVE_SCOPE,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  UTS_SIGNUP_JA4_SCOPE,
  utsExchangeRules,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import {
  createVerifier,
  httpJwksSource,
  type JwksSource,
  type VerifyFailure,
  type Verifier,
} from '@kilocode/verify';
import { z } from 'zod';
import type { WaitUntil } from './db/client';
import type { UtsConfig } from './env';
import type { StsCallerVerifier } from './exchange/endpoint';
import type { ServiceTokenVerifier } from './subjects/service-tokens';

const exchangeActors = (environment: UtsEnvironment) =>
  Object.entries(UTS_EXCHANGE_POLICY)
    .filter(([, rules]) => rules?.some(rule => rule.environments.includes(environment)))
    .map(([actor]) => actor);

/** Internal routes are admitted separately; exchange admission is derived from the actor policy. */
export const STS_CALLER_WORKLOADS: Readonly<
  Record<UtsEnvironment, { exchange: readonly string[]; internal: readonly string[] }>
> = {
  production: { exchange: exchangeActors('production'), internal: [] },
  staging: { exchange: exchangeActors('staging'), internal: [...UTS_INTERNAL_WORKLOADS] },
  development: { exchange: exchangeActors('development'), internal: [...UTS_INTERNAL_WORKLOADS] },
};

/**
 * The narrow production admissions for the Web identity routes, plus the audited git-forge
 * migration mint the flag-gated Web backfill calls.
 */
const PRODUCTION_WEB_WORKLOAD = 'web';
const PRODUCTION_WEB_SCOPES: ReadonlySet<string> = new Set([
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
]);
const WEB_AUTHORITY_SCOPES: ReadonlySet<string> = new Set([
  UTS_AUTHORITY_SCOPE,
  ...Object.values(UTS_SUBJECT_OPERATIONS).map(operation => operation.scope),
]);
const discordStreamScopes = Object.values(DISCORD_RUN_STREAM_PATHS);

/** The sandbox grant and runtime handle route scopes: Cloud Agent only. */
const SANDBOX_SCOPES: ReadonlySet<string> = new Set([
  UTS_SANDBOX_GRANT_ISSUE_SCOPE,
  UTS_SANDBOX_TOKEN_MINT_SCOPE,
  UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
  UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
]);

/** Exact caller and scope checks for restricted internal routes. */
function internalAdmission(
  environment: UtsEnvironment,
  workload: string,
  routeScope: string,
  tokenScope: string
): boolean {
  if (
    routeScope === UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE ||
    routeScope === UTS_SIGNUP_JA4_SCOPE
  ) {
    return workload === PRODUCTION_WEB_WORKLOAD && tokenScope === routeScope;
  }
  if (discordStreamScopes.some(scope => scope === routeScope)) {
    return (
      environment !== 'staging' &&
      tokenScope === routeScope &&
      workload ===
        (routeScope === DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/issue']
          ? 'web'
          : 'cloud-agent-next')
    );
  }
  if (routeScope === UTS_BOT_RUNTIME_ISSUE_SCOPE) {
    return (
      tokenScope === routeScope &&
      workload === UTS_RUNTIME_DELEGATION_ACTOR &&
      environment !== 'staging'
    );
  }
  if (routeScope === UTS_WORK_GRANT_DERIVE_SCOPE) {
    return (
      tokenScope === routeScope &&
      (workload === 'security-auto-analysis' || workload === 'kilo-code-review-worker') &&
      utsExchangeRules(workload).some(rule => rule.environments.includes(environment))
    );
  }
  if (routeScope === UTS_WORK_GRANT_REVOKE_SCOPE) {
    return (
      tokenScope === routeScope &&
      ((workload === PRODUCTION_WEB_WORKLOAD && environment === 'production') ||
        utsExchangeRules(workload).some(
          rule => rule.source !== 'access_token' && rule.environments.includes(environment)
        ))
    );
  }
  // The grant liveness read admits exactly the notifications Worker and the web app, in every
  // environment.
  if (routeScope === UTS_GRANTS_LIVE_SCOPE) {
    return (
      UTS_GRANTS_LIVE_WORKLOADS.some(allowed => allowed === workload) && tokenScope === routeScope
    );
  }
  if (routeScope === STS_UTS_SANDBOX_PAT_LOOKUP.scope) {
    return workload === UTS_SANDBOX_WORKLOAD && tokenScope === routeScope;
  }
  if (SANDBOX_SCOPES.has(routeScope)) {
    return workload === UTS_SANDBOX_WORKLOAD && tokenScope === routeScope;
  }
  if (
    routeScope === UTS_PREVIEW_SESSION_ISSUE_SCOPE ||
    routeScope === UTS_PREVIEW_SESSION_VERIFY_SCOPE
  ) {
    return workload === UTS_SANDBOX_WORKLOAD && tokenScope === routeScope;
  }
  if (routeScope === UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE) {
    return workload === PRODUCTION_WEB_WORKLOAD && tokenScope === routeScope;
  }
  // The staff writes on the identity store — the emergency signing-key removal and the
  // credential-recovery clear — are production emergency actions: only the admin console's
  // workload, in production, with exactly that scope.
  if (routeScope === UTS_KEYS_REVOKE_KID_SCOPE || routeScope === UTS_RECOVERY_CLEAR_SCOPE) {
    return (
      environment === 'production' &&
      workload === PRODUCTION_WEB_WORKLOAD &&
      tokenScope === routeScope
    );
  }
  // The audited git-forge migration is a production Web route: the environment's internal
  // workload list admits `web` on every staged route, so the scope is refused here by name.
  if (routeScope === UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE && environment === 'staging') {
    return false;
  }
  if (STS_CALLER_WORKLOADS[environment].internal.includes(workload)) return true;
  return (
    environment === 'production' &&
    workload === PRODUCTION_WEB_WORKLOAD &&
    tokenScope === routeScope &&
    (PRODUCTION_WEB_SCOPES.has(routeScope) || WEB_AUTHORITY_SCOPES.has(routeScope))
  );
}

// Local STS uses the staging token format, but has a separate loopback issuer and key set.
function stsEnvironmentOf(environment: UtsEnvironment): StsEnvironment {
  return environment === 'development' ? 'staging' : environment;
}

/** The STS scopes of audience `uts`: the broker exchange and every `/internal/` route. */
const UTS_STS_SCOPES = [
  ...new Set([
    UTS_TOKEN_EXCHANGE_STS_SCOPE,
    UTS_RUNTIME_DELEGATION_STS_SCOPE,
    ...Object.values(UTS_SUBJECT_OPERATIONS).map(operation => operation.scope),
    UTS_ACCOUNT_IMPORT_SCOPE,
    UTS_ACCOUNT_CHECK_SCOPE,
    UTS_AUTHORITY_SCOPE,
    UTS_BOT_TOKEN_MINT_SCOPE,
    UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
    UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
    UTS_SIGNUP_JA4_SCOPE,
    UTS_BOT_RUNTIME_ISSUE_SCOPE,
    UTS_GRANTS_LIVE_SCOPE,
    UTS_SANDBOX_GRANT_ISSUE_SCOPE,
    UTS_SANDBOX_TOKEN_MINT_SCOPE,
    UTS_RUNTIME_HANDLE_ISSUE_SCOPE,
    UTS_RUNTIME_HANDLE_VERIFY_SCOPE,
    UTS_PREVIEW_SESSION_ISSUE_SCOPE,
    UTS_PREVIEW_SESSION_VERIFY_SCOPE,
    UTS_RECOVERY_CLEAR_SCOPE,
    SESSION_INGEST_RUNTIME_MINT_STS_SCOPE,
    ...discordStreamScopes,
    UTS_WORKFLOW_TOKEN_MINT_SCOPE,
    UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    UTS_WORK_GRANT_DERIVE_SCOPE,
    UTS_WORK_GRANT_REVOKE_SCOPE,
    UTS_KEYS_REVOKE_KID_SCOPE,
    STS_UTS_PAT_LOOKUP.scope,
    STS_UTS_BOT_KEY_LOOKUP.scope,
    STS_UTS_SANDBOX_PAT_LOOKUP.scope,
  ]),
];

/** How long a caller waits while the STS key set cannot be read and verify names no wait. */
const KEY_SET_RETRY_SECONDS = 30;

/** verify's `Retry-After`: whole seconds, at least 1. */
const RetryAfterSchema = z.coerce.number().int().positive();

/** One verifier per isolate and environment, so its key-set cache serves every request. */
let held: { key: string; verifier: Verifier<false> } | null = null;

function verifierFor(config: UtsConfig, jwks: (issuer: string) => JwksSource): Verifier<false> {
  const environment = stsEnvironmentOf(config.environment);
  const issuer = config.environment === 'development' ? LOCAL_STS_ISSUER : STS_ISSUERS[environment];
  const key = `${environment}|${issuer}`;
  if (held?.key !== key) {
    held = {
      key,
      verifier: createVerifier({
        audience: UTS_ACCOUNT_AUDIENCE,
        environment,
        resourceMetadataUrl: `${config.endpoints.issuer}/.well-known/oauth-protected-resource`,
        sts: {
          issuer,
          jwks: jwks(issuer),
          scopeRegistry: { [UTS_ACCOUNT_AUDIENCE]: { scopes: UTS_STS_SCOPES } },
        },
      }),
    };
  }
  return held.verifier;
}

/** Drops the isolate's verifier; tests only. */
export function resetStsCallerVerifier(): void {
  held = null;
}

async function verifyBearer(
  config: UtsConfig,
  ctx: WaitUntil,
  jwks: (issuer: string) => JwksSource,
  authorization: string,
  scope: string
) {
  const request = new Request(config.endpoints.issuer, { headers: { authorization } });
  return await verifierFor(config, jwks).verify(
    request,
    { issuer: 'sts', scope },
    { waitUntil: promise => ctx.waitUntil(promise) }
  );
}

/**
 * A failure the caller cannot fix: the STS key set (or another dependency) did not answer (503), or
 * verify refused to call it again yet (429).
 */
function isUnavailable(failure: VerifyFailure): boolean {
  return failure.status === 503 || failure.status === 429;
}

/** The wait verify set on the failure, or the default when it names none. */
function retryAfterOf(failure: VerifyFailure): number {
  const parsed = RetryAfterSchema.safeParse(failure.headers['retry-after']);
  return parsed.success ? parsed.data : KEY_SET_RETRY_SECONDS;
}

/**
 * The deployed STS checks: `@kilocode/verify` against this environment's STS issuer and key set,
 * audience `uts`, one route scope, and the environment's workload allow-lists. An unreadable key
 * set fails closed: `unavailable`, never admitted. `stsCallers` is null where no workload may
 * call the exchange. `botTokenCallers` admits any service workload: the bot-token policies
 * (`BOT_TOKEN_POLICIES`, src/bot-token/policy.ts) are that route's allow-list.
 */
export function deployedStsCallers(
  config: UtsConfig,
  ctx: WaitUntil,
  jwks: (issuer: string) => JwksSource = httpJwksSource
): {
  serviceTokens: ServiceTokenVerifier;
  botTokenCallers: ServiceTokenVerifier;
  patLookupCallers: ServiceTokenVerifier;
  sandboxPatLookupCallers: ServiceTokenVerifier;
  runtimeDelegationCallers: ServiceTokenVerifier;
  stsCallers: StsCallerVerifier | null;
} {
  const workloads = STS_CALLER_WORKLOADS[config.environment];
  const serviceTokenCheck =
    (
      admits: (workload: string, routeScope: string, tokenScope: string) => boolean
    ): ServiceTokenVerifier =>
    async (authorization, scope) => {
      if (authorization === null) return { status: 'missing' };
      const result = await verifyBearer(config, ctx, jwks, authorization, scope);
      if (!result.ok) {
        if (isUnavailable(result)) {
          return { status: 'unavailable', retryAfterSeconds: retryAfterOf(result) };
        }
        if (result.reason === 'missing_credential') return { status: 'missing' };
        return { status: result.status === 403 ? 'insufficient_scope' : 'invalid' };
      }
      if (result.caller.kind !== 'service') return { status: 'workload_refused', workload: null };
      // An STS verifier always answers an access token; read the token's one scope, which verify
      // already required to equal the route's, for the production admission below.
      if (
        result.credential !== 'access_token' ||
        !admits(result.caller.workload, scope, result.claims.scope)
      ) {
        return { status: 'workload_refused', workload: result.caller.workload };
      }
      return { status: 'verified', workload: result.caller.workload };
    };
  return {
    serviceTokens: serviceTokenCheck((workload, routeScope, tokenScope) =>
      internalAdmission(config.environment, workload, routeScope, tokenScope)
    ),
    botTokenCallers: serviceTokenCheck(() => true),
    patLookupCallers: serviceTokenCheck((_, routeScope, tokenScope) => routeScope === tokenScope),
    sandboxPatLookupCallers: serviceTokenCheck((workload, routeScope, tokenScope) =>
      internalAdmission(config.environment, workload, routeScope, tokenScope)
    ),
    runtimeDelegationCallers: serviceTokenCheck(
      (workload, scope) =>
        workload === UTS_RUNTIME_DELEGATION_ACTOR &&
        scope === UTS_RUNTIME_DELEGATION_STS_SCOPE &&
        workloads.exchange.includes(workload)
    ),
    // An environment that admits no exchange caller does not offer the exchange
    // (`unsupported_grant_type`, and no `token-exchange` in its metadata).
    stsCallers:
      workloads.exchange.length === 0
        ? null
        : async token => {
            const result = await verifyBearer(
              config,
              ctx,
              jwks,
              `Bearer ${token}`,
              UTS_TOKEN_EXCHANGE_STS_SCOPE
            );
            if (!result.ok) return { status: isUnavailable(result) ? 'unavailable' : 'invalid' };
            if (
              result.caller.kind !== 'service' ||
              !workloads.exchange.includes(result.caller.workload)
            ) {
              return { status: 'invalid' };
            }
            return {
              status: 'verified',
              caller: { workload: result.caller.workload, scope: UTS_TOKEN_EXCHANGE_STS_SCOPE },
            };
          },
  };
}
