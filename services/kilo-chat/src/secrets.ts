import { timingSafeEqual } from '@kilocode/encryption';
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `NEXTAUTH_SECRET` and
 * `INTERNAL_API_SECRET` resolve from `/shared`; the R2 media credentials keep their binding names
 * and resolve from `/workloads/kilo-chat`. services/sts/policy/kilo-chat.yaml grants them all.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  GATEWAY_TOKEN_SECRET: 'GATEWAY_TOKEN_SECRET',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type KiloChatSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[KiloChatSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the binding the deployment
 * holds today, `sts` reads the bundle over the `STS` service binding. An absent value means
 * `secrets-store`, so merging this path changes nothing until secrets-cutover flips the variable.
 * The `sts` source never falls back to the legacy binding: a failed bundle read fails the read.
 */
export type KiloChatSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(env: Pick<KiloChatSecretsEnv, 'SECRETS_SOURCE'>): SecretsSource {
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  if (source !== 'secrets-store' && source !== 'sts') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request or Durable Object): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readKiloChatSecret(
  env: KiloChatSecretsEnv,
  name: KiloChatSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return secretsSource(env) === 'sts'
    ? readBundleSecret(env.STS, name, ctx)
    : readLegacySecret(env, name);
}

function readBundleSecret(
  binding: BundleBinding | undefined,
  name: KiloChatSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (binding === undefined) {
    throw new Error('SECRETS_SOURCE is "sts" but the STS service binding is missing');
  }
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}

async function readLegacySecret(
  env: KiloChatSecretsEnv,
  name: KiloChatSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

type SecretsCompareEnv = KiloChatSecretsEnv & { SECRETS_COMPARE_ENABLED?: string };
type Comparison = 'match' | 'mismatch' | 'unproven';

export const SECRETS_COMPARE_EVENT = 'kilo_chat_secrets_compare';
const SECRETS_COMPARE_DEADLINE_MS = 25_000;
const COMPARED_NAMES = Object.keys(BINDINGS) as KiloChatSecretName[];

// One deadline-bounded comparison per isolate, admitted only by trusted application paths.
export function createSecretsComparison() {
  let started = false;
  return {
    shouldCompare(env: SecretsCompareEnv): boolean {
      return !started && env.SECRETS_COMPARE_ENABLED === 'true';
    },
    admitted(
      env: SecretsCompareEnv,
      ctx: SecretsExecutionContext | undefined,
      route: 'authenticated-chat' | 'attachment-fallback'
    ): void {
      if (started || env.SECRETS_COMPARE_ENABLED !== 'true' || ctx === undefined) return;
      let source: SecretsSource;
      try {
        source = secretsSource(env);
      } catch {
        return;
      }

      // Do not start any comparator reads unless the invocation accepted the lifetime work.
      const gate = Promise.withResolvers<boolean>();
      const work = gate.promise.then(async registered => {
        if (!registered) return;
        for (const line of await compareAll(env, source, route)) {
          console.log(SECRETS_COMPARE_EVENT, line);
        }
      });
      try {
        ctx.waitUntil(work);
      } catch {
        gate.resolve(false);
        return;
      }
      started = true;
      gate.resolve(true);
    },
  };
}

export const secretsComparison = createSecretsComparison();

async function compareAll(env: SecretsCompareEnv, source: SecretsSource, route: string) {
  const deadline = Promise.withResolvers<Comparison>();
  const handle = setTimeout(() => deadline.resolve('unproven'), SECRETS_COMPARE_DEADLINE_MS);
  try {
    return await Promise.all(
      COMPARED_NAMES.map(async secret => {
        const result = await Promise.race([compareName(env, secret), deadline.promise]);
        return { route, secret, source, result };
      })
    );
  } finally {
    clearTimeout(handle);
  }
}

async function compareName(env: SecretsCompareEnv, name: KiloChatSecretName): Promise<Comparison> {
  try {
    if (env.STS === undefined) return 'unproven';
    // The comparator already owns the invocation lifetime; avoid a second waitUntil.
    const [stored, bundled] = await Promise.all([
      readLegacySecret(env, name),
      readBundleSecret(env.STS, name),
    ]);
    if (!stored || !bundled) return 'unproven';
    return timingSafeEqual(stored, bundled) ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
