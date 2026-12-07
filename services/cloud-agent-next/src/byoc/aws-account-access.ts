import { createAwsCloudformationClient } from '@kilocode/worker-utils/aws-cloudformation';
import {
  assumeAwsRole,
  awsCredentialsSchema,
  AwsRequestError,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { awsRoleArnSchema } from '@kilocode/worker-utils/aws-byoc';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import {
  readCloudAgentNextSecret,
  readCloudAgentNextSecrets,
  type CloudAgentNextSecretsEnv,
} from '../secrets.js';
import { createAwsObjectStore } from '../agent-sandbox/aws/object-store.js';
import { ByocAwsProviderError } from './aws-errors.js';

export type AwsAccountConfiguration = Pick<
  AwsEc2ByocConfiguration,
  'region' | 'roleArn' | 'externalId' | 'bucket' | 'stackId'
>;

/** The bootstrap principal and the one role it may assume, both validated. */
export type AwsBootstrapConfiguration = { credentials: AwsCredentials; roleArn: string };

/** One bundle version's bootstrap configuration and the digest that keys its cached sessions. */
export type AwsBootstrapSnapshot = {
  configuration: AwsBootstrapConfiguration;
  fingerprint: string;
};

const BOOTSTRAP_NAMES = ['AWS_BYOC_CREDENTIALS', 'AWS_BYOC_KILO_ROLE_ARN'] as const;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A retryable broker outage keeps its own error so the caller retries once STS answers; a missing,
 * ungranted or malformed value is not ready and no retry can fix it.
 */
function bootstrapFailure(error: unknown): Error {
  return error instanceof SecretUnavailableError && error.retryable
    ? error
    : new ByocAwsProviderError('byoc_aws_not_ready');
}

/** Reads the Kilo role ARN the bootstrap principal assumes; an invalid or unreadable one is not ready. */
export async function readAwsKiloRoleArn(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const raw = await readCloudAgentNextSecret(env, 'AWS_BYOC_KILO_ROLE_ARN', ctx).catch(error => {
    throw bootstrapFailure(error);
  });
  const roleArn = awsRoleArnSchema.safeParse(raw);
  if (!roleArn.success) throw new ByocAwsProviderError('byoc_aws_not_ready');
  return roleArn.data;
}

/**
 * Reads the bootstrap principal (Infisical → STS in production) and its role from one bundle
 * version, and validates both. A failed read, malformed JSON or an invalid ARN is the same
 * `byoc_aws_not_ready` the runtime reports, never a raw schema or bundle error.
 */
export async function readAwsBootstrapConfiguration(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsBootstrapConfiguration> {
  const values = await readCloudAgentNextSecrets(env, BOOTSTRAP_NAMES, ctx).catch(error => {
    throw bootstrapFailure(error);
  });
  const credentials = awsCredentialsSchema.safeParse(parseJson(values.AWS_BYOC_CREDENTIALS ?? ''));
  const roleArn = awsRoleArnSchema.safeParse(values.AWS_BYOC_KILO_ROLE_ARN ?? '');
  if (!credentials.success || !roleArn.success)
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  return { credentials: credentials.data, roleArn: roleArn.data };
}

/**
 * The bootstrap configuration and a digest of it, from one bundle version. Customer sessions are
 * cached by the digest, so one snapshot must both key the cache and mint the session: reading
 * twice lets a revalidation land in between and caches a session under another snapshot's key.
 */
export async function readAwsBootstrapSnapshot(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsBootstrapSnapshot> {
  const configuration = await readAwsBootstrapConfiguration(env, ctx);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `${configuration.roleArn}\n${JSON.stringify(configuration.credentials)}`
    )
  );
  return {
    configuration,
    fingerprint: Array.from(new Uint8Array(digest), byte =>
      byte.toString(16).padStart(2, '0')
    ).join(''),
  };
}

/** Assumes the fixed Kilo role from an already-read, already-validated bootstrap configuration. */
export function assumeAwsKiloRoleFrom(
  configuration: AwsBootstrapConfiguration,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  return assumeAwsRole({
    credentials: configuration.credentials,
    region: 'us-east-1',
    roleArn: configuration.roleArn,
    fetch,
    signal,
  });
}

/** Runtime and onboarding use the same platform role and credential configuration. */
export async function assumeAwsKiloRole(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  return assumeAwsKiloRoleFrom(await readAwsBootstrapConfiguration(env, ctx), fetch, signal);
}

/** Runtime, egress and builds use the same two-hop role trust and scoped S3 and stack transport. */
export async function awsAccountAccess<Config extends AwsAccountConfiguration>(
  env: Env,
  configuration: Config,
  ctx?: SecretsExecutionContext,
  bootstrap?: AwsBootstrapConfiguration
) {
  try {
    const kilo = await assumeAwsKiloRoleFrom(
      bootstrap ?? (await readAwsBootstrapConfiguration(env, ctx))
    );
    const credentials = await assumeAwsRole({
      credentials: kilo,
      region: configuration.region,
      roleArn: configuration.roleArn,
      externalId: configuration.externalId,
    });
    if (credentials.expiresAt === undefined) throw new ByocAwsProviderError('byoc_aws_not_ready');
    const cloudformation = createAwsCloudformationClient({
      credentials,
      region: configuration.region,
    });
    return {
      config: configuration,
      credentials,
      expiresAt: credentials.expiresAt,
      readStack: (identity: string, signal?: AbortSignal) =>
        cloudformation.describeStack(identity, signal),
      objects: createAwsObjectStore({
        credentials,
        region: configuration.region,
        bucket: configuration.bucket,
      }),
    };
  } catch (error) {
    if (error instanceof AwsRequestError && error.status === 403)
      throw new ByocAwsProviderError('byoc_aws_forbidden');
    throw error;
  }
}
