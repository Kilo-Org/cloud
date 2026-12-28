import {
  brokerProofFromEnv,
  readLegacyBinding,
  secretsSource as sharedSecretsSource,
  workerSecretsFor,
  type BrokerProofEnv,
  type BundleBinding,
  type LegacySecretValue,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';
import { requireWorkerEnvironment } from '@kilocode/sts-contracts';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding local development reads. Production pins
 * platform calls to STS (`WORKER_ENV=production`), so `services/sts/policy/kiloclaw-inbound-email.yaml`
 * grants no secrets; `INTERNAL_API_SECRET` stays only for the local development Secrets Store arm.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type KiloclawInboundEmailSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[KiloclawInboundEmailSecretName];

type LegacyBindings = Partial<Record<BindingName, LegacySecretValue>>;

/**
 * `WORKER_ENV` fixes where every read goes. `production` (the deployed Worker) reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store. `development` (local
 * `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding, a `.dev.vars` string
 * included. Any other value, an absent one included, reads neither and refuses.
 */
export type KiloclawInboundEmailSecretsEnv = BrokerProofEnv &
  LegacyBindings & {
    WORKER_ENV?: string;
    STS?: BundleBinding;
  };

export type SecretsSource = 'secrets-store' | 'sts';

export function kiloclawInboundEmailBrokerProof(
  env: Pick<KiloclawInboundEmailSecretsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'>
) {
  return brokerProofFromEnv(
    env,
    'kiloclaw-inbound-email',
    requireWorkerEnvironment(env.WORKER_ENV)
  );
}

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<KiloclawInboundEmailSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  return sharedSecretsSource({ WORKER_ENV: env.WORKER_ENV });
}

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
  const value = await workerSecretsFor(binding, {
    brokerProof: kiloclawInboundEmailBrokerProof(env),
  }).get(name, ctx);
  logStsReadOnce(value);
  return value;
}

async function readLegacySecret(
  env: LegacyBindings,
  name: KiloclawInboundEmailSecretName
): Promise<string> {
  return readLegacyBinding(env, BINDINGS[name]);
}
