import type { GcpFederatedBinding } from '@kilocode/encryption';
import {
  workerBrokerProofFromEnv,
  workerSecretsFor,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; WORKER_ENV?: string };

export function stsBrokerProof(env: StsBrokerEnv) {
  const development = env.WORKER_ENV === 'development';
  return workerBrokerProofFromEnv(
    env,
    development ? 'git-token-service-dev' : 'git-token-service',
    env.WORKER_ENV
  );
}

/**
 * Every secret this Worker can read from STS, by its bundle name (canonical names, no
 * environment suffix). `NEXTAUTH_SECRET`, `GITHUB_APP_CLIENT_SECRET`, and `GITLAB_CLIENT_SECRET`
 * resolve from `/shared`; every other name resolves from `/workloads/git-token-service`.
 * services/sts/policy/git-token-service.yaml grants the production reads. `NEXTAUTH_SECRET` serves
 * the legacy shared-key arm only, and production pins admission to STS, so no production path
 * reads it; a rollback that re-admits the shared key must restore that grant first, because every
 * read goes over STS.
 *
 * Config-like identifiers stay on `env`: the GitHub client and app ids, `GITLAB_CLIENT_ID`, the
 * public `BITBUCKET_CLIENT_ID` and the active key ids and public keys name no credential.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
  BITBUCKET_CLIENT_SECRET: 'BITBUCKET_CLIENT_SECRET',
  GITHUB_APP_PRIVATE_KEY: 'GITHUB_APP_PRIVATE_KEY',
  GITHUB_LITE_APP_PRIVATE_KEY: 'GITHUB_LITE_APP_PRIVATE_KEY',
  GITHUB_APP_CLIENT_SECRET: 'GITHUB_APP_CLIENT_SECRET',
  GITLAB_CLIENT_SECRET: 'GITLAB_CLIENT_SECRET',
} as const;

export type GitTokenServiceSecretName = keyof typeof BINDINGS;

type DevSecretBinding = string | { get(): Promise<string> };

type DevRsaPrivateKeyName =
  | 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
  | 'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY'
  | 'USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS';

export type DevRsaPrivateKeyEnv = { KMS_GCP?: GcpFederatedBinding } & Partial<
  Record<DevRsaPrivateKeyName, DevSecretBinding>
>;

export function readDevRsaPrivateKey(
  env: DevRsaPrivateKeyEnv,
  name: DevRsaPrivateKeyName
): string | Promise<string> {
  if (env.KMS_GCP) throw new Error('Legacy RSA keys are not supported with Cloud KMS');
  return readDevBinding(env[name], name);
}

function readDevBinding(value: DevSecretBinding | undefined, name: string) {
  if (value === undefined) throw new Error(`${name} is not configured`);
  return typeof value === 'string' ? value : value.get();
}

export type GitTokenServiceSecretsEnv = StsBrokerEnv &
  Partial<Record<GitTokenServiceSecretName, DevSecretBinding>> & {
    GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
    WORKER_ENV?: string;
    STS?: BundleBinding;
  };

/**
 * The raw dev profile reads its existing bindings. Production and the isolated dev renderer
 * read only STS. The request's `ctx` keeps bundle revalidation alive.
 */
export async function readGitTokenServiceSecret(
  env: GitTokenServiceSecretsEnv,
  name: GitTokenServiceSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.WORKER_ENV === 'development' && env.GIT_TOKEN_DEV_SECRET_BINDINGS === 'true') {
    return readDevBinding(env[BINDINGS[name]], name);
  }

  const binding = env.STS;
  return workerSecretsFor(binding, { brokerProof: stsBrokerProof(env) }).get(name, ctx);
}
