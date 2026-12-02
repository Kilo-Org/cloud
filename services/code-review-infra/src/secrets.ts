import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/** Canonical shared bundle names mapped to the original Worker bindings for rollback. */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
  CODE_REVIEW_WORKER_AUTH_TOKEN: 'BACKEND_AUTH_TOKEN',
} as const;

export type CodeReviewInfraSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[CodeReviewInfraSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `ENVIRONMENT` fixes the deployed source: `production` reads the bundle over the `STS` service
 * binding and never the legacy binding. Every other environment (the local dev stack) keeps the
 * source `SECRETS_SOURCE` names: `secrets-store` reads the binding the deployment holds, `sts`
 * reads the bundle. An absent selector means `secrets-store`; any other value refuses every read.
 * A failed bundle read fails the read; it never falls back.
 */
export type CodeReviewInfraSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  ENVIRONMENT?: string;
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/**
 * The source `ENVIRONMENT` fixes: production has no selector and always reads the bundle. Outside
 * production, fails closed on an unrecognised selector instead of guessing a source.
 */
export function secretsSource(
  env: Pick<CodeReviewInfraSecretsEnv, 'ENVIRONMENT' | 'SECRETS_SOURCE'>
): SecretsSource {
  if (env.ENVIRONMENT === 'production') return 'sts';
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  if (source !== 'secrets-store' && source !== 'sts') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request, queue batch or Durable Object): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
 */
export async function readCodeReviewInfraSecret(
  env: CodeReviewInfraSecretsEnv,
  name: CodeReviewInfraSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (secretsSource(env) === 'sts') {
    const binding = env.STS;
    if (binding === undefined) {
      throw new Error('the STS source is selected but the STS service binding is missing');
    }
    return readBundleSecret(binding, name, ctx);
  }
  return readSecretsStoreSecret(env, name);
}

/**
 * Reads one secret from the STS bundle over `binding`, whatever `SECRETS_SOURCE` selects, through
 * the isolate's one client for that binding. The serving read above and the source comparison
 * (src/secrets-compare.ts) share that client and its bundle.
 */
export async function readBundleSecret(
  binding: BundleBinding,
  name: CodeReviewInfraSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}

/** Reads one secret from its legacy binding, whatever `SECRETS_SOURCE` selects. */
export async function readSecretsStoreSecret(
  env: CodeReviewInfraSecretsEnv,
  name: CodeReviewInfraSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}
