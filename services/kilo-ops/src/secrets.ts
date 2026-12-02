import { timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `O11Y_CF_AE_API_TOKEN` resolves from
 * `/shared` (the analytics token other Workers read too); `GF_SECRET_KEY` lives in
 * `/workloads/kilo-ops`. services/sts/policy/kilo-ops.yaml grants both.
 */
const BINDINGS = {
  O11Y_CF_AE_API_TOKEN: 'CF_ANALYTICS_API_KEY',
  GF_SECRET_KEY: 'GF_SECRET_KEY',
} as const;

export type KiloOpsSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[KiloOpsSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `ENVIRONMENT` fixes the deployed source: `production` reads the bundle over the `STS` service
 * binding and never the Secrets Store. Every other environment (the `dev` block, local
 * `wrangler dev`) keeps the source `SECRETS_SOURCE` names: `secrets-store` reads the binding that
 * deployment holds, `sts` reads the bundle. An absent selector means `secrets-store`; any other
 * value refuses every read. A failed bundle read fails the read; it never falls back.
 */
export type KiloOpsSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
  /** `production` or `development`: only a production deployment gets logged for a missing source. */
  ENVIRONMENT?: string;
};

type SecretsSource = 'secrets-store' | 'sts';

/**
 * The source `ENVIRONMENT` fixes: production has no selector and always reads the bundle. Outside
 * production, fails closed on an unrecognised selector instead of guessing a source.
 */
export function secretsSource(
  env: Pick<KiloOpsSecretsEnv, 'ENVIRONMENT' | 'SECRETS_SOURCE'>
): SecretsSource {
  if (env.ENVIRONMENT === 'production') return 'sts';
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  if (source !== 'secrets-store' && source !== 'sts') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * Whether this deployment has a source for `name` at all: `secrets-store` needs the binding it
 * reads, while `sts` has one by definition and is checked on the read itself. A caller that offers
 * a feature gated on a secret uses this to tell "this deployment runs that feature off" from "a
 * read failed", which are different answers to its caller.
 */
export function secretConfigured(env: KiloOpsSecretsEnv, name: KiloOpsSecretName): boolean {
  if (secretsSource(env) === 'sts') return true;
  return env[BINDINGS[name]] !== undefined;
}

/**
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Durable Object request): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readKiloOpsSecret(
  env: KiloOpsSecretsEnv,
  name: KiloOpsSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  return secretsSource(env) === 'sts'
    ? readBundleSecret(env.STS, name, ctx)
    : readLegacySecret(env, name);
}

function readBundleSecret(
  binding: BundleBinding | undefined,
  name: KiloOpsSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (binding === undefined) {
    throw new Error('the STS source is selected but the STS service binding is missing');
  }
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}

async function readLegacySecret(env: KiloOpsSecretsEnv, name: KiloOpsSecretName): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

/** What one read produced, for a caller that has to answer its own HTTP. */
type SecretRead = { state: 'value'; value: string } | { state: 'off' } | { state: 'failed' };

/**
 * One read, classified: `off` when this deployment binds no source for the name, so the feature it
 * feeds is not deployed here; `failed` when a configured source refused the read. Neither returns a
 * value, and a caller tells them apart so an absent feature does not read as a broken one. An `off`
 * in production is logged, because there the absence is a broken deploy rather than a choice.
 */
export async function readSecretState(
  env: KiloOpsSecretsEnv,
  name: KiloOpsSecretName,
  ctx?: SecretsExecutionContext
): Promise<SecretRead> {
  try {
    if (!secretConfigured(env, name)) {
      // A deployment that never binds the source runs the feature off (dev), so it stays quiet. The
      // same absence in production is a broken deploy, not a choice, and has no read to fail: say
      // so, or it answers 503 with nothing in the logs.
      if (env.ENVIRONMENT === 'production') {
        console.error(`[readSecretState] ${name} has no source bound in this deployment`);
      }
      return { state: 'off' };
    }
    return { state: 'value', value: await readKiloOpsSecret(env, name, ctx) };
  } catch (err) {
    console.error(
      '[readSecretState] secret read failed:',
      err instanceof Error ? err.message : err
    );
    return { state: 'failed' };
  }
}

type SecretsCompareEnv = KiloOpsSecretsEnv & { SECRETS_COMPARE_ENABLED?: string };
type Comparison = 'match' | 'mismatch' | 'unproven';

export const SECRETS_COMPARE_EVENT = 'kilo_ops_secrets_compare';
const SECRETS_COMPARE_DEADLINE_MS = 25_000;
const COMPARED_NAMES = Object.keys(BINDINGS) as KiloOpsSecretName[];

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
      route: 'grafana'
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

async function compareName(env: SecretsCompareEnv, name: KiloOpsSecretName): Promise<Comparison> {
  try {
    if (env.STS === undefined) return 'unproven';
    // The comparator already owns the invocation lifetime; avoid a second waitUntil.
    const [stored, bundled] = await Promise.all([
      readLegacySecret(env, name),
      readBundleSecret(env.STS, name),
    ]);
    if (!stored || !bundled) return 'unproven';
    const left = Buffer.from(stored);
    const right = Buffer.from(bundled);
    return left.length === right.length && timingSafeEqual(left, right) ? 'match' : 'mismatch';
  } catch {
    return 'unproven';
  }
}
