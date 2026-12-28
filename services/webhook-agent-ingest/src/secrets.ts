import {
  createStsSourceReadMarker,
  createWorkerBrokerProof,
  mapSecretReadFailure,
  readLegacyBinding,
  SecretUnavailableError,
  secretsSource as sharedSecretsSource,
  workerSecretsFor,
  type BundleBinding,
} from '@kilocode/secrets-client';
import type * as WorkerdModule from 'cloudflare:workers';
import { WORKER_SECRET_CONTRACTS } from '@kilocode/sts-contracts';
import { resError } from '@kilocode/worker-utils';
import { logger } from './util/logger';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'cloudflare-webhook-agent-ingest',
  env => env.ENVIRONMENT
);

/**
 * Every secret this Worker reads, by its STS lookup name mapped to the binding `development` reads.
 * `INTERNAL_API_SECRET` serves only the `development` legacy control API from its own Secrets
 * Store binding: production authenticates that API with a scoped STS token (#13809), so the policy
 * grants the other two. STS resolves a name from `/workloads/cloudflare-webhook-agent-ingest`
 * first, then `/shared` (design 4.2).
 */
const BINDINGS = WORKER_SECRET_CONTRACTS['cloudflare-webhook-agent-ingest'].bindings;

export type WebhookSecretName = keyof typeof BINDINGS;

/** Where a secret is read: the STS bundle, or the Worker's own bindings. */
export type WebhookSecretsSource = 'secrets-store' | 'sts';

/**
 * `ENVIRONMENT` fixes where every read of the three names goes. `production` reads the bundle
 * over the `STS` service binding and never falls back to the Secrets Store. `development` (the
 * local-only `env.dev`) reads its own bindings, `.dev.vars` strings included. Any other value, an
 * absent one included, reads neither and refuses.
 */
export type WebhookSecretsSelection = StsBrokerEnv & {
  ENVIRONMENT?: string;
  STS?: BundleBinding;
};

/** The selection plus the binding that `development` reads for `N`. */
export type WebhookSecretsEnv<N extends WebhookSecretName> = WebhookSecretsSelection &
  Partial<Record<N, SecretsStoreSecret | string>>;

/** Why no value was read. Every value is fixed here; none comes from an error. */
export type SecretRefusal =
  | 'unsupported_environment'
  | 'binding_missing'
  | 'missing'
  | 'not_granted'
  | 'denied'
  | 'unavailable'
  | 'read_failed';

/**
 * The workerd built-in, loaded once on the first `sts` read and shared by concurrent reads. A
 * failed load clears it, so the next read loads again; the failure still reaches the caller.
 */
let workerdModule: Promise<typeof WorkerdModule> | undefined;

/**
 * The source `ENVIRONMENT` fixes, or `undefined` for an environment this Worker does not deploy.
 * Callers fail closed on `undefined` and read neither source.
 */
export function secretsSource(
  env: Pick<WebhookSecretsSelection, 'ENVIRONMENT'>
): WebhookSecretsSource | undefined {
  return sharedSecretsSource({ ENVIRONMENT: env.ENVIRONMENT });
}

type StsReadResult = { ok: true; value: string } | { ok: false; reason: SecretRefusal };

const UNSUPPORTED_ENVIRONMENT: StsReadResult = { ok: false, reason: 'unsupported_environment' };

/**
 * Production callback credentials share one `/shared` row with `web` and the Code Review Worker.
 * The canonical row is preferred; the legacy name is read only as a rollout fallback.
 */
const CANONICAL_STS_NAMES: Partial<Record<WebhookSecretName, string>> =
  WORKER_SECRET_CONTRACTS['cloudflare-webhook-agent-ingest'].canonicalStsNames;

const stsReadMarker = createStsSourceReadMarker(() =>
  logger.info('Webhook secret source read succeeded', { source: 'sts' })
);

/**
 * Reads one name from the STS bundle and returns it as delivered, empty included, so each caller
 * keeps its own empty-value handling. It never throws and never reads the Secrets Store: a failure
 * returns only a fixed reason, so no error name, message or cause reaches a log or a response.
 */
async function readStsSecret(
  env: WebhookSecretsSelection,
  name: WebhookSecretName
): Promise<StsReadResult> {
  const binding = env.STS;
  if (binding === undefined) return { ok: false, reason: 'binding_missing' };
  try {
    // The fetch and queue handlers pass no execution context down, so the module-level
    // `waitUntil` hands a revalidation this read starts to the invocation doing the read. A static
    // import cannot work: the Node unit tests of every module that imports this file cannot
    // resolve the workerd built-in, and the `secrets-store` source never needs it.
    workerdModule ??= import('cloudflare:workers').catch((error: unknown) => {
      workerdModule = undefined;
      throw error;
    });
    const { waitUntil } = await workerdModule;
    const secrets = workerSecretsFor(binding, { brokerProof: stsBrokerProof(env) });
    const canonical = CANONICAL_STS_NAMES[name];
    if (canonical === undefined) {
      return { ok: true, value: await secrets.get(name, { waitUntil }) };
    }
    const { values, missing } = await secrets.getMany([canonical, name], { waitUntil });
    const canonicalValue = values[canonical];
    if (canonicalValue !== undefined) return { ok: true, value: canonicalValue };
    const legacyValue = values[name];
    if (legacyValue !== undefined) return { ok: true, value: legacyValue };
    const canonicalMissing = missing.has(canonical);
    throw new SecretUnavailableError(
      canonicalMissing || missing.has(name) ? 'missing' : 'not_granted',
      { secretName: canonicalMissing ? canonical : name }
    );
  } catch (error) {
    return { ok: false, reason: mapSecretReadFailure(error) };
  }
}

/**
 * A sender could not get a secret from STS, or `ENVIRONMENT` names no source. The message is fixed
 * and safe to store as a request's failure text; `secret` and `reason` hold fixed values only.
 */
export class SecretSourceUnavailableError extends Error {
  constructor(
    readonly secret: WebhookSecretName,
    readonly reason: SecretRefusal
  ) {
    super('Webhook credentials are temporarily unavailable');
    this.name = 'SecretSourceUnavailableError';
  }
}

/**
 * The value a sender uses. `development` returns or throws exactly what its binding gives.
 * `production` returns the delivered bundle value; a failed read, and an unsupported
 * `ENVIRONMENT`, log a fixed event and throw `SecretSourceUnavailableError`.
 */
export async function readSecret<N extends WebhookSecretName>(
  env: WebhookSecretsEnv<NoInfer<N>>,
  name: N
): Promise<string> {
  const source = secretsSource(env);
  const bindings: Partial<Record<N, SecretsStoreSecret | string>> = env;
  if (source === 'secrets-store') return readLegacyBinding(bindings, name);
  const read = source === 'sts' ? await readStsSecret(env, name) : UNSUPPORTED_ENVIRONMENT;
  if (read.ok) {
    stsReadMarker.record(read.value);
    return read.value;
  }
  logger.error('Webhook secret unavailable', { secret: name, reason: read.reason });
  throw new SecretSourceUnavailableError(name, read.reason);
}

/**
 * What an inbound credential is checked against. `read` holds the value as `source` returned it.
 * `keyless` means production read nothing because the request presents no credential; the
 * verifier refuses it as it refuses any missing credential. `refused` carries a fixed reason.
 */
export type ExpectedSecret =
  | { status: 'read'; source: WebhookSecretsSource; secret: string }
  | { status: 'keyless'; source: 'sts' }
  | { status: 'refused'; reason: SecretRefusal };

/**
 * The expected value for a verifier. The comparison stays at the verifier. `development` reads
 * its binding for every request, a keyless one included, and returns or throws exactly what it
 * gives. `production` reads the bundle only for a request that presents a credential and never
 * falls back.
 */
export async function expectedSecret<N extends WebhookSecretName>(
  env: WebhookSecretsEnv<NoInfer<N>>,
  name: N,
  presented: string | null | undefined
): Promise<ExpectedSecret> {
  const source = secretsSource(env);
  const bindings: Partial<Record<N, SecretsStoreSecret | string>> = env;
  if (source === 'secrets-store') {
    return {
      status: 'read',
      source,
      secret: await readLegacyBinding(bindings, name),
    };
  }
  if (source === undefined) return { status: 'refused', reason: 'unsupported_environment' };
  if (!presented) return { status: 'keyless', source };
  const read = await readStsSecret(env, name);
  if (read.ok) stsReadMarker.record(read.value);
  return read.ok
    ? { status: 'read', source, secret: read.value }
    : { status: 'refused', reason: read.reason };
}

/** The two inbound verifiers, as fixed log labels. */
export type VerifierRoute = 'internal-api' | 'execution-callback';

/**
 * The generic, retryable answer a verifier gives when it cannot get its expected value, before it
 * reads the body or calls a Durable Object. The log line carries only fixed fields.
 */
export function secretUnavailableResponse(route: VerifierRoute, reason: SecretRefusal): Response {
  logger.error('Webhook verifier secret unavailable', { route, reason });
  return Response.json(resError('Internal key unavailable'), {
    status: 503,
    headers: { 'Retry-After': '30' },
  });
}
