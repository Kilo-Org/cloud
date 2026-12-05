import {
  LOCAL_STS_ISSUER,
  stsIssuerOf,
  STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { createVerifier, failureResponse, httpJwksSource, type Verifier } from '@kilocode/verify';
import { callerLabel, observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import { logger } from './logger';

/**
 * Which credentials `POST /api/callbacks/execution` accepts (design 6.5, decision D59): the
 * receiver-issued `X-Callback-Token`, an STS service token, or a service binding. The set is closed: a value
 * outside it refuses every callback, never a default. Unset or empty means `legacy-only`, the
 * behaviour before this switch existed. Rollback is a redeploy with it unset.
 */
export const CALLBACK_CREDENTIAL_ACCEPT_MODES = [
  'disabled',
  'legacy-only',
  'legacy-and-sts',
  'sts-only',
  'legacy-and-binding',
  'binding-only',
] as const;
export type CallbackCredentialAcceptMode = (typeof CALLBACK_CREDENTIAL_ACCEPT_MODES)[number];

export type CallbackAcceptance = { legacy: boolean; sts: boolean; binding?: true };

const ACCEPTANCE: Readonly<Record<CallbackCredentialAcceptMode, CallbackAcceptance>> = {
  disabled: { legacy: false, sts: false },
  'legacy-only': { legacy: true, sts: false },
  'legacy-and-sts': { legacy: true, sts: true },
  'sts-only': { legacy: false, sts: true },
  'legacy-and-binding': { legacy: true, sts: false, binding: true },
  'binding-only': { legacy: false, sts: false, binding: true },
};

/** The credentials `mode` admits, or null when the value is outside the closed set. */
export function callbackCredentialAcceptance(mode: string | undefined): CallbackAcceptance | null {
  if (mode === undefined || mode === '') return ACCEPTANCE['legacy-only'];
  return Object.hasOwn(ACCEPTANCE, mode) ? ACCEPTANCE[mode as CallbackCredentialAcceptMode] : null;
}

/**
 * The credentials `POST /api/callbacks/execution` accepts. Production (`ENVIRONMENT=production`)
 * always pins `sts-only`: a stale or missing switch can never re-admit the request-bound callback
 * token there. The switch governs the development environment only.
 */
export function executionCallbackAcceptance(
  env: CallbackCredentialEnv
): CallbackAcceptance | null {
  const mode = env.EXECUTION_CALLBACK_CREDENTIAL_ACCEPT;
  const admitsLegacy =
    mode === undefined || mode === '' || mode === 'legacy-only' || mode === 'legacy-and-sts';
  return callbackCredentialAcceptance(
    env.ENVIRONMENT === 'production' && admitsLegacy ? 'sts-only' : mode
  );
}

/**
 * The execution callback's STS contract, as `STS_SCOPE_REGISTRY` registers it. Cloud Agent Next's
 * sender (`CALLBACK_ROUTES` in services/cloud-agent-next/src/callbacks/callback-auth.ts) asks STS
 * for exactly this audience and scope. STS mints the token only once its policy grants the scope to
 * `cloud-agent-next`.
 */
export const EXECUTION_CALLBACK_STS = STS_WEBHOOK_AGENT_INGEST_EXECUTION_CALLBACK;

/**
 * The one workload that may send the callback. STS policy grants the scope only to it; the route
 * repeats the check, so a policy change alone never opens the route to another caller.
 */
export const EXECUTION_CALLBACK_WORKLOAD = 'cloud-agent-next';

/** The observation label the legacy path records (`verifyCallbackToken`'s scope), for one series. */
const OBSERVATION_ROUTE = 'webhook-execution-callback';

/**
 * This Worker's origin per STS environment, the base of the metadata URL the verifier's challenges
 * name (the verifier requires one; this Worker serves no metadata route). Fixed here, never read
 * from the request. The Worker has a production deployment only.
 */
const RESOURCE_ORIGINS: Readonly<Partial<Record<StsEnvironment, string>>> = {
  production: 'https://hooks.kilosessions.ai',
};

/** The local run's origin: `wrangler dev` on its fixed port, never a deployment. */
const LOCAL_ORIGIN = 'http://localhost:8793';

const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** The Worker vars this check reads, only from its own configuration. */
export type CallbackCredentialEnv = {
  ENVIRONMENT?: string;
  EXECUTION_CALLBACK_CREDENTIAL_ACCEPT?: string;
  /** The one `env` claim STS tokens must carry. */
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
};

type StsConfig = { environment: StsEnvironment; issuer: string; origin: string };

function stsConfig(env: CallbackCredentialEnv): StsConfig | { error: string } {
  const environment = StsEnvironmentSchema.safeParse(env.STS_ENVIRONMENT);
  if (!environment.success) return { error: 'sts_environment' };
  const issuer = stsIssuerOf(environment.data, env.STS_ISSUER);
  if (issuer === null) return { error: 'sts_issuer' };
  const origin = issuer === LOCAL_STS_ISSUER ? LOCAL_ORIGIN : RESOURCE_ORIGINS[environment.data];
  if (origin === undefined) return { error: 'resource_origin' };
  return { environment: environment.data, issuer, origin };
}

const NO_STORE = { 'cache-control': 'no-store' };

/** A configuration error: 500, and the rule only in the log. */
export function callbackAuthMisconfigured(reason: string): Response {
  logger.error('Execution callback credential configuration invalid', { reason });
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

function refused(status: number, reason: string): void {
  // Never the credential or any header: the status and the rule only.
  logger.warn('Execution callback STS credential refused', { status, reason });
}

export type ExecutionCallbackStsCheck = (input: {
  env: CallbackCredentialEnv;
  authorization: string | null;
  waitUntil: (promise: Promise<unknown>) => void;
}) => Promise<Response | null>;

/**
 * The STS check of the execution callback. Create it at module scope: it holds one verifier per
 * environment, built on the first STS request, so its key set serves every later request of the
 * isolate. Returns null when the token is valid, else the final refusal: it never falls back to the
 * callback token.
 */
export function createExecutionCallbackStsCheck(): ExecutionCallbackStsCheck {
  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor(config: StsConfig): Verifier<false> {
    const key = `${config.environment}|${config.issuer}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    // The key set comes from the issuer's own origin: the `STS` binding's `SecretsBroker` entrypoint
    // serves no key set.
    const verifier = createVerifier({
      audience: EXECUTION_CALLBACK_STS.audience,
      environment: config.environment,
      resourceMetadataUrl: `${config.origin}${RESOURCE_METADATA_PATH}`,
      // The registry is the default `STS_SCOPE_REGISTRY`, where this scope is registered.
      sts: { issuer: config.issuer, jwks: httpJwksSource(config.issuer) },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  return async ({ env, authorization, waitUntil }) => {
    const config = stsConfig(env);
    if ('error' in config) return callbackAuthMisconfigured(config.error);
    const scope = EXECUTION_CALLBACK_STS.scope;
    const result = await verifierFor(config).verify(
      authorization,
      { issuer: 'sts', scope },
      { waitUntil }
    );
    if (!result.ok) {
      refused(result.status, result.reason);
      return failureResponse(result);
    }
    const workload = result.caller.kind === 'service' ? result.caller.workload : null;
    if (workload !== EXECUTION_CALLBACK_WORKLOAD) {
      refused(403, 'workload_not_allowed');
      return Response.json(
        { error: 'insufficient_scope', scope },
        {
          status: 403,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${config.origin}${RESOURCE_METADATA_PATH}"`,
          },
        }
      );
    }
    observeInternalAuth('webhook-agent-ingest', OBSERVATION_ROUTE, 'sts', callerLabel(workload));
    return null;
  };
}

/** The execution callback's STS check for this isolate, on the default scope registry. */
export const executionCallbackStsCheck = createExecutionCallbackStsCheck();

/** A request that names both credential families: refuse it, so the weaker one decides nothing. */
export function mixedCredentials(env: CallbackCredentialEnv): Response {
  refused(400, 'mixed_credentials');
  const config = stsConfig(env);
  const metadata =
    'error' in config ? '' : `, resource_metadata="${config.origin}${RESOURCE_METADATA_PATH}"`;
  return Response.json(
    { error: 'invalid_request' },
    {
      status: 400,
      headers: { ...NO_STORE, 'www-authenticate': `Bearer error="invalid_request"${metadata}` },
    }
  );
}
