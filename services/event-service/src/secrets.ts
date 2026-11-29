import {
  createWorkerSecrets,
  SecretUnavailableError,
  type BundleBinding,
  type Secrets,
  type SecretsExecutionContext,
  type SecretUnavailableReason,
} from '@kilocode/secrets-client';

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding local development reads. `NEXTAUTH_SECRET` resolves
 * from `/shared`; services/sts/policy/event-service.yaml grants it.
 */
const BINDINGS = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
} as const;

export type EventServiceSecretName = keyof typeof BINDINGS;

type BindingName = (typeof BINDINGS)[EventServiceSecretName];

/** A Secrets Store binding, or the plain Worker secret, which arrives as its own string. */
type LegacySecretValue = string | { get(): Promise<string> };

type LegacyBindings = Partial<Record<BindingName, LegacySecretValue>>;

/**
 * `WORKER_ENV` fixes where every read goes. `production` (the deployed Worker) reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store. `development` (local
 * `wrangler dev`, which `.dev.vars` sets) reads the Secrets Store binding, a `.dev.vars` string
 * included. Any other value, an absent one included, reads neither and refuses.
 */
export type EventServiceSecretsEnv = LegacyBindings & {
  WORKER_ENV?: string;
  STS?: BundleBinding;
};

export type SecretsSource = 'secrets-store' | 'sts';

/** The source `WORKER_ENV` fixes, or `undefined` for an environment this Worker does not run in. */
export function secretsSource(
  env: Pick<EventServiceSecretsEnv, 'WORKER_ENV'>
): SecretsSource | undefined {
  if (env.WORKER_ENV === 'production') return 'sts';
  if (env.WORKER_ENV === 'development') return 'secrets-store';
  return undefined;
}

/** The source as a fixed log label: an unsupported environment is `invalid`, never its text. */
export type SecretsSourceLabel = SecretsSource | 'invalid';

export function secretsSourceLabel(
  env: Pick<EventServiceSecretsEnv, 'WORKER_ENV'>
): SecretsSourceLabel {
  return secretsSource(env) ?? 'invalid';
}

/** One client per binding keeps one bundle per isolate across requests. */
const stsClients = new WeakMap<BundleBinding, Secrets>();

/** The fixed event the first non-empty value production serves in an isolate logs, once. */
export const STS_SOURCE_READ_EVENT = 'event_service_secret_source_read';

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
 * (the Worker request): a bundle revalidation it starts runs under that invocation's `waitUntil`.
 */
export async function readEventServiceSecret(
  env: EventServiceSecretsEnv,
  name: EventServiceSecretName,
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
  name: EventServiceSecretName
): Promise<string> {
  const bindingName = BINDINGS[name];
  const value = env[bindingName];
  if (value === undefined) {
    throw new Error(`${bindingName} is not configured`);
  }
  return typeof value === 'string' ? value : value.get();
}

/** The inbound credential checks, as fixed log labels. */
export type GuardRoute = 'connect_ticket';

/** Why a check had no expected value. Every value is fixed here; none comes from an error. */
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

/** The fixed reason a `readEventServiceSecret` call for `name` under `env` failed with `error`. */
export function secretRefusal(
  env: EventServiceSecretsEnv,
  name: EventServiceSecretName,
  error: unknown
): SecretRefusal {
  const source = secretsSource(env);
  if (source === undefined) return 'unsupported_environment';
  const binding = source === 'sts' ? env.STS : env[BINDINGS[name]];
  if (binding === undefined) return 'binding_missing';
  return error instanceof SecretUnavailableError && Object.hasOwn(CLIENT_REASONS, error.reason)
    ? CLIENT_REASONS[error.reason]
    : 'read_failed';
}

type GuardLabels = {
  route: GuardRoute;
  secret: EventServiceSecretName;
  source: SecretsSourceLabel;
};

export const SECRET_UNAVAILABLE_EVENT = 'event_service_secret_unavailable';

/**
 * A check had no expected value to verify against. Fixed fields only: never the value, the
 * presented credential, a user id or request text; the answer is unchanged.
 */
export function logSecretUnavailable(labels: GuardLabels & { reason: SecretRefusal }): void {
  console.error(SECRET_UNAVAILABLE_EVENT, labels);
}
