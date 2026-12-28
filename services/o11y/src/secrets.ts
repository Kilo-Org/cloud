import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

/**
 * Names read from the STS bundle, derived from the shared worker secret contract.
 * `O11Y_KILO_GATEWAY_CLIENT_SECRET` is not one of them: the admin
 * routes became STS-only (#13678), so the policy grants no gateway client secret and nothing here
 * asks STS for it.
 */
export const BINDINGS = WORKER_SECRET_CONTRACTS.o11y.bindings;

export type O11ySecretName = keyof typeof BINDINGS;

/**
 * Every read goes through the STS bundle over the service binding: production binds `sts`, and
 * `wrangler dev --env local` binds `sts-local`, so a local run reads the local broker and never the
 * production one.
 */
export type O11ySecretsEnv = {
  STS: BundleBinding;
  O11Y_ENVIRONMENT?: 'local';
  /**
   * This Worker's per-workload `SecretsBroker` caller HMAC key (caller `o11y`), held as its
   * own Worker secret. Absent until provisioned: the dormant canary then sends no proof and
   * STS runs its legacy path.
   */
  STS_BROKER_CALLER_HMAC_KEY?: string;
};

/** The source holds no value, or an empty one, for a secret o11y reads. */
export class SecretNotConfiguredError extends Error {
  constructor(name: O11ySecretName) {
    super(`${name} secret is not configured`);
    this.name = 'SecretNotConfiguredError';
  }
}

/** Resolves a non-empty value; an empty bundle value throws `SecretNotConfiguredError`. */
export async function readO11ySecret(
  env: O11ySecretsEnv,
  name: O11ySecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const value = await workerSecretsFor(env.STS, {
    brokerProof: brokerProofFromEnv(
      env,
      'o11y',
      env.O11Y_ENVIRONMENT === 'local' ? 'development' : 'production'
    ),
  }).get(name, ctx);
  if (!value) throw new SecretNotConfiguredError(name);
  return value;
}

export function readO11yAnalyticsToken(
  env: O11ySecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return readO11ySecret(
    env,
    env.O11Y_ENVIRONMENT === 'local' ? 'O11Y_CF_AE_API_TOKEN' : 'CF_ANALYTICS_ENGINE_TOKEN',
    ctx
  );
}
