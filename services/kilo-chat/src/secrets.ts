import {
  brokerProofFromEnv,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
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

export type KiloChatSecretsEnv = BrokerProofEnv &
  Partial<Record<KiloChatSecretName, LocalSecretBinding>> & {
    /** The pre-STS shared secret of the legacy internal profile; no STS bundle grants it. */
    INTERNAL_API_SECRET?: LocalSecretBinding;
    KILO_CHAT_LOCAL_SECRET_BINDINGS?: string;
    STS?: BundleBinding;
    WORKER_ENV?: string;
  };

function kiloChatSecrets(env: KiloChatSecretsEnv) {
  const brokerProof =
    env.WORKER_ENV === 'development'
      ? brokerProofFromEnv(env, 'kilo-chat-local', 'development')
      : brokerProofFromEnv(env, 'kilo-chat', 'production');
  return workerSecretsFor(env.STS, { brokerProof });
}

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

  return kiloChatSecrets(env).get(name, ctx);
}

/**
 * Reads several secrets from one bundle version. Rotation must not pair one version's key ID with
 * another's signing secret, so callers that use the values together read them in one call.
 */
export async function readKiloChatSecrets<T extends KiloChatSecretName>(
  env: KiloChatSecretsEnv,
  names: readonly T[],
  ctx?: SecretsExecutionContext
): Promise<Partial<Record<T, string>>> {
  if (env.KILO_CHAT_LOCAL_SECRET_BINDINGS === 'true') {
    const values: Partial<Record<T, string>> = {};
    for (const name of names) {
      const binding = BINDINGS[name];
      const value = env[binding];
      if (value === undefined) throw new Error(`${binding} is not configured`);
      values[name] = typeof value === 'string' ? value : await value.get();
    }
    return values;
  }

  const { values } = await kiloChatSecrets(env).getMany(names, ctx);
  const found: Partial<Record<T, string>> = {};
  for (const name of names) {
    const value = values[name];
    if (value !== undefined) found[name] = value;
  }
  return found;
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
