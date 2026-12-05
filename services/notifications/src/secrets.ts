import {
  createWorkerSecrets,
  SecretUnavailableError,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
  type SecretUnavailableReason,
} from '@kilocode/secrets-client';

/**
 * Every secret Notifications reads, by its manager and STS bundle name (design 4.7), mapped to the
 * Secrets Store binding that staging and local development read instead. STS resolves the two
 * `NOTIFICATIONS_` names from `/workloads/notifications` and `NEXTAUTH_SECRET` from `/shared`.
 */
const SECRETS_STORE_BINDINGS = {
  NOTIFICATIONS_APNS_PRIVATE_KEY: 'APNS_PRIVATE_KEY',
  NOTIFICATIONS_EXPO_ACCESS_TOKEN: 'EXPO_ACCESS_TOKEN',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

/**
 * The legacy shared secret the staging profile still verifies, read from its Secrets Store
 * binding. It is not an STS name: production pins `sts-only` on its internal routes
 * (`webReceiverEnv`), so no policy grants it.
 */
const LEGACY_INTERNAL_API_SECRET = 'INTERNAL_API_SECRET';

export type NotificationsSecretName =
  | keyof typeof SECRETS_STORE_BINDINGS
  | typeof LEGACY_INTERNAL_API_SECRET;

type SecretsStoreBindingName =
  | (typeof SECRETS_STORE_BINDINGS)[keyof typeof SECRETS_STORE_BINDINGS]
  | typeof LEGACY_INTERNAL_API_SECRET;

/** The Secrets Store binding that serves a name outside production. */
function storeBindingOf(name: NotificationsSecretName): SecretsStoreBindingName {
  return name === LEGACY_INTERNAL_API_SECRET
    ? LEGACY_INTERNAL_API_SECRET
    : SECRETS_STORE_BINDINGS[name];
}

type SecretsStoreBindings = Partial<Record<SecretsStoreBindingName, SecretsStoreSecret>>;

/**
 * `WORKER_ENV` fixes where every read goes. `production` (the deployed Worker) reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store: a failed bundle read
 * fails the read. `staging` and `development` (local `wrangler dev`, which `.dev.vars` sets) read
 * the Secrets Store bindings; the closed staging environment binds none, so every read there is
 * refused. Any other value, an absent one included, reads neither and refuses.
 */
export type NotificationsSecretsEnv = SecretsStoreBindings & {
  WORKER_ENV?: string;
  STS?: BundleBinding;
};

export type NotificationsSecretsSource = 'secrets-store' | 'sts';

/** The source as a fixed log label: an unsupported environment is `invalid`, never its text. */
export type SecretsSourceLabel = NotificationsSecretsSource | 'invalid';

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<NotificationsSecretsEnv, 'WORKER_ENV'>
): NotificationsSecretsSource | undefined {
  switch (env.WORKER_ENV) {
    case 'production':
      return 'sts';
    case 'staging':
    case 'development':
      return 'secrets-store';
    default:
      return undefined;
  }
}

export function secretsSourceLabel(
  env: Pick<NotificationsSecretsEnv, 'WORKER_ENV'>
): SecretsSourceLabel {
  return secretsSource(env) ?? 'invalid';
}

/** The fixed event the first non-empty value production serves in an isolate logs, once. */
export const STS_SOURCE_READ_EVENT = 'notifications_secret_source_read';

let stsReadLogged = false;

function logStsReadOnce(value: string): void {
  if (stsReadLogged || value === '') return;
  stsReadLogged = true;
  console.log(STS_SOURCE_READ_EVENT, { source: 'sts' });
}

/**
 * Reads one secret from the source `WORKER_ENV` fixes and returns it as stored, empty included, so
 * every caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read
 * (the Worker request, queue batch, or Durable Object): a bundle revalidation it starts runs under
 * that invocation's `waitUntil`. The legacy internal secret is a Secrets Store value only: outside
 * production it reads its binding, and in production the read refuses because no policy grants it.
 */
export async function readNotificationsSecret(
  env: NotificationsSecretsEnv,
  name: NotificationsSecretName,
  ctx: SecretsExecutionContext
): Promise<string> {
  const source = secretsSource(env);
  if (source === undefined) {
    throw new Error('WORKER_ENV must be "production", "staging" or "development"');
  }
  if (source === 'secrets-store') return readSecretsStoreSecret(env, name);
  if (name === LEGACY_INTERNAL_API_SECRET) {
    throw new SecretUnavailableError('not_granted', { secretName: name });
  }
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

async function readSecretsStoreSecret(
  env: SecretsStoreBindings,
  name: NotificationsSecretName
): Promise<string> {
  const bindingName = storeBindingOf(name);
  const binding = env[bindingName];
  if (binding === undefined) {
    throw new Error(`${bindingName} Secrets Store binding is missing`);
  }
  return binding.get();
}

/** The inbound credential checks, as fixed log labels. `v1_other` is any other `/v1/*` path. */
export type GuardRoute =
  | 'badges'
  | 'badges_mark_read'
  | 'v1_other'
  | 'dispatch'
  | 'glanceable_refresh';

/** Why a guard had no expected value. Every value is fixed here; none comes from an error. */
export type SecretRefusal =
  | 'unsupported_environment'
  | 'binding_missing'
  | SecretUnavailableReason
  | 'empty'
  | 'read_failed';

const CLIENT_REASONS: Record<SecretUnavailableReason, SecretRefusal> = {
  missing: 'missing',
  not_granted: 'not_granted',
  denied: 'denied',
  unavailable: 'unavailable',
};

/** The fixed reason a `readNotificationsSecret` call for `name` under `env` failed with `error`. */
export function secretRefusal(
  env: NotificationsSecretsEnv,
  name: NotificationsSecretName,
  error: unknown
): SecretRefusal {
  const source = secretsSource(env);
  if (source === undefined) return 'unsupported_environment';
  const binding = source === 'sts' ? env.STS : env[storeBindingOf(name)];
  if (binding === undefined) return 'binding_missing';
  return error instanceof SecretUnavailableError && Object.hasOwn(CLIENT_REASONS, error.reason)
    ? CLIENT_REASONS[error.reason]
    : 'read_failed';
}

type GuardLabels = {
  route: GuardRoute;
  secret: NotificationsSecretName;
  source: SecretsSourceLabel;
};

/**
 * A guard refused a request because the credential was absent (`missing`), did not verify
 * (`invalid`), or the verifier failed (`verify_failed`). Fixed fields only: never the credential,
 * the expected value, a caller id or request text.
 */
export function logCredentialRefused(
  labels: GuardLabels & { reason: 'missing' | 'invalid' | 'verify_failed' }
): void {
  console.warn('notifications_credential_refused', labels);
}

/** A guard had no expected value to check against. Fixed fields only; the answer is unchanged. */
export function logSecretUnavailable(labels: GuardLabels & { reason: SecretRefusal }): void {
  console.error('notifications_secret_unavailable', labels);
}
