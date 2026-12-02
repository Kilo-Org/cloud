import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` and `INTERNAL_API_SECRET` resolve from `/shared`;
 * `SESSION_SYNC_SECRET` resolves from `/workloads/session-sync`.
 * services/sts/policy/session-sync.yaml grants them.
 */
export type SessionSyncSecretName =
  | 'NEXTAUTH_SECRET'
  | 'SESSION_SYNC_SECRET'
  | 'INTERNAL_API_SECRET';

const LEGACY_BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
} as const satisfies Record<SessionSyncSecretName, string>;

type LegacyBindingName = (typeof LEGACY_BINDINGS)[SessionSyncSecretName];
type SecretBinding = { get(): Promise<string> };

export type SessionSyncSecretsEnv = Partial<Record<LegacyBindingName, string | SecretBinding>> & {
  ENVIRONMENT?: string;
  SESSION_SYNC_LOCAL_SECRET_BINDINGS?: string;
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();
const localValues = new WeakMap<SecretBinding, string>();
const encoder = new TextEncoder();

/**
 * Staging and raw local development keep their existing bindings and cache rules. Production
 * and the isolated dev renderer read only STS. `ctx` keeps bundle revalidation alive.
 */
export async function readSessionSyncSecret(
  env: SessionSyncSecretsEnv,
  name: SessionSyncSecretName,
  ctx?: SecretsExecutionContext,
  minBytes?: number
): Promise<string> {
  if (env.ENVIRONMENT === 'staging' || env.SESSION_SYNC_LOCAL_SECRET_BINDINGS === 'true') {
    const bindingName = LEGACY_BINDINGS[name];
    const value = env[bindingName];
    if (value === undefined) throw new Error(`${bindingName} is not configured`);
    if (typeof value === 'string') return value;
    if (name === 'INTERNAL_API_SECRET') return value.get();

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
