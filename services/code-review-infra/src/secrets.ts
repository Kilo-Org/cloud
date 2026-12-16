import {
  brokerProofFromEnv,
  readLegacyBinding,
  secretsSource as sharedSecretsSource,
  workerSecretsFor,
  type BundleBinding,
  type LegacySecretValue,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export function stsBrokerProof(env: StsBrokerEnv) {
  const environment = env.ENVIRONMENT === 'development' ? 'development' : 'production';
  return brokerProofFromEnv(env, 'kilo-code-review-worker', environment);
}

/**
 * Canonical shared bundle names mapped to the original Worker bindings. Production reads the
 * bundle; the bindings serve the `secrets-store` selector outside it. `INTERNAL_API_SECRET` has no
 * production read: `ENVIRONMENT=production` pins the Cloud Agent Next caller to `sts`, so no
 * request reads it, and the policy grants nothing. A rollback that re-admits the shared key in
 * production must restore that grant first, because production reads every secret over STS and
 * the retained plain binding does not serve it there.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
} as const;

export type CodeReviewInfraSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[CodeReviewInfraSecretName];

/**
 * `ENVIRONMENT` fixes the deployed source: `production` reads the bundle over the `STS` service
 * binding and never the legacy binding. Every other environment (the local dev stack) keeps the
 * source `SECRETS_SOURCE` names: `secrets-store` reads the binding the deployment holds, `sts`
 * reads the bundle. An absent selector means `secrets-store`; any other value refuses every read.
 * A failed bundle read fails the read; it never falls back.
 */
export type CodeReviewInfraSecretsEnv = StsBrokerEnv &
  Partial<Record<BindingName, LegacySecretValue>> & {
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
  const source = sharedSecretsSource({
    ENVIRONMENT: env.ENVIRONMENT,
    SECRETS_SOURCE: env.SECRETS_SOURCE ?? 'secrets-store',
  });
  if (source === undefined) {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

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
    return workerSecretsFor(env.STS, { brokerProof: stsBrokerProof(env) }).get(name, ctx);
  }
  return readLegacyBinding(env, BINDINGS[name]);
}
