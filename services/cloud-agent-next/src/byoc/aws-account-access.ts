import { createAwsCloudformationClient } from '@kilocode/worker-utils/aws-cloudformation';
import {
  assumeAwsRole,
  awsCredentialsSchema,
  AwsRequestError,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { readCloudAgentNextSecret, type CloudAgentNextSecretsEnv } from '../secrets.js';
import { createAwsObjectStore } from '../agent-sandbox/aws/object-store.js';
import { ByocAwsProviderError } from './aws-errors.js';

export type AwsAccountConfiguration = Pick<
  AwsEc2ByocConfiguration,
  'region' | 'roleArn' | 'externalId' | 'bucket' | 'stackId'
>;

/** Reads the bootstrap principal (Infisical → STS in production) and validates it. */
export async function readAwsBootstrapCredentials(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<AwsCredentials> {
  try {
    return awsCredentialsSchema.parse(
      JSON.parse(await readCloudAgentNextSecret(env, 'AWS_BYOC_CREDENTIALS', ctx))
    );
  } catch {
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
}

/** Runtime and onboarding use the same platform role and credential configuration. */
export async function assumeAwsKiloRole(
  env: CloudAgentNextSecretsEnv,
  ctx?: SecretsExecutionContext,
  fetch?: AwsFetch,
  signal?: AbortSignal
) {
  const bootstrap = await readAwsBootstrapCredentials(env, ctx);
  let roleArn: string;
  try {
    roleArn = await readCloudAgentNextSecret(env, 'AWS_BYOC_KILO_ROLE_ARN', ctx);
  } catch {
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
  if (!roleArn) throw new ByocAwsProviderError('byoc_aws_not_ready');
  return assumeAwsRole({
    credentials: bootstrap,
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
