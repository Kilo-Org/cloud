import { createAwsEc2Client } from '@kilocode/worker-utils/aws-ec2-client';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_INSTANCE_TYPE,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { Env } from '../types.js';
import { logger } from '../logger.js';
import { awsAccountAccess } from './aws-account-access.js';
import { awsEc2StackSupportsTiers, validateAwsEc2Stack } from './aws-ec2-stack.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';
import { ProviderLifecycleError } from '../sandbox-control/provider-failure.js';

export function createAwsEc2RuntimeAccess(env: Env) {
  return createAwsRoleSessionCache(async (configuration: AwsEc2ByocConfiguration) => {
    const { credentials, ...access } = await awsAccountAccess(env, configuration);
    const ec2 = createAwsEc2Client({ credentials, region: configuration.region });
    return {
      ...access,
      ec2,
      verifyLaunch: () =>
        validateAwsEc2Stack({
          config: configuration,
          approvedImages: env.AWS_EC2_HOST_AMI_IDS,
          read: signal => access.readStack(configuration.stackId, signal),
          validateTemplate: signal => ec2.validateLaunchTemplate(configuration, signal),
        }),
      /**
       * A stack created before sandbox size tiers has no output and allows one size.
       * Read the stack now rather than infer support from an AWS denial, which can
       * also mean a role or policy problem.
       */
      async assertTierSupport(instanceType: AwsEc2InstanceType) {
        if (instanceType === AWS_EC2_INSTANCE_TYPE) return;
        let stack: AwsStack;
        try {
          stack = await access.readStack(configuration.stackId, AbortSignal.timeout(8000));
        } catch (error) {
          if (error instanceof AwsRequestError && error.status === 403)
            throw new ProviderLifecycleError('byoc_aws_forbidden');
          throw new ProviderLifecycleError('byoc_aws_stack_unavailable');
        }
        if (awsEc2StackSupportsTiers(stack)) return;
        logger
          .withTags({ logTag: 'aws_ec2_stack_update_required' })
          .withFields({
            provider: 'aws-ec2',
            instanceType,
            stackId: configuration.stackId,
          })
          .warn('AWS stack does not support the requested sandbox size tier');
        throw new ProviderLifecycleError('byoc_aws_stack_update_required');
      },
    };
  });
}
