import { describe, expect, it } from 'vitest';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import { AWS_EC2_TIER_SUPPORT_OUTPUT } from '@kilocode/worker-utils/aws-ec2';
import { assertAwsEc2Stack, awsEc2StackSupportsTiers } from './aws-ec2-stack.js';

const config = {
  region: 'us-east-1' as const,
  roleArn: 'arn:aws:iam::123456789012:role/customer',
  externalId: '00000000000000000000000000000001',
  stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/customer/12345678-abcd',
  bucket: 'sandbox-bucket',
  templateVersion: 1 as const,
  subnetId: 'subnet-0123456789abcdef0',
  securityGroupId: 'sg-0123456789abcdef0',
  imageId: 'ami-0123456789abcdef0',
  launchTemplateId: 'lt-0123456789abcdef0',
  launchTemplateVersion: 4,
  installation: '00000000-0000-4000-8000-000000000001',
};

function stack(outputs: Record<string, string>): AwsStack {
  return {
    stackId: config.stackId,
    stackName: 'customer',
    status: 'CREATE_COMPLETE',
    parameters: {},
    outputs: {
      Provider: 'aws-ec2',
      TemplateVersion: String(config.templateVersion),
      InstallationId: config.installation,
      ControllerRoleArn: config.roleArn,
      ArtifactBucket: config.bucket,
      PrivateSubnetId: config.subnetId,
      HostSecurityGroupId: config.securityGroupId,
      HostAmiId: config.imageId,
      LaunchTemplateId: config.launchTemplateId,
      LaunchTemplateVersion: String(config.launchTemplateVersion),
      ...outputs,
    },
  };
}

describe('AWS EC2 sandbox stack contract', () => {
  it('accepts a stack created before sandbox size tiers and reports one size', () => {
    expect(() => assertAwsEc2Stack(stack({}), config)).not.toThrow();
    expect(awsEc2StackSupportsTiers(stack({}))).toBe(false);
  });

  it('reports size tier support only for the current marker', () => {
    expect(awsEc2StackSupportsTiers(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '1' }))).toBe(true);
    expect(awsEc2StackSupportsTiers(stack({ [AWS_EC2_TIER_SUPPORT_OUTPUT]: '2' }))).toBe(false);
  });

  it('rejects a stack whose launch template differs from the stored configuration', () => {
    expect(() => assertAwsEc2Stack(stack({ LaunchTemplateVersion: '5' }), config)).toThrow(
      'byoc_aws_connection_changed'
    );
  });
});
