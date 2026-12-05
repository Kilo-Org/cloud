import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads over STS, by its STS bundle name (design 4.7: canonical names,
 * no environment suffix) mapped to the binding the raw local profile reads. `NEXTAUTH_SECRET`
 * resolves from `/shared`; the R2 media credentials resolve from `/workloads/kilo-chat`.
 * services/sts/policy/kilo-chat.yaml grants them all.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  GATEWAY_TOKEN_SECRET: 'GATEWAY_TOKEN_SECRET',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
} as const;

export type KiloChatSecretName = keyof typeof BINDINGS;

type LocalSecretBinding = string | { get(): Promise<string> };

export type KiloChatSecretsEnv = Partial<Record<KiloChatSecretName, LocalSecretBinding>> & {
  /** The pre-STS shared secret of the legacy internal profile; no STS bundle grants it. */
  INTERNAL_API_SECRET?: LocalSecretBinding;
  KILO_CHAT_LOCAL_SECRET_BINDINGS?: string;
  STS?: BundleBinding;
};

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * The raw local profile uses its existing bindings. Every other profile reads STS and never
 * falls back. `ctx` belongs to the invocation doing the read: revalidation uses its `waitUntil`.
 */
export async function readKiloChatSecret(
  env: KiloChatSecretsEnv,
  name: KiloChatSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (env.KILO_CHAT_LOCAL_SECRET_BINDINGS === 'true') {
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

/**
 * The legacy shared secret of `POST /internal/v1/post-message-as-user`. Production pins the route
 * to STS, so no STS bundle grants it (services/sts/policy/kilo-chat.yaml); only the raw local
 * profile serves it, and every other profile refuses the read.
 */
export async function readKiloChatInternalApiSecret(env: KiloChatSecretsEnv): Promise<string> {
  if (env.KILO_CHAT_LOCAL_SECRET_BINDINGS !== 'true') {
    throw new Error('INTERNAL_API_SECRET is only served by the local secret profile');
  }
  const value = env.INTERNAL_API_SECRET;
  if (value === undefined) throw new Error('INTERNAL_API_SECRET is not configured');
  return typeof value === 'string' ? value : value.get();
}
