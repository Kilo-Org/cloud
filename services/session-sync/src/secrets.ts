import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix). `NEXTAUTH_SECRET` resolves from `/shared`; `SESSION_SYNC_SECRET`
 * resolves from `/workloads/session-sync`. services/sts/policy/session-sync.yaml grants them.
 * The erasure route stopped reading `INTERNAL_API_SECRET` (#13653), so the policy grants no shared
 * internal secret and nothing here asks STS for it. Its Secrets Store binding stays as a retired
 * production binding until Layer-3 cleanup.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  SESSION_SYNC_SECRET: 'SESSION_SYNC_SECRET',
} as const;

export type SessionSyncSecretName = keyof typeof BINDINGS;
type LegacyBindingName = (typeof BINDINGS)[SessionSyncSecretName];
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
