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

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding local development reads. Production pins
 * platform calls to STS (`WORKER_ENV=production`), so `services/sts/policy/cloudflare-gmail-push.yaml`
 * grants no secrets; `INTERNAL_API_SECRET` stays only for the local development Secrets Store arm.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type GmailPushSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[GmailPushSecretName];

type LegacyBindings = Partial<Record<BindingName, LegacySecretValue>>;

/**
 * `WORKER_ENV` fixes where every read goes. `production` (the deployed Worker) reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store. `development` (local
 * `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding, a `.dev.vars` string
 * included. Any other value, an absent one included, reads neither and refuses.
 */
export type GmailPushSecretsEnv = BrokerProofEnv &
  LegacyBindings & {
    WORKER_ENV?: string;
    STS?: BundleBinding;
  };

export type SecretsSource = 'secrets-store' | 'sts';

export function gmailPushBrokerProof(
  env: Pick<GmailPushSecretsEnv, 'STS_BROKER_CALLER_HMAC_KEY' | 'WORKER_ENV'>
) {
  return brokerProofFromEnv(
    env,
    'cloudflare-gmail-push',
    env.WORKER_ENV === 'development' ? 'development' : 'production'
  );
}

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<GmailPushSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  return sharedSecretsSource({ WORKER_ENV: env.WORKER_ENV });
}

/** The fixed event the first non-empty value production serves in an isolate logs, once. */
export const STS_SOURCE_READ_EVENT = 'gmail_push_secret_source_read';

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
 * (the Worker request or queue batch): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
 */
export async function readGmailPushSecret(
  env: GmailPushSecretsEnv,
  name: GmailPushSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const source = secretsSource(env);
  if (source === undefined) {
    throw new Error('WORKER_ENV must be either "production" or "development"');
  }
  if (source === 'secrets-store') return readLegacySecret(env, name);
  const value = await workerSecretsFor(env.STS, { brokerProof: gmailPushBrokerProof(env) }).get(
    name,
    ctx
  );
  logStsReadOnce(value);
  return value;
}

async function readLegacySecret(env: LegacyBindings, name: GmailPushSecretName): Promise<string> {
  return readLegacyBinding(env, BINDINGS[name]);
}
