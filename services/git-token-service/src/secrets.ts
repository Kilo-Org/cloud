import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET`, `GITHUB_APP_CLIENT_SECRET` and `GITLAB_CLIENT_SECRET`
 * resolve from `/shared`; every other name resolves from `/workloads/git-token-service`.
 * services/sts/policy/git-token-service.yaml grants them all.
 *
 * Config-like identifiers stay on `env`: the GitHub client and app ids, `GITLAB_CLIENT_ID` and the
 * active key ids and public keys name no credential.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  SCM_SESSION_CAPABILITY_ENCRYPTION_KEY: 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
  BITBUCKET_CLIENT_ID: 'BITBUCKET_CLIENT_ID',
  BITBUCKET_CLIENT_SECRET: 'BITBUCKET_CLIENT_SECRET',
  GITHUB_APP_PRIVATE_KEY: 'GITHUB_APP_PRIVATE_KEY',
  GITHUB_LITE_APP_PRIVATE_KEY: 'GITHUB_LITE_APP_PRIVATE_KEY',
  GITHUB_APP_CLIENT_SECRET: 'GITHUB_APP_CLIENT_SECRET',
  GITLAB_CLIENT_SECRET: 'GITLAB_CLIENT_SECRET',
  BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY: 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY',
  USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY: 'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY',
} as const;

export type GitTokenServiceSecretName = keyof typeof BINDINGS;

type DevSecretBinding = string | { get(): Promise<string> };

export type GitTokenServiceSecretsEnv = Partial<
  Record<GitTokenServiceSecretName, DevSecretBinding>
> & {
  GIT_TOKEN_DEV_SECRET_BINDINGS?: string;
  WORKER_ENV?: string;
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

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
    const binding = BINDINGS[name];
    const value = env[binding];
    if (value === undefined) throw new Error(`${binding} is not configured`);
    return typeof value === 'string' ? value : value.get();
  }

  const binding = env.STS;
  if (binding === undefined) {
    throw new Error('the STS service binding is missing');
  }
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}
