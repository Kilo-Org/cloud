import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads over STS, by its STS bundle name (design 4.7: canonical names,
 * no environment suffix) mapped to the binding local development reads instead. Both resolve from
 * `/shared`; services/sts/policy/security-auto-analysis.yaml grants them.
 */
const BINDINGS = {
  CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

export type SecurityAutoAnalysisSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[SecurityAutoAnalysisSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `ENVIRONMENT` fixes where every read goes. `production` reads the bundle over the `STS` service
 * binding and never falls back to the Secrets Store: a failed bundle read fails the read.
 * `development` (local `wrangler dev`) reads the Secrets Store bindings. Any other value, an
 * absent one included, reads neither and refuses.
 */
export type SecurityAutoAnalysisSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  /** The pre-STS shared secret of the legacy Web push; no STS bundle grants it. */
  INTERNAL_API_SECRET?: LegacySecretValue;
  ENVIRONMENT?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** The source `ENVIRONMENT` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<SecurityAutoAnalysisSecretsEnv, 'ENVIRONMENT'>
): SecretsSource | undefined {
  switch (env.ENVIRONMENT) {
    case 'production':
      return 'sts';
    case 'development':
      return 'secrets-store';
    default:
      return undefined;
  }
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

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
    throw new Error('ENVIRONMENT must be "production" or "development"');
  }
  if (source === 'sts') {
    const binding = env.STS;
    if (binding === undefined) {
      throw new Error('production requires the STS service binding');
    }
    return readBundleSecret(binding, name, ctx);
  }
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

function readBundleSecret(
  binding: BundleBinding,
  name: SecurityAutoAnalysisSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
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
    throw new Error('INTERNAL_API_SECRET is only served by the development Secrets Store profile');
  }
  const value = env.INTERNAL_API_SECRET;
  if (value === undefined) throw new Error('INTERNAL_API_SECRET is not configured');
  return typeof value === 'string' ? value : value.get();
}
