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
export type GitTokenServiceSecretName =
  | 'NEXTAUTH_SECRET'
  | 'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY'
  | 'BITBUCKET_CLIENT_ID'
  | 'BITBUCKET_CLIENT_SECRET'
  | 'GITHUB_APP_PRIVATE_KEY'
  | 'GITHUB_LITE_APP_PRIVATE_KEY'
  | 'GITHUB_APP_CLIENT_SECRET'
  | 'GITLAB_CLIENT_SECRET'
  | 'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY'
  | 'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY';

export type GitTokenServiceSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the bundle and returns it as stored, empty included, so every caller
 * keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the Worker
 * request or RPC method): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readGitTokenServiceSecret(
  env: GitTokenServiceSecretsEnv,
  name: GitTokenServiceSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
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
