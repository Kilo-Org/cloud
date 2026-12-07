import { createAwsEc2Client } from '@kilocode/worker-utils/aws-ec2-client';
import {
  AWS_EC2_INSTANCE_TYPE,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { Env } from '../types.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { logger } from '../logger.js';
import {
  awsAccountAccess,
  readAwsBootstrapSnapshot,
  type AwsBootstrapSnapshot,
} from './aws-account-access.js';
import { ByocAwsProviderError } from './aws-errors.js';
import {
  awsEc2TierSupport,
  readAwsEc2StackForTiers,
  validateAwsEc2Stack,
} from './aws-ec2-stack.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';
import { ProviderLifecycleError } from '../sandbox-control/provider-failure.js';

/**
 * The approved host images gate every launch. A bundle that holds no usable value fails closed
 * with the same `byoc_aws_not_ready` the image check raises; a retryable broker outage keeps its
 * own error so the caller retries instead of failing the launch terminally.
 */
async function approvedHostImages(env: Env, ctx?: SecretsExecutionContext): Promise<string> {
  try {
    return await readCloudAgentNextSecret(env, 'AWS_EC2_HOST_AMI_IDS', ctx);
  } catch (error) {
    if (error instanceof SecretUnavailableError && error.retryable) throw error;
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  }
}

export function createAwsEc2RuntimeAccess(env: Env, ctx?: SecretsExecutionContext) {
  return createAwsRoleSessionCache(
    // A cached customer session outlives one launch, so it is only served while the bootstrap
    // principal and role it was minted under are still the current bundle's. One snapshot keys
    // the session and mints it, so a revalidation between two reads cannot mix the two.
    async (configuration: AwsEc2ByocConfiguration) => {
      const snapshot = await readAwsBootstrapSnapshot(env, ctx);
      return {
        cacheKey: `${JSON.stringify(configuration)}\n${snapshot.fingerprint}`,
        key: snapshot,
      };
    },
    async (configuration: AwsEc2ByocConfiguration, snapshot: AwsBootstrapSnapshot) => {
      const { credentials, ...access } = await awsAccountAccess(
        env,
        configuration,
        ctx,
        snapshot.configuration
      );
      const ec2 = createAwsEc2Client({ credentials, region: configuration.region });
      return {
        ...access,
        ec2,
        verifyLaunch: async () =>
          validateAwsEc2Stack({
            config: configuration,
            approvedImages: await approvedHostImages(env, ctx),
            read: signal => access.readStack(configuration.stackId, signal),
            validateTemplate: signal => ec2.validateLaunchTemplate(configuration, signal),
          }),
        /**
         * A stack created before sandbox size tiers has no output and allows one size.
         * Read the stack now rather than infer support from an AWS denial, which can
         * also mean a role or policy problem.
         */
        async assertTierSupport(instanceType: AwsEc2InstanceType, deadlineAt: number) {
          if (instanceType === AWS_EC2_INSTANCE_TYPE) return;
          const read = await readAwsEc2StackForTiers({
            read: signal => access.readStack(configuration.stackId, signal),
            deadlineAt,
          });
          if (read.kind === 'forbidden') throw new ProviderLifecycleError('byoc_aws_forbidden');
          if (read.kind === 'unavailable')
            throw new ProviderLifecycleError('byoc_aws_stack_unavailable');
          const support = awsEc2TierSupport(read.stack);
          if (support === 'supported') return;
          if (support === 'unavailable') {
            logger
              .withTags({ logTag: 'aws_ec2_stack_unavailable_for_tier_check' })
              .withFields({ provider: 'aws-ec2', instanceType, status: read.stack.status })
              .warn('AWS stack is not in a stable state for the sandbox size tier check');
            throw new ProviderLifecycleError('byoc_aws_stack_unavailable');
          }
          logger
            .withTags({ logTag: 'aws_ec2_stack_update_required' })
            .withFields({ provider: 'aws-ec2', instanceType })
            .warn('AWS stack does not support the requested sandbox size tier');
          throw new ProviderLifecycleError('byoc_aws_stack_outdated');
        },
      };
    },
    Date.now
  );
}
