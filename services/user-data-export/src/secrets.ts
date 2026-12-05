import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `INTERNAL_API_SECRET` and
 * `NEXTAUTH_SECRET` resolve from `/shared`; the R2 key pair resolves from
 * `/workloads/user-data-export`. services/sts/policy/user-data-export.yaml grants the three
 * production reads. `INTERNAL_API_SECRET` serves the non-production shared-key arm only:
 * production pins admission and discovery to STS, so no production path reads it, and a rollback
 * that re-admits the shared key must restore that grant first, because every read goes over STS.
 */
export const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
} as const;

export type UserDataExportSecretName = keyof typeof BINDINGS;

export type UserDataExportSecretsEnv = {
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Runtime reads use the STS bundle. The invoking request or queue batch keeps any
 * revalidation it starts alive via `ctx`.
 */
export async function readUserDataExportSecret(
  env: UserDataExportSecretsEnv,
  name: UserDataExportSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const binding = env.STS;
  if (binding === undefined) throw new Error('the STS service binding is missing');
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}
