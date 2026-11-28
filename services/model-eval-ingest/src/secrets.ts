import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `INTERNAL_API_SECRET` resolves from
 * `/shared`; services/sts/policy/model-eval-ingest.yaml grants it.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
} as const;

export type ModelEvalIngestSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[ModelEvalIngestSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the Secrets Store binding,
 * `sts` reads the bundle over the `STS` service binding. An absent value means `secrets-store`;
 * production sets `sts` (wrangler.jsonc) and `env.dev` sets nothing. The `sts` source never falls
 * back to the legacy binding: a failed bundle read fails the read.
 */
export type ModelEvalIngestSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(
  env: Pick<ModelEvalIngestSecretsEnv, 'SECRETS_SOURCE'>
): SecretsSource {
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  if (source !== 'secrets-store' && source !== 'sts') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * The fixed event the first non-empty value the `sts` source serves in an isolate logs, once. Only
 * `readModelEvalIngestSecret` logs it; the source comparison's own bundle reads never do.
 */
export const STS_SOURCE_READ_EVENT = 'model_eval_ingest_secret_source_read';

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
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readModelEvalIngestSecret(
  env: ModelEvalIngestSecretsEnv,
  name: ModelEvalIngestSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (secretsSource(env) === 'sts') {
    const binding = env.STS;
    if (binding === undefined) {
      throw new Error('SECRETS_SOURCE is "sts" but the STS service binding is missing');
    }
    const value = await readBundleSecret(binding, name, ctx);
    logStsReadOnce(value);
    return value;
  }
  return readLegacySecret(env, name);
}

/**
 * Reads one secret from the STS bundle over `binding`, whatever `SECRETS_SOURCE` selects, through
 * the isolate's one client for that binding. The `sts` source and the source comparison
 * (src/secrets-compare.ts) both read through it; it never logs the source marker.
 */
export async function readBundleSecret(
  binding: BundleBinding,
  name: ModelEvalIngestSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}

/**
 * Reads one secret from the binding the deployment holds today, whatever `SECRETS_SOURCE`
 * selects.
 */
export async function readLegacySecret(
  env: Partial<Record<BindingName, LegacySecretValue>>,
  name: ModelEvalIngestSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}
