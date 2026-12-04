import { createAwsEc2Client } from '@kilocode/worker-utils/aws-ec2-client';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import type { Env } from '../types.js';
import { awsAccountAccess } from './aws-account-access.js';
import { validateAwsEc2Stack } from './aws-ec2-stack.js';
import { createAwsRoleSessionCache } from './aws-runtime-access.js';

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
    };
  });
}
