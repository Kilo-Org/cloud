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
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { readCloudAgentNextSecret, type CloudAgentNextSecretsEnv } from '../secrets.js';
import { createAwsObjectStore } from '../agent-sandbox/aws/object-store.js';
import { ByocAwsProviderError } from './aws-errors.js';

export type AwsAccountConfiguration = Pick<
  AwsEc2ByocConfiguration,
  'region' | 'roleArn' | 'externalId' | 'bucket' | 'stackId'
>;

/** The bootstrap principal and the one role it may assume, both validated. */
export type AwsBootstrapConfiguration = { credentials: AwsCredentials; roleArn: string };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Reads the Kilo role ARN the bootstrap principal assumes; an invalid or unreadable one is not ready. */
export async function readAwsKiloRoleArn(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  let raw: string;
  try {
    raw = await readCloudAgentNextSecret(env, 'AWS_BYOC_KILO_ROLE_ARN', ctx);
  } catch {
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
  const roleArn = awsRoleArnSchema.safeParse(raw);
  if (!roleArn.success) throw new ByocAwsProviderError('byoc_aws_not_ready');
  return roleArn.data;
}

/**
 * Reads the bootstrap principal (Infisical → STS in production) and its role, and validates both.
 * A failed read, malformed JSON or an invalid ARN is the same `byoc_aws_not_ready` the runtime
 * reports, never a raw schema or bundle error.
 */
export async function readAwsBootstrapConfiguration(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsBootstrapConfiguration> {
  const [rawCredentials, roleArn] = await Promise.all([
    readCloudAgentNextSecret(env, 'AWS_BYOC_CREDENTIALS', ctx).catch(() => {
      throw new ByocAwsProviderError('byoc_aws_not_ready');
    }),
    readAwsKiloRoleArn(env, ctx),
  ]);
  const credentials = awsCredentialsSchema.safeParse(parseJson(rawCredentials));
  if (!credentials.success) throw new ByocAwsProviderError('byoc_aws_not_ready');
  return { credentials: credentials.data, roleArn };
}

/**
 * A digest of the bootstrap configuration, read and validated now. Customer role sessions outlive
 * one launch, so this runs before every cached session is served: a changed principal or role
 * starts a new chain, and a removed one refuses the operation instead of reusing the old chain.
 */
export async function awsBootstrapFingerprint(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const { credentials, roleArn } = await readAwsBootstrapConfiguration(env, ctx);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${roleArn}\n${JSON.stringify(credentials)}`)
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Runtime and onboarding use the same platform role and credential configuration. */
export async function assumeAwsKiloRole(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  const { credentials, roleArn } = await readAwsBootstrapConfiguration(env, ctx);
  return assumeAwsRole({
    credentials,
    region: 'us-east-1',
    roleArn,
    fetch,
    signal,
  });
}

/** Runtime, egress and builds use the same two-hop role trust and scoped S3 and stack transport. */
export async function awsAccountAccess<Config extends AwsAccountConfiguration>(
  env: Env,
  configuration: Config,
  ctx?: SecretsExecutionContext
) {
  try {
    const kilo = await assumeAwsKiloRole(env, ctx);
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
