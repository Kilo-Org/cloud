import {
  SecretUnavailableError,
  createStsSourceReadMarker,
  createWorkerBrokerProof,
  createWorkerSecretReader,
  secretRefusalLabel,
  secretsSource as selectSecretsSource,
  type BundleBinding,
  type SecretUnavailableReason,
  type SecretsSource,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; WORKER_ENV?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'notifications',
  env => env.WORKER_ENV
);

/**
 * Every secret Notifications reads, by its manager and STS bundle name (design 4.7), mapped to the
 * Secrets Store binding that local development reads instead. STS resolves the two
 * `NOTIFICATIONS_` names from `/workloads/notifications` and `NEXTAUTH_SECRET` from `/shared`.
 */
const SECRETS_STORE_BINDINGS = {
  NOTIFICATIONS_APNS_PRIVATE_KEY: 'APNS_PRIVATE_KEY',
  NOTIFICATIONS_EXPO_ACCESS_TOKEN: 'EXPO_ACCESS_TOKEN',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

/**
 * The legacy shared secret a non-production deployment still verifies, read from its Secrets
 * Store binding. It is not an STS name: production pins `sts-only` on its internal routes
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
 * fails the read. `development` (local `wrangler dev`, which `.dev.vars` sets) reads
 * the Secrets Store bindings. Any other value, an absent one included, reads neither and refuses.
 */
export type NotificationsSecretsEnv = StsBrokerEnv &
  SecretsStoreBindings & {
    WORKER_ENV?: string;
    SECRETS_SOURCE?: string;
    STS?: BundleBinding;
  };

export type NotificationsSecretsSource = SecretsSource;

/** The source as a fixed log label: an unsupported environment is `invalid`, never its text. */
export type SecretsSourceLabel = NotificationsSecretsSource | 'invalid';

/**
 * The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in.
 * Delegates to the shared selector once `WORKER_ENV` is present so a Worker without an
 * environment selector still refuses even when `SECRETS_SOURCE` is set.
 */
export function secretsSource(
  env: Pick<NotificationsSecretsEnv, 'WORKER_ENV' | 'SECRETS_SOURCE'>
): NotificationsSecretsSource | undefined {
  if (env.WORKER_ENV === undefined) return undefined;
  return selectSecretsSource(env);
}

export function secretsSourceLabel(
  env: Pick<NotificationsSecretsEnv, 'WORKER_ENV' | 'SECRETS_SOURCE'>
): SecretsSourceLabel {
  return secretsSource(env) ?? 'invalid';
}

/** The fixed event the first non-empty value production serves in an isolate logs, once. */
export const STS_SOURCE_READ_EVENT = 'notifications_secret_source_read';

const stsReadMarker = createStsSourceReadMarker(() =>
  console.log(STS_SOURCE_READ_EVENT, { source: 'sts' })
);

/**
 * Reads one secret from the source `WORKER_ENV` fixes and returns it as stored, empty included, so
 * every caller keeps its own empty-value handling. `ctx` belongs to the invocation doing the read
 * (the Worker request, queue batch, or Durable Object): a bundle revalidation it starts runs under
 * that invocation's `waitUntil`. The legacy internal secret is a Secrets Store value only: outside
 * production it reads its binding, and in production the read refuses because no policy grants it.
 */
export const readNotificationsSecret = createWorkerSecretReader<
  NotificationsSecretsEnv,
  NotificationsSecretName
>({
  source: secretsSource,
  unsupportedSourceMessage: 'WORKER_ENV must be "production" or "development"',
  bindingName: storeBindingOf,
  brokerProof: stsBrokerProof,
  readLegacy: async (env, bindingName) => {
    const binding = env[bindingName as SecretsStoreBindingName];
    if (binding === undefined) {
      throw new Error(`${bindingName} Secrets Store binding is missing`);
    }
    return binding.get();
  },
  refuseSts: name => {
    if (name === LEGACY_INTERNAL_API_SECRET) {
      throw new SecretUnavailableError('not_granted', { secretName: name });
    }
  },
  onStsValue: value => stsReadMarker.record(value),
});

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

/** The fixed reason a `readNotificationsSecret` call for `name` under `env` failed with `error`. */
export function secretRefusal(
  env: NotificationsSecretsEnv,
  name: NotificationsSecretName,
  error: unknown
): SecretRefusal {
  const source = secretsSource(env);
  const binding =
    source === undefined ? undefined : source === 'sts' ? env.STS : env[storeBindingOf(name)];
  return secretRefusalLabel(source, binding !== undefined, error);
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
