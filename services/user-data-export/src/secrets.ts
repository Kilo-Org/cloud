import { timingSafeEqual } from '@kilocode/encryption';
import {
  createWorkerSecrets,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `INTERNAL_API_SECRET` and
 * `NEXTAUTH_SECRET` resolve from `/shared`; the R2 key pair resolves from
 * `/workloads/user-data-export`. services/sts/policy/user-data-export.yaml grants all four.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
} as const;

export type UserDataExportSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[UserDataExportSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

/**
 * `SECRETS_SOURCE` selects where every read goes: `secrets-store` reads the binding the deployment
 * holds today, `sts` reads the bundle over the `STS` service binding. An absent value means
 * `secrets-store`, so merging this path changes nothing until `SECRETS_SOURCE` is set to `sts`.
 * The `sts` source never falls back to the legacy binding: a failed bundle read fails the read.
 */
export type UserDataExportSecretsEnv = Partial<Record<BindingName, LegacySecretValue>> & {
  SECRETS_SOURCE?: string;
  SECRETS_COMPARE_ENABLED?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** Fails closed: an unrecognised value refuses every read instead of guessing a source. */
export function secretsSource(
  env: Pick<UserDataExportSecretsEnv, 'SECRETS_SOURCE'>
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
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read (the
 * Worker request, queue batch or Durable Object): a bundle revalidation it starts runs under that
 * invocation's `waitUntil`.
 */
export async function readUserDataExportSecret(
  env: UserDataExportSecretsEnv,
  name: UserDataExportSecretName,
  ctx?: SecretsExecutionContext
): Promise<string> {
  if (secretsSource(env) === 'sts') return readBundleSecret(env.STS, name, ctx);
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

async function readBundleSecret(
  binding: BundleBinding | undefined,
  name: UserDataExportSecretName,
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

const R2_PAIR = 'R2_ACCESS_KEY_ID+R2_SECRET_ACCESS_KEY';
const COMPARE_DEADLINE_MS = 25_000;

type AuthSecret = 'INTERNAL_API_SECRET' | 'NEXTAUTH_SECRET';
type Comparison = 'match' | 'mismatch' | 'unproven';
type AdmittedRead =
  | { route: 'dispatch' | 'download'; secret: AuthSecret; selected: string }
  | { route: 'ready_notification'; secret: 'INTERNAL_API_SECRET'; selected: string }
  | { route: 'download_signing'; selected: readonly [string, string] };

const compared = new WeakMap<BundleBinding, Set<AuthSecret | typeof R2_PAIR>>();

/** Observe a serving value from an admitted export operation without changing its response. */
export function compareUserDataExportSecrets(
  env: UserDataExportSecretsEnv,
  ctx: SecretsExecutionContext | undefined,
  read: AdmittedRead
): void {
  if (env.SECRETS_COMPARE_ENABLED !== 'true' || !ctx) return;
  const source = env.SECRETS_SOURCE ?? 'secrets-store';
  const binding = env.STS;
  if (source !== 'secrets-store' || !binding) return;
  const secret = read.route === 'download_signing' ? R2_PAIR : read.secret;
  const started = compared.get(binding) ?? new Set<AuthSecret | typeof R2_PAIR>();
  if (started.has(secret)) return;

  const gate = Promise.withResolvers<boolean>();
  const work = gate.promise
    .then(async registered => {
      if (!registered) return;
      const result = await compareWithDeadline(binding, read);
      console.log('user_data_export_secrets_compare', {
        route: read.route,
        secret,
        source,
        result,
      });
    })
    .catch(() => undefined);
  try {
    ctx.waitUntil(work);
  } catch {
    gate.resolve(false);
    return;
  }
  started.add(secret);
  compared.set(binding, started);
  gate.resolve(true);
}

async function compareWithDeadline(
  binding: BundleBinding,
  read: AdmittedRead
): Promise<Comparison> {
  const deadline = Promise.withResolvers<Comparison>();
  const timer = setTimeout(() => deadline.resolve('unproven'), COMPARE_DEADLINE_MS);
  try {
    return await Promise.race([compareAdmittedRead(binding, read), deadline.promise]);
  } catch {
    return 'unproven';
  } finally {
    clearTimeout(timer);
  }
}

async function compareAdmittedRead(
  binding: BundleBinding,
  read: AdmittedRead
): Promise<Comparison> {
  if (read.route !== 'download_signing') {
    return compareValue(read.selected, await readBundleSecret(binding, read.secret));
  }
  const [accessKeyId, secretAccessKey] = await Promise.all([
    readBundleSecret(binding, 'R2_ACCESS_KEY_ID'),
    readBundleSecret(binding, 'R2_SECRET_ACCESS_KEY'),
  ]);
  const idResult = compareValue(read.selected[0], accessKeyId);
  const secretResult = compareValue(read.selected[1], secretAccessKey);
  if (idResult === 'unproven' || secretResult === 'unproven') return 'unproven';
  return idResult === 'match' && secretResult === 'match' ? 'match' : 'mismatch';
}

function compareValue(selected: string, bundled: string): Comparison {
  if (!selected || !bundled) return 'unproven';
  return timingSafeEqual(selected, bundled) ? 'match' : 'mismatch';
}
