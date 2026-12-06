import { timingSafeEqual } from '@kilocode/encryption';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD,
  STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
  STS_CLOUD_AGENT_NEXT_SESSION_UPDATE,
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import {
  BALANCE_BYPASS_AUTHORIZATION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { internalCredentialAcceptance } from '@kilocode/worker-utils/internal-service-receiver';
import { readCloudAgentNextSecret } from './secrets.js';
import type { Env } from './types.js';

/** The STS audience of this Worker (design 6.5); every `STS_CLOUD_AGENT_NEXT_*` scope belongs to it. */
export const CLOUD_AGENT_NEXT_STS_AUDIENCE = STS_CLOUD_AGENT_NEXT_SESSION_PREPARE.audience;

export const INTERNAL_API_KEY_HEADER = 'x-internal-api-key';
export const SKIP_BALANCE_CHECK_HEADER = 'x-skip-balance-check';

/**
 * One action's STS contract: its one registered scope (`STS_CLOUD_AGENT_NEXT_*`) and the workloads
 * that may call it. STS policy grants the scope to these workloads; the receiver repeats the
 * check, so a policy change alone never opens an action to another caller.
 */
export type ServiceContract = {
  scope: `${typeof CLOUD_AGENT_NEXT_STS_AUDIENCE}:${string}`;
  workloads: readonly string[];
};

/** The STS workload of code-review-infra (services/code-review-infra/wrangler.jsonc). */
const CODE_REVIEW_WORKLOAD = 'kilo-code-review-worker';
const WEBHOOK_WORKLOAD = 'cloudflare-webhook-agent-ingest';

/** The tRPC procedures behind `internalApiProtectedProcedure`, one action scope each. */
export const INTERNAL_PROCEDURES = {
  prepareSession: {
    scope: STS_CLOUD_AGENT_NEXT_SESSION_PREPARE.scope,
    workloads: ['web', CODE_REVIEW_WORKLOAD, 'security-auto-analysis', WEBHOOK_WORKLOAD],
  },
  /** code-review-infra only; web never calls it. */
  updateSession: {
    scope: STS_CLOUD_AGENT_NEXT_SESSION_UPDATE.scope,
    workloads: [CODE_REVIEW_WORKLOAD],
  },
  /** web only. */
  cleanupSession: { scope: STS_CLOUD_AGENT_NEXT_SESSION_CLEANUP.scope, workloads: ['web'] },
} as const satisfies Record<string, ServiceContract>;

/**
 * The balance bypass alone, in its own header: it never authorizes an action, and an action token
 * never authorizes a bypass. web and code-review-infra send `x-skip-balance-check`.
 */
export const BALANCE_BYPASS = {
  scope: STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS.scope,
  workloads: ['web', CODE_REVIEW_WORKLOAD],
} as const satisfies ServiceContract;

export const ORG_PENDING_INTERACTIONS_FORWARD = {
  scope: STS_CLOUD_AGENT_NEXT_ORG_PENDING_INTERACTIONS_FORWARD.scope,
  workloads: ['web'],
} as const satisfies ServiceContract;

const INITIATE_BALANCE_BYPASS = {
  ...BALANCE_BYPASS,
  workloads: [...BALANCE_BYPASS.workloads, WEBHOOK_WORKLOAD],
} as const satisfies ServiceContract;

/**
 * This Worker's canonical origin in each STS environment. Fixed here, never read from the request.
 * Only production deploys one: `cloud-agent-next-staging` shares production's database and secret,
 * so an STS mode there refuses with 500.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://cloud-agent-next.kilosessions.ai',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8794';

/**
 * The protected resource STS service tokens address: the internal service surface at
 * `<origin>/internal`. Its RFC 9728 metadata lives at the path-suffixed well-known URL, so the root
 * `/.well-known/oauth-protected-resource` stays free for a future user-token resource.
 */
const INTERNAL_RESOURCE_PATH = '/internal';
export const INTERNAL_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${INTERNAL_RESOURCE_PATH}`;

export type StsResource = {
  environment: StsEnvironment;
  /** The `iss` the verifier requires and the base of its key-set URL. */
  issuer: string;
  /** RFC 9728 `resource`. */
  resource: string;
  /** The metadata URL every STS challenge names. */
  metadataUrl: string;
};

/**
 * The STS resource of the configured `STS_ENVIRONMENT` and `STS_ISSUER`, or the configuration
 * error. A local run names the loopback issuer `sts-local` serves and its own origin.
 */
export function stsResource(
  environment: string | undefined,
  issuer: string | undefined = undefined
): StsResource | { error: string } {
  const parsed = StsEnvironmentSchema.safeParse(environment);
  if (!parsed.success) return { error: 'sts_environment' };
  const resolved = stsIssuerOf(parsed.data, issuer);
  if (resolved === null) return { error: 'sts_issuer' };
  const origin = resolved === LOCAL_STS_ISSUER ? LOCAL_ORIGIN : RESOURCE_ORIGINS[parsed.data];
  if (origin === undefined) return { error: 'resource_origin' };
  return {
    environment: parsed.data,
    issuer: resolved,
    resource: `${origin}${INTERNAL_RESOURCE_PATH}`,
    metadataUrl: `${origin}${INTERNAL_RESOURCE_METADATA_PATH}`,
  };
}

const NO_STORE = { 'cache-control': 'no-store' };

export function logMisconfigured(reason: string): void {
  console.error(JSON.stringify({ event: 'cloud_agent_next_internal_auth_misconfigured', reason }));
}

/** Never the credential: a fixed route or procedure label, the status and the rule only. */
export function logStsRefusal(route: string, status: number, reason: string): void {
  console.warn(
    JSON.stringify({ event: 'cloud_agent_next_internal_sts_refused', route, status, reason })
  );
}

/** The pre-phase-4 comparison: `INTERNAL_API_SECRET` against the `x-internal-api-key` value. */
export async function checkInternalApiKey(
  provided: string | null | undefined,
  env: Env,
  executionCtx: SecretsExecutionContext | undefined
): Promise<'unconfigured' | 'mismatch' | 'match'> {
  const expected = await readCloudAgentNextSecret(env, 'INTERNAL_API_SECRET', executionCtx).catch(
    () => undefined
  );
  if (!expected) return 'unconfigured';
  return provided && timingSafeEqual(provided, expected) ? 'match' : 'mismatch';
}

export type ServiceTokenVerdict =
  | { ok: true; workload: string }
  | { ok: false; status: number; reason: string; response: Response };

/**
 * Checks one STS service token (`Bearer <jwt>`) against one contract: issuer and `env` of the
 * configured `STS_ENVIRONMENT`, audience `cloud-agent-next`, exactly the contract's scope, and a
 * service caller in its workload list. Never throws for a bad token or an unavailable key set.
 * Create at module scope: it holds one verifier per environment, so the key set is shared.
 */
export function createServiceTokenVerifier() {
  const verifiers = new Map<string, Verifier<false>>();

  return async function verifyServiceToken(
    env: Pick<Env, 'STS_ENVIRONMENT' | 'STS_ISSUER'>,
    credential: string | null,
    contract: ServiceContract,
    executionCtx: SecretsExecutionContext | undefined
  ): Promise<ServiceTokenVerdict> {
    const config = stsResource(env.STS_ENVIRONMENT, env.STS_ISSUER);
    if ('error' in config) {
      logMisconfigured(config.error);
      return {
        ok: false,
        status: 500,
        reason: config.error,
        response: Response.json(
          { error: 'server_misconfigured' },
          { status: 500, headers: NO_STORE }
        ),
      };
    }
    const verifierKey = `${config.environment}|${config.issuer}`;
    let verifier = verifiers.get(verifierKey);
    if (verifier === undefined) {
      const { issuer } = config;
      // The key set comes from the issuer's own origin; the STS binding serves no key set.
      verifier = createVerifier({
        audience: CLOUD_AGENT_NEXT_STS_AUDIENCE,
        environment: config.environment,
        resourceMetadataUrl: config.metadataUrl,
        sts: { issuer, jwks: httpJwksSource(issuer) },
      });
      verifiers.set(verifierKey, verifier);
    }
    const result = await verifier.verify(
      credential,
      { issuer: 'sts', scope: contract.scope },
      {
        waitUntil: promise => {
          if (executionCtx) executionCtx.waitUntil(promise);
          else void promise.catch(() => undefined);
        },
      }
    );
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        reason: result.reason,
        response: failureResponse(result),
      };
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    const localDriver =
      config.issuer === LOCAL_STS_ISSUER &&
      workload === 'dev-stack' &&
      (contract.scope === INTERNAL_PROCEDURES.prepareSession.scope ||
        contract.scope === INTERNAL_PROCEDURES.updateSession.scope ||
        contract.scope === BALANCE_BYPASS.scope);
    if (workload === null || (!contract.workloads.includes(workload) && !localDriver)) {
      return {
        ok: false,
        status: 403,
        reason: 'workload_not_allowed',
        response: Response.json(
          { error: 'insufficient_scope', scope: contract.scope },
          {
            status: 403,
            headers: {
              ...NO_STORE,
              'www-authenticate': `Bearer error="insufficient_scope", scope="${contract.scope}", resource_metadata="${config.metadataUrl}"`,
            },
          }
        ),
      };
    }
    return { ok: true, workload };
  };
}

export const verifyServiceToken = createServiceTokenVerifier();

/**
 * The refusal headers that must reach the HTTP answer even when the refusal is thrown out of a
 * tRPC procedure. The challenge, retry hint and no-store directive are facts about the credential,
 * not about the procedure envelope.
 */
export function serviceTokenRefusalCause(response: Response): {
  kind: 'service_token_refused';
  headers: Record<string, string>;
} {
  const headers: Record<string, string> = {};
  for (const name of ['www-authenticate', 'retry-after', 'cache-control']) {
    const value = response.headers.get(name);
    if (value !== null) headers[name] = value;
  }
  return { kind: 'service_token_refused', headers };
}

/** Reads the headers `serviceTokenRefusalCause` put on a thrown error's cause. */
export function serviceTokenRefusalHeaders(cause: unknown): Record<string, string> | null {
  if (typeof cause !== 'object' || cause === null) return null;
  if (!('kind' in cause) || cause.kind !== 'service_token_refused') return null;
  if (!('headers' in cause)) return null;
  const headers: unknown = cause.headers;
  if (typeof headers !== 'object' || headers === null) return null;
  const found: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') found[name] = value;
  }
  return found;
}

/**
 * How a requested balance bypass (`x-skip-balance-check: true`) was decided:
 * - `legacy`: the pre-phase-4 shared-secret comparison decided it, unchanged;
 * - `sts`: a valid `balance.bypass` token in its own header admitted it;
 * - `refused`: an STS rule refused it, logged with a fixed reason; the caller runs the normal
 *   balance checks.
 */
export type BalanceBypassDecision =
  | { kind: 'legacy'; admitted: boolean }
  | { kind: 'sts'; workload: string }
  | { kind: 'refused'; reason: string };

/**
 * Decides a requested balance bypass. Call it only when the skip header is `true`.
 *
 * `legacy-only` (the default) runs exactly the old comparison. In an STS mode the bypass needs a
 * valid `balance.bypass` token in its own header, and:
 * - with a verified action (`actionWorkload`, set only after the action token passed), the bypass
 *   token must name that same workload;
 * - an action token on the request that did not admit an action never falls back to the
 *   user-only rule (`unverified_action_credential`);
 * - with no action token, the request must carry an authenticated user (`userId` and `authToken`
 *   from the user Bearer); a bypass token alone admits nothing;
 * - with no action token, a delegated Cloud Agent authority bearer never admits a bypass
 *   (`delegated_authority`): its balance belongs to the parent, and only an STS-admitted action of
 *   the same workload (prepareSession under an authority) may skip that check;
 * - the shared secret never grants it beside the bypass token (mixed), nor after an
 *   STS-admitted action.
 * Success logs the user and the verified workload; a refusal logs a fixed reason. Never token data.
 */
export async function decideBalanceBypass(input: {
  site: 'balance' | 'authority_preflight';
  /** The single, non-batched tRPC call, when decided by the balance middleware. */
  procedure?: string;
  request: Request;
  env: Env;
  executionCtx: SecretsExecutionContext | undefined;
  userId: string | undefined;
  authToken: string | undefined;
  /** The user Bearer carried a Cloud Agent parent authority (authMiddleware's `cloudAgentAuthority`). */
  delegatedAuthority: boolean;
  actionWorkload?: string;
}): Promise<BalanceBypassDecision> {
  const refuse = (reason: string): BalanceBypassDecision => {
    console.warn(
      JSON.stringify({ event: 'cloud_agent_next_balance_bypass_refused', site: input.site, reason })
    );
    return { kind: 'refused', reason };
  };
  const acceptance = internalCredentialAcceptance(input.env.INTERNAL_CREDENTIAL_ACCEPT, {
    production: input.env.ENVIRONMENT === 'production',
  });
  if (acceptance === null) {
    logMisconfigured('accept_mode');
    return refuse('accept_mode');
  }
  const headers = input.request.headers;
  if (
    acceptance.sts &&
    input.actionWorkload === undefined &&
    headers.has(INTERNAL_SERVICE_AUTHORIZATION_HEADER)
  ) {
    return refuse('unverified_action_credential');
  }
  const credential = acceptance.sts ? headers.get(BALANCE_BYPASS_AUTHORIZATION_HEADER) : null;
  if (credential === null) {
    if (input.actionWorkload !== undefined) return refuse('missing_bypass_credential');
    if (!acceptance.legacy) {
      return refuse(acceptance.sts ? 'missing_bypass_credential' : 'accept_disabled');
    }
    const key = await checkInternalApiKey(
      headers.get(INTERNAL_API_KEY_HEADER),
      input.env,
      input.executionCtx
    );
    return { kind: 'legacy', admitted: key === 'match' };
  }
  if (headers.has(INTERNAL_API_KEY_HEADER)) return refuse('mixed_credentials');
  if (input.actionWorkload === undefined) {
    if (!input.userId || !input.authToken) return refuse('missing_user_context');
    if (input.delegatedAuthority) return refuse('delegated_authority');
  }
  const verdict = await verifyServiceToken(
    input.env,
    credential,
    input.site === 'balance' && input.procedure === 'initiateFromKilocodeSessionV2'
      ? INITIATE_BALANCE_BYPASS
      : BALANCE_BYPASS,
    input.executionCtx
  );
  if (!verdict.ok) return refuse(verdict.reason);
  if (input.actionWorkload !== undefined && verdict.workload !== input.actionWorkload) {
    return refuse('workload_mismatch');
  }
  console.log(
    JSON.stringify({
      event: 'cloud_agent_next_balance_bypass_admitted',
      site: input.site,
      subject: input.userId,
      workload: verdict.workload,
    })
  );
  return { kind: 'sts', workload: verdict.workload };
}
