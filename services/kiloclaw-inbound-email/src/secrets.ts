import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding local development reads. `INTERNAL_API_SECRET`
 * resolves from `/shared`; services/sts/policy/kiloclaw-inbound-email.yaml grants it.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type KiloclawInboundEmailSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[KiloclawInboundEmailSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

type LegacyBindings = Partial<Record<BindingName, LegacySecretValue>>;

/**
 * `WORKER_ENV` fixes where every read goes. `production` (the deployed Worker) reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store. `development` (local
 * `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding, a `.dev.vars` string
 * included. Any other value, an absent one included, reads neither and refuses.
 */
export type KiloclawInboundEmailSecretsEnv = LegacyBindings & {
  WORKER_ENV?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<KiloclawInboundEmailSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  if (env.WORKER_ENV === 'production') return 'sts';
  if (env.WORKER_ENV === 'development') return 'secrets-store';
  return undefined;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * The fixed event the first non-empty value production serves in an isolate logs, once. The
 * queue delivery is the only reader, so the line marks a delivery whose key came from the bundle.
 * It never carries the value.
 */
export const STS_SOURCE_READ_EVENT = 'kiloclaw_inbound_email_secret_source_read';

let stsReadLogged = false;

function logStsReadOnce(value: string): void {
  if (stsReadLogged || value === '') return;
  stsReadLogged = true;
  console.log(STS_SOURCE_READ_EVENT, { source: 'sts' });
}

/** Test-only: re-arm the once-per-isolate marker. */
export function resetStsReadMarkerForTest(): void {
  stsReadLogged = false;
}

/**
 * Reads one secret from the source `WORKER_ENV` fixes and returns it as stored, empty included, so
 * every caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read
 * (the queue batch): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readKiloclawInboundEmailSecret(
  env: KiloclawInboundEmailSecretsEnv,
  name: KiloclawInboundEmailSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const source = secretsSource(env);
  if (source === undefined) {
    throw new Error('WORKER_ENV must be either "production" or "development"');
  }
  if (source === 'secrets-store') return readLegacySecret(env, name);
  const binding = env.STS;
  if (binding === undefined) {
    throw new Error('WORKER_ENV is "production" but the STS service binding is missing');
  }
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  const value = await client.get(name, ctx);
  logStsReadOnce(value);
  return value;
}

async function readLegacySecret(
  env: LegacyBindings,
  name: KiloclawInboundEmailSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}
