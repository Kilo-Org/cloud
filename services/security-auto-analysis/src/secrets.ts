import {
  createWorkerBrokerProof,
  readLegacyBinding,
  SecretUnavailableError,
  secretsSource as sharedSecretsSource,
  workerSecretsFor,
  type BundleBinding,
  type LegacySecretValue,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export type Env = CloudflareEnv & StsBrokerEnv;

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'security-auto-analysis',
  env => env.ENVIRONMENT
);

/**
 * Every secret this Worker reads over STS, by its STS bundle name (design 4.7: canonical names,
 * no environment suffix) mapped to the binding local development reads instead. Both resolve from
 * `/shared`; services/sts/policy/security-auto-analysis.yaml grants them.
 */
const BINDINGS = WORKER_SECRET_CONTRACTS['security-auto-analysis'].bindings;

export type SecurityAutoAnalysisSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[SecurityAutoAnalysisSecretName];

/**
 * Production callback credentials share one `/shared` row with `web` and the Code Review Worker.
 * The canonical row is preferred; the legacy name is read only as a rollout fallback.
 */
const CANONICAL_STS_NAMES: Partial<Record<SecurityAutoAnalysisSecretName, string>> =
  WORKER_SECRET_CONTRACTS['security-auto-analysis'].canonicalStsNames;

/**
 * `ENVIRONMENT` fixes where every read goes. `production` reads the bundle over the `STS` service
 * binding and never falls back to the Secrets Store: a failed bundle read fails the read.
 * `development` (local `wrangler dev`) reads the Secrets Store bindings. Any other value, an
 * absent one included, reads neither and refuses.
 */
export type SecurityAutoAnalysisSecretsEnv = StsBrokerEnv &
  Partial<Record<BindingName, LegacySecretValue>> & {
    /** The pre-STS shared secret of the legacy Web push; no STS bundle grants it. */
    INTERNAL_API_SECRET?: LegacySecretValue;
    ENVIRONMENT?: string;
    STS?: BundleBinding;
  };

export type SecretsSource = 'secrets-store' | 'sts';

export const SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES = {
  unsupportedEnvironment: 'ENVIRONMENT must be "production" or "development"',
  missingStsBinding: 'production requires the STS service binding',
  internalApiSecretUnavailable:
    'INTERNAL_API_SECRET is only served by the development Secrets Store profile',
} as const;

/** The source `ENVIRONMENT` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<SecurityAutoAnalysisSecretsEnv, 'ENVIRONMENT'>
): SecretsSource | undefined {
  return sharedSecretsSource({ ENVIRONMENT: env.ENVIRONMENT });
}

/**
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request, queue batch or Durable Object): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
 */
export async function readSecurityAutoAnalysisSecret(
  env: SecurityAutoAnalysisSecretsEnv,
  name: SecurityAutoAnalysisSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const source = secretsSource(env);
  if (source === undefined) {
    throw new Error(SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES.unsupportedEnvironment);
  }
  if (source === 'secrets-store') return readLegacyBinding(env, BINDINGS[name]);
  if (env.STS === undefined) {
    throw new Error(SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES.missingStsBinding);
  }
  const secrets = workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) });
  const canonical = CANONICAL_STS_NAMES[name];
  if (canonical === undefined) return secrets.get(name, ctx);
  const { values, missing } = await secrets.getMany([canonical, name], ctx);
  const canonicalValue = values[canonical];
  if (canonicalValue !== undefined) return canonicalValue;
  const legacyValue = values[name];
  if (legacyValue !== undefined) return legacyValue;
  const canonicalMissing = missing.has(canonical);
  throw new SecretUnavailableError(
    canonicalMissing || missing.has(name) ? 'missing' : 'not_granted',
    { secretName: canonicalMissing ? canonical : name }
  );
}

/**
 * The legacy shared secret the development Web push presents. Production pins the lifecycle push
 * to STS, so no STS bundle grants it (services/sts/policy/security-auto-analysis.yaml); only the
 * development Secrets Store profile serves it, and every other environment refuses the read.
 */
export async function readSecurityAutoAnalysisInternalApiSecret(
  env: SecurityAutoAnalysisSecretsEnv
): Promise<string> {
  if (secretsSource(env) !== 'secrets-store') {
    throw new Error(
      SECURITY_AUTO_ANALYSIS_SECRET_CONFIG_ERROR_MESSAGES.internalApiSecretUnavailable
    );
  }
  return readLegacyBinding(env, 'INTERNAL_API_SECRET');
}
