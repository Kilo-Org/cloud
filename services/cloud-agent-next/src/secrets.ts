import {
  SecretUnavailableError,
  createWorkerBrokerProof,
  createWorkerSecretReader,
  secretsSource as sharedSecretsSource,
  workerSecretsFor,
  type BundleBinding,
  type LegacySecretValue,
  type SecretUnavailableReason,
  type Secrets,
  type SecretsExecutionContext,
} from '@kilocode/secrets-client';

export type StsBrokerEnv = { STS_BROKER_CALLER_HMAC_KEY?: string; STS_ENVIRONMENT?: string };

export const stsBrokerProof = createWorkerBrokerProof<StsBrokerEnv>(
  'cloud-agent-next',
  env => env.STS_ENVIRONMENT
);

/**
 * Every secret this Worker reads, by its STS bundle name (design 4.7: canonical names, no
 * environment suffix) mapped to the binding it reads today. `NEXTAUTH_SECRET` resolves from
 * `/shared`; services/sts/policy/cloud-agent-next.yaml grants it with the secrets that live in
 * `/workloads/cloud-agent-next`.
 *
 * AWS BYOC reads the bootstrap principal and role here. The legacy release and approved images
 * support local dev and the move to `AWS_EC2_BYOC_CONFIG` in Wrangler. `BYOC_AWS_IDS` is a `vars`
 * entry because `sandboxAllocationUnavailableReason` reads it synchronously.
 *
 * `INTERNAL_API_SECRET` keeps its two storage forms for the non-production arms: inbound
 * `x-internal-api-key` checks read the plain Worker secret of that name, and outbound requests
 * present the Secrets Store copy `INTERNAL_API_SECRET_PROD`. Production pins every one of those
 * arms to STS (the `/internal/*` route acceptance and both web
 * senders), so the policy no longer grants the name and no production read asks for it.
 * `readCloudAgentNextStoreSecret` serves the second family.
 *
 * `CLOUD_AGENT_SENTRY_DSN` stays outside this module: it is a client-side public key whose
 * consumers are synchronous (the Sentry SDK's `withSentry` /
 * `instrumentDurableObjectWithSentry` options callbacks, and the egress envelope hostname check),
 * and a Durable Object is instrumented in a synchronous constructor trap, so no read of it can
 * await a broker.
 *
 * The deployment still holds `GITHUB_APP_PRIVATE_KEY`, `GITHUB_LITE_APP_PRIVATE_KEY`, `SSEC_KEY`
 * and `R2_SECRET_ACCESS_KEY` as plain Worker secrets that nothing in this package reads (not the
 * Worker, not the runtime scripts, not the wrapper). They are left out on purpose: an STS policy
 * grants only what a workload reads, and the four should be deleted from the deployment rather
 * than copied into Infisical.
 */
const BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  CLOUD_AGENT_STREAM_TICKET_SECRET: 'CLOUD_AGENT_STREAM_TICKET_SECRET',
  CLOUD_AGENT_PREVIEW_SESSION_SECRET: 'CLOUD_AGENT_PREVIEW_SESSION_SECRET',
  R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID: 'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID',
  R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY: 'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY',
  AWS_BYOC_CREDENTIALS: 'AWS_BYOC_CREDENTIALS',
  AWS_BYOC_KILO_ROLE_ARN: 'AWS_BYOC_KILO_ROLE_ARN',
  AWS_EC2_BYOC_RELEASE: 'AWS_EC2_BYOC_RELEASE',
  AWS_EC2_HOST_AMI_IDS: 'AWS_EC2_HOST_AMI_IDS',
} as const;

/** The Secrets Store copies of canonical names whose legacy value is a store binding. */
const STORE_BINDINGS = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET_PROD',
} as const;

export type CloudAgentNextSecretName = keyof typeof BINDINGS;

export type CloudAgentNextStoreSecretName = keyof typeof STORE_BINDINGS;

type BindingName =
  | (typeof BINDINGS)[CloudAgentNextSecretName]
  | (typeof STORE_BINDINGS)[CloudAgentNextStoreSecretName];

/**
 * `ENVIRONMENT` fixes the deployed source: `production` reads the bundle over the `STS` service
 * binding and never the legacy binding. Every other environment (the `dev` block, local
 * `wrangler dev`) keeps the source `SECRETS_SOURCE` names: `secrets-store` reads the binding that
 * deployment holds, `sts` reads the bundle. An absent selector means `secrets-store`; any other
 * value refuses every read. A failed bundle read fails the read; it never falls back.
 */
export type CloudAgentNextSecretsEnv = StsBrokerEnv &
  Partial<Record<BindingName, LegacySecretValue>> & {
    ENVIRONMENT?: string;
    SECRETS_SOURCE?: string;
    STS?: BundleBinding;
  };

export type SecretsSource = 'secrets-store' | 'sts';

/**
 * The source `ENVIRONMENT` fixes: production has no selector and always reads the bundle. Outside
 * production, fails closed on an unrecognised selector instead of guessing a source.
 */
export function secretsSource(
  env: Pick<CloudAgentNextSecretsEnv, 'ENVIRONMENT' | 'SECRETS_SOURCE'>
): SecretsSource {
  const source = sharedSecretsSource({
    ENVIRONMENT: env.ENVIRONMENT,
    SECRETS_SOURCE: env.SECRETS_SOURCE ?? 'secrets-store',
  });
  if (source === undefined) {
    throw new Error('SECRETS_SOURCE must be either "secrets-store" or "sts"');
  }
  return source;
}

/** The isolate's bundle client; a deployment without the binding cannot read the bundle. */
function bundleSecrets(env: Pick<CloudAgentNextSecretsEnv, 'STS'> & StsBrokerEnv): Secrets {
  const binding = env.STS;
  if (binding === undefined) {
    throw new Error('the STS source is selected but the STS service binding is missing');
  }
  return workerSecretsFor(binding, { brokerProof: stsBrokerProof(env) });
}

/**
 * Reads several canonical names from one bundle version, so a background revalidation landing
 * between two single reads cannot hand a caller values from two different bundles. A name the
 * bundle holds no value for is absent.
 */
export async function readCloudAgentNextSecrets(
  env: CloudAgentNextSecretsEnv,
  names: readonly CloudAgentNextSecretName[],
  ctx?: SecretsExecutionContext
): Promise<Partial<Record<CloudAgentNextSecretName, string>>> {
  const values: Partial<Record<CloudAgentNextSecretName, string>> = {};
  if (secretsSource(env) === 'sts') {
    const { values: held } = await bundleSecrets(env).getMany(names, ctx);
    for (const name of names) {
      const value = held[name];
      if (value !== undefined) values[name] = value;
    }
    return values;
  }
  for (const name of names) values[name] = await readCloudAgentNextSecret(env, name, ctx);
  return values;
}

/**
 * Reads one secret from the selected source and returns it as stored, empty included, so every
 * caller keeps its own empty-value handling.
 */
export const readCloudAgentNextSecret = createWorkerSecretReader<
  CloudAgentNextSecretsEnv,
  CloudAgentNextSecretName
>({
  source: secretsSource,
  unsupportedSourceMessage: 'SECRETS_SOURCE must be either "secrets-store" or "sts"',
  bindingName: name => BINDINGS[name],
  brokerProof: stsBrokerProof,
  missingStsBindingMessage: 'the STS source is selected but the STS service binding is missing',
});

/**
 * A dedicated secret that is not provisioned yet reads as `undefined`, so its caller keeps the
 * legacy NEXTAUTH_SECRET behavior until the value lands in the bundle.
 */
export async function readOptionalCloudAgentNextSecret(
  env: CloudAgentNextSecretsEnv,
  name: CloudAgentNextSecretName,
  ctx?: SecretsExecutionContext
): Promise<string | undefined> {
  const source = secretsSource(env);
  let value: string;
  if (source === 'secrets-store') {
    if (env[BINDINGS[name]] === undefined) return undefined;
    value = await readCloudAgentNextSecret(env, name, ctx);
  } else {
    try {
      value = await readCloudAgentNextSecret(env, name, ctx);
    } catch (error) {
      if (error instanceof SecretUnavailableError && error.reason === 'missing') return undefined;
      throw error;
    }
  }
  return /\S/.test(value) ? value : undefined;
}

/**
 * Reads the dedicated HMAC secret for stream and preview entry tickets.
 * Once `CLOUD_AGENT_STREAM_TICKET_SECRET` is provisioned (and always in `production`),
 * `NEXTAUTH_SECRET` is never accepted or used to sign stream or preview entry tickets.
 * Outside production, falls back to `NEXTAUTH_SECRET` only when the dedicated secret is
 * unconfigured, explicitly marked `missing` in the same STS snapshot, or blank — never on
 * secret-read errors (`denied`, `not_granted`, `unavailable`, or binding rejections).
 */
export async function readCloudAgentStreamTicketSecret(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string | null> {
  const isProduction = env.ENVIRONMENT?.trim().toLowerCase() === 'production';
  let source: SecretsSource;
  try {
    source = secretsSource(env);
  } catch {
    return null;
  }

  if (source === 'sts') {
    try {
      const names: CloudAgentNextSecretName[] = isProduction
        ? ['CLOUD_AGENT_STREAM_TICKET_SECRET']
        : ['CLOUD_AGENT_STREAM_TICKET_SECRET', 'NEXTAUTH_SECRET'];
      const read = await bundleSecrets(env).getMany(names, ctx);
      const dedicated = read.values.CLOUD_AGENT_STREAM_TICKET_SECRET;
      if (dedicated !== undefined && /\S/.test(dedicated)) return dedicated;
      if (isProduction) return null;
      const dedicatedMissingOrBlank =
        read.missing.has('CLOUD_AGENT_STREAM_TICKET_SECRET') ||
        (dedicated !== undefined && !/\S/.test(dedicated));
      if (!dedicatedMissingOrBlank) return null;
      const fallback = read.values.NEXTAUTH_SECRET;
      return fallback !== undefined && /\S/.test(fallback) ? fallback : null;
    } catch {
      return null;
    }
  }

  if (env.CLOUD_AGENT_STREAM_TICKET_SECRET !== undefined) {
    let dedicated: string;
    try {
      dedicated = await readCloudAgentNextSecret(env, 'CLOUD_AGENT_STREAM_TICKET_SECRET', ctx);
    } catch {
      return null;
    }
    if (/\S/.test(dedicated)) return dedicated;
  }

  if (isProduction) return null;
  try {
    const fallback = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx);
    return /\S/.test(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

/**
 * A secret read that produced no usable value: the bundle's typed refusal, an empty value,
 * or a failure that carried no classified reason. `retryable` is true only for a typed
 * transient read.
 */
export type SecretReadFailure = {
  reason: SecretUnavailableReason | 'empty' | 'unclassified';
  retryable: boolean;
};

/** The typed reason a secret read failed with, or undefined when it carries none. */
export function secretReadFailure(error: unknown): SecretReadFailure | undefined {
  return error instanceof SecretUnavailableError
    ? { reason: error.reason, retryable: error.retryable }
    : undefined;
}

/**
 * Reads the Secrets Store copy of a canonical name, the binding the outbound family reads today.
 * Under `sts` both families read the same bundle key, so one `/shared/INTERNAL_API_SECRET` value
 * serves inbound and outbound after the flip.
 */
export const readCloudAgentNextStoreSecret = createWorkerSecretReader<
  CloudAgentNextSecretsEnv,
  CloudAgentNextStoreSecretName
>({
  source: secretsSource,
  unsupportedSourceMessage: 'SECRETS_SOURCE must be either "secrets-store" or "sts"',
  bindingName: name => STORE_BINDINGS[name],
  brokerProof: stsBrokerProof,
  missingStsBindingMessage: 'the STS source is selected but the STS service binding is missing',
});

const ATTACHMENTS_ACCESS_KEY_ID = 'R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID';
const ATTACHMENTS_SECRET_ACCESS_KEY = 'R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY';
const ATTACHMENTS_R2_NAMES = [ATTACHMENTS_ACCESS_KEY_ID, ATTACHMENTS_SECRET_ACCESS_KEY];

/** The two attachment key halves, read from one bundle version. */
export type AttachmentsR2Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

/**
 * The attachment read-only key id the deployment holds before the bundle projects its grant: the
 * same non-secret key id the deployment carried as the `R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID`
 * `vars` entry. `services/sts/policy/cloud-agent-next.yaml` grants the name in this change, and
 * the bundle marks it `missing` until the refresher pushes the policy's bundle (one cycle after
 * the ordered `sts` deploy), so attachment signing keeps working through that window.
 *
 * The value lives here rather than in the manifest because the copier table
 * (`services/sts/test/repo/secrets-copier-cloud-agent-next.test.ts`) refuses a `vars` entry for
 * any name a reader serves from the bundle. Delete it, and the whole phase-one arm, once
 * `sts_bundle_delivered` reports the workload's `missing: []`.
 */
const PHASE_ONE_ATTACHMENTS_ACCESS_KEY_ID = '0ebd35a0ab4771f6d230dd09364e0cc0';

/**
 * Both attachment key halves from one bundle snapshot, so a revalidation cannot pair the old id
 * with a rotated secret. The phase-one id serves only while that same snapshot marks the id
 * `missing`; an ungranted id, a missing secret, or any bundle failure leaves the pair incomplete,
 * and the caller's configuration check fails closed.
 */
export async function readCloudAgentNextAttachmentsR2Credentials(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AttachmentsR2Credentials | undefined> {
  try {
    if (secretsSource(env) === 'sts') {
      const read = await bundleSecrets(env).getMany(ATTACHMENTS_R2_NAMES, ctx);
      const accessKeyId =
        read.values[ATTACHMENTS_ACCESS_KEY_ID] ??
        (read.missing.has(ATTACHMENTS_ACCESS_KEY_ID)
          ? PHASE_ONE_ATTACHMENTS_ACCESS_KEY_ID
          : undefined);
      const secretAccessKey = read.values[ATTACHMENTS_SECRET_ACCESS_KEY];
      return accessKeyId === undefined || secretAccessKey === undefined
        ? undefined
        : { accessKeyId, secretAccessKey };
    }
    const [accessKeyId, secretAccessKey] = await Promise.all([
      readCloudAgentNextSecret(env, ATTACHMENTS_ACCESS_KEY_ID, ctx),
      readCloudAgentNextSecret(env, ATTACHMENTS_SECRET_ACCESS_KEY, ctx),
    ]);
    return { accessKeyId, secretAccessKey };
  } catch {
    return undefined;
  }
}
