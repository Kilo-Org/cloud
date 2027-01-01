import {
  brokerProofFromEnv,
  mapSecretReadFailure,
  SecretUnavailableError,
  workerSecretsFor,
  WorkerSecretsConfigError,
  type BrokerProofEnv,
  type BundleBinding,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` resolves from `/shared`; `SESSION_SYNC_SECRET`
 * resolves from `/workloads/session-sync`. services/sts/policy/session-sync.yaml grants them.
 * The erasure route stopped reading `INTERNAL_API_SECRET` (#13653), so the policy grants no shared
 * internal secret and nothing here asks STS for it.
 */
const BINDINGS = WORKER_SECRET_CONTRACTS['session-sync'].bindings;

export type SessionSyncSecretName = keyof typeof BINDINGS;
type LegacyBindingName = (typeof BINDINGS)[SessionSyncSecretName];
type SecretBinding = { get(): Promise<string> };

export type SessionSyncSecretsEnv = BrokerProofEnv &
  Partial<Record<LegacyBindingName, string | SecretBinding>> & {
    ENVIRONMENT?: string;
    SESSION_SYNC_LOCAL_SECRET_BINDINGS?: string;
    STS?: BundleBinding;
  };

const localValues = new WeakMap<SecretBinding, string>();
const encoder = new TextEncoder();

/**
 * Raw local development and the isolated loadtest renderer (`scripts/perf-render.mjs`,
 * `ENVIRONMENT=staging`) keep direct secret bindings and cache rules. Production and the isolated
 * dev renderer read only STS. `ctx` keeps bundle revalidation alive.
 */
export async function readSessionSyncSecret(
  env: SessionSyncSecretsEnv,
  name: SessionSyncSecretName,
  ctx?: SecretsExecutionContext,
  minBytes?: number
): Promise<string> {
  if (
    env.ENVIRONMENT === 'staging' ||
    (env.ENVIRONMENT === 'development' && env.SESSION_SYNC_LOCAL_SECRET_BINDINGS === 'true')
  ) {
    const bindingName = BINDINGS[name];
    const value = env[bindingName];
    if (value === undefined) throw new Error(`${bindingName} is not configured`);
    if (typeof value === 'string') return value;

    const cached = localValues.get(value);
    if (cached !== undefined) return cached;
    const resolved = await value.get();
    if (
      resolved !== '' &&
      (minBytes === undefined || encoder.encode(resolved).length >= minBytes)
    ) {
      localValues.set(value, resolved);
    }
    return resolved;
  }

  return workerSecretsFor(env.STS, {
    brokerProof: brokerProofFromEnv(
      env,
      'session-sync',
      env.ENVIRONMENT === 'development' ? 'development' : 'production'
    ),
  }).get(name, ctx);
}

/**
 * Attribute a failed optional secret read without exposing raw messages, stacks, or values.
 */
function logClientGeoHashKeyReadFailure(error: unknown): void {
  const errorName =
    error instanceof SecretUnavailableError
      ? 'SecretUnavailableError'
      : error instanceof WorkerSecretsConfigError
        ? 'WorkerSecretsConfigError'
        : error instanceof Error
          ? 'Error'
          : 'NonErrorThrow';
  console.warn(
    JSON.stringify({
      event: 'session_sync_client_geo_hash_key_read_failed',
      secretName: 'CLIENT_GEO_HASH_KEY',
      reason: mapSecretReadFailure(error),
      errorName,
      ...(error instanceof SecretUnavailableError
        ? { failureCode: error.code, retryable: error.retryable }
        : {}),
      ...(error instanceof WorkerSecretsConfigError ? { failureCode: error.code } : {}),
    })
  );
}

/**
 * The key of the privacy-safe client network hash. Absent until the secret is provisioned (and
 * granted in services/sts/policy/session-sync.yaml): the log line then omits `clientIpHash`
 * rather than falling back to a publicly enumerable digest. A local binding reads the
 * same value; a missing one never fails the request it describes.
 */
export async function clientGeoHashKey(
  env: SessionSyncSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  const direct = env.CLIENT_GEO_HASH_KEY;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  try {
    return await readSessionSyncSecret(env, 'CLIENT_GEO_HASH_KEY', ctx);
  } catch (error) {
    logClientGeoHashKeyReadFailure(error);
    return undefined;
  }
}
