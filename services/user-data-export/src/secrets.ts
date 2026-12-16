import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `INTERNAL_API_SECRET` and
 * `NEXTAUTH_SECRET` resolve from `/shared`; the R2 key pair resolves from
 * `/workloads/user-data-export`. services/sts/policy/user-data-export.yaml grants the three
 * production reads. `INTERNAL_API_SECRET` serves the non-production legacy send arm only:
 * production pins the outbound dispatch, and every inbound admission and the discovery document,
 * to STS, so no production path reads it, and a rollback that re-admits the shared key must
 * restore that grant first, because every read goes over STS.
 */
export const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  USER_DATA_EXPORT_DISPATCH_SECRET: 'USER_DATA_EXPORT_DISPATCH_SECRET',
  CLIENT_GEO_HASH_KEY: 'CLIENT_GEO_HASH_KEY',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
} as const;

export type UserDataExportSecretName = keyof typeof BINDINGS;

export type UserDataExportSecretsEnv = BrokerProofEnv & {
  STS?: BundleBinding;
  /** The deployment environment for STS and UTS. */
  WORKER_ENV?: string;
  /** A local binding; production reads the same name over `STS`. */
  CLIENT_GEO_HASH_KEY?: string;
};

export function userDataExportBrokerProof(
  env: Pick<UserDataExportSecretsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'>
) {
  return brokerProofFromEnv(
    env,
    'user-data-export',
    env.WORKER_ENV === 'development' ? 'development' : 'production'
  );
}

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
  return workerSecretsFor(binding, { brokerProof: userDataExportBrokerProof(env) }).get(name, ctx);
}

/**
 * A dedicated secret that is not provisioned yet reads as `undefined`, so its caller keeps the
 * legacy NEXTAUTH_SECRET behavior until the value lands in the bundle.
 */
export async function readOptionalUserDataExportSecret(
  env: UserDataExportSecretsEnv,
  name: UserDataExportSecretName,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  const value = await readUserDataExportSecret(env, name, ctx).catch(() => undefined);
  return value !== undefined && value.length > 0 ? value : undefined;
}

/**
 * The key of the privacy-safe client network hash, read only where a line is about to be written.
 * Absent (unprovisioned, or no STS bundle locally) yields `undefined`, so the log omits
 * `clientIpHash` instead of falling back to a publicly enumerable digest; a failed read never
 * fails the request it describes.
 */
export async function clientGeoHashKey(
  env: UserDataExportSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  if (env.CLIENT_GEO_HASH_KEY !== undefined && env.CLIENT_GEO_HASH_KEY.length > 0) {
    return env.CLIENT_GEO_HASH_KEY;
  }
  try {
    return await readUserDataExportSecret(env, 'CLIENT_GEO_HASH_KEY', ctx);
  } catch {
    return undefined;
  }
}
