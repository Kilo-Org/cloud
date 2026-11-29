import { timingSafeEqual } from 'node:crypto';
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `WORKOS_API_KEY` and
 * `WORKOS_CLIENT_ID` resolve from `/workloads/cloudflare-scim-sync`; `INTERNAL_API_SECRET` from
 * `/shared`. services/sts/policy/cloudflare-scim-sync.yaml grants all three.
 */
const BINDINGS = {
  WORKOS_API_KEY: 'WORKOS_API_KEY',
  WORKOS_CLIENT_ID: 'WORKOS_CLIENT_ID',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type ScimSyncSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[ScimSyncSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the binding the
 * deployment holds today, `sts` reads the bundle over the `STS` service binding. An absent value
 * means `secrets-store`, so merging this path changes nothing until secrets-cutover flips the
 * variable. The `sts` source never falls back to the legacy binding: a failed bundle read fails
 * the read.
 */
export type ScimSyncSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
  SECRETS_COMPARE_ENABLED?: string;
  ENVIRONMENT?: string;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(env: Pick<ScimSyncSecretsEnv, 'SECRETS_SOURCE'>): SecretsSource {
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
 * Durable Object alarm): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readScimSyncSecret(
  env: ScimSyncSecretsEnv,
  name: ScimSyncSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (secretsSource(env) === 'sts') {
    const binding = env.STS;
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
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

type ComparedName = Extract<ScimSyncSecretName, 'WORKOS_API_KEY' | 'WORKOS_CLIENT_ID'>;
type Comparison = 'match' | 'mismatch' | 'unproven';
const compared = new WeakMap<BundleBinding, Set<ComparedName>>();

/** Compare the exact legacy value used by an admitted operation, without affecting its result. */
export function compareAdmittedSecret(
  env: ScimSyncSecretsEnv,
  ctx: SecretsExecutionContext | undefined,
  secret: ComparedName,
  selected: string
): void {
  if (
    env.SECRETS_COMPARE_ENABLED !== 'true' ||
    env.ENVIRONMENT !== 'production' ||
    (env.SECRETS_SOURCE ?? 'secrets-store') !== 'secrets-store' ||
    !ctx ||
    !env.STS
  ) {
    return;
  }
  const binding = env.STS;
  const names = compared.get(binding) ?? new Set<ComparedName>();
  if (names.has(secret)) return;

  // Do not start the alternate read if the invocation cannot keep it alive.
  const gate = Promise.withResolvers<boolean>();
  const work = gate.promise
    .then(async registered => {
      if (!registered) return;
      const deadline = Promise.withResolvers<undefined>();
      const timer = setTimeout(() => deadline.resolve(undefined), 25_000);
      let result: Comparison = 'unproven';
      try {
        const other = await Promise.race([
          readScimSyncSecret({ STS: binding, SECRETS_SOURCE: 'sts' }, secret),
          deadline.promise,
        ]);
        if (selected && other) {
          const left = Buffer.from(selected);
          const right = Buffer.from(other);
          result =
            left.length === right.length && timingSafeEqual(left, right) ? 'match' : 'mismatch';
        }
      } catch {
        // Never emit upstream error text.
      } finally {
        clearTimeout(timer);
      }
      console.log('scim_sync_secrets_compare', { secret, result });
    })
    .catch(() => undefined);
  try {
    ctx.waitUntil(work);
  } catch {
    gate.resolve(false);
    return;
  }
  names.add(secret);
  compared.set(binding, names);
  gate.resolve(true);
}
