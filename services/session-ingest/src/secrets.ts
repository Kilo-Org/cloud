import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `NEXTAUTH_SECRET` and
 * `INTERNAL_API_SECRET` resolve from `/shared`; services/sts/policy/session-ingest.yaml grants all
 * three.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET_PROD',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
  SESSION_SHARE_JWT_SECRET: 'SESSION_SHARE_JWT_SECRET_PROD',
} as const;

export type SessionIngestSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[SessionIngestSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

type LegacyBindings = Partial<Record<BindingName, LegacySecretValue>>;

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the binding the deployment
 * holds today, `sts` reads the bundle over the `STS` service binding. An absent value means
 * `secrets-store`, so merging this path changes nothing until secrets-cutover flips the variable.
 * The `sts` source never falls back to the legacy binding: a failed bundle read fails the read.
 */
export type SessionIngestSecretsEnv = LegacyBindings & {
  SECRETS_SOURCE?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** The selected source as a fixed log label: an unrecognised value is `invalid`, never its text. */
export type SecretsSourceLabel = SecretsSource | 'invalid';

export function secretsSourceLabel(
  env: Pick<SessionIngestSecretsEnv, 'SECRETS_SOURCE'>
): SecretsSourceLabel {
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  return source === 'secrets-store' || source === 'sts' ? source : 'invalid';
}

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(env: Pick<SessionIngestSecretsEnv, 'SECRETS_SOURCE'>): SecretsSource {
  const source = secretsSourceLabel(env);
  if (source === 'invalid') {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/**
 * The fixed event the first non-empty value the `sts` source serves in an isolate logs, once. Only
 * `readSessionIngestSecret` logs it; the source comparison's own bundle reads never do.
 */
export const STS_SOURCE_READ_EVENT = 'session_ingest_secret_source_read';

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
 * Worker request or Durable Object): a bundle revalidation it starts runs under that invocation's
 * `waitUntil`.
 */
export async function readSessionIngestSecret(
  env: SessionIngestSecretsEnv,
  name: SessionIngestSecretName,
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
 * the isolate's one client for that binding.
 */
export async function readBundleSecret(
  binding: BundleBinding,
  name: SessionIngestSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let client = stsClients.get(binding);
  if (client === undefined) {
    client = createWorkerSecrets(binding);
    stsClients.set(binding, client);
  }
  return client.get(name, ctx);
}

/** Reads one secret from its legacy binding, whatever `SECRETS_SOURCE` selects. */
export async function readLegacySecret(
  env: LegacyBindings,
  name: SessionIngestSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}
