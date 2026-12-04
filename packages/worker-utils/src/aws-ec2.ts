import { z } from 'zod';
import {
  awsBucketSchema,
  awsExternalIdSchema,
  awsRegionSchema,
  awsRoleArnSchema,
  awsStackIdSchema,
} from './aws-byoc';

/** The launch template default, and the size every pinned configuration from before size tiers keeps. */
export const AWS_EC2_INSTANCE_TYPE = 'm7i.large';
/**
 * Instance types a sandbox launch may request. The stack's controller role allows
 * exactly this set in its RunInstances condition.
 */
export const AWS_EC2_INSTANCE_TYPES = [
  AWS_EC2_INSTANCE_TYPE,
  'c7i.large',
  'c7i.xlarge',
  'm7i.xlarge',
] as const;
export type AwsEc2InstanceType = (typeof AWS_EC2_INSTANCE_TYPES)[number];

/** x86 sizes the picker and sandbox info show. The instance itself reports its type. */
export const AWS_EC2_INSTANCE_CAPACITY: Readonly<
  Record<AwsEc2InstanceType, { vcpus: number; memoryGib: number }>
> = {
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
};

export const awsEc2InstanceTypeSchema = z.enum(AWS_EC2_INSTANCE_TYPES);

export function awsEc2InstanceCapacity(instanceType: AwsEc2InstanceType) {
  return AWS_EC2_INSTANCE_CAPACITY[instanceType];
}

/**
 * An updated stack declares the sandbox size tiers its launch permissions allow.
 * A stack created before size tiers has no output, so it keeps the one launch size.
 */
export const AWS_EC2_TIER_SUPPORT_OUTPUT = 'SandboxTierSupport';
export const AWS_EC2_TIER_SUPPORT_VERSION = '1';
/** The template's one encrypted sandbox disk. It keeps the workspace across stop and start. */
export const AWS_EC2_ROOT_VOLUME_GIB = 32;
export const AWS_EC2_STACK_VERSION = 1;
export const AWS_EC2_BYOC_ENVELOPE_SCHEME = 'byoc-aws-ec2-configuration-rsa-aes-256-gcm';
export const AWS_EC2_TAGS = {
  installation: 'KiloInstallation',
  generation: 'KiloSandboxGeneration',
  capture: 'KiloSnapshotCapture',
} as const;

const resourceId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}-(?:[a-f0-9]{8}|[a-f0-9]{17})$`));

export const awsEc2InstanceIdSchema = resourceId('i');
export const awsEc2VolumeIdSchema = resourceId('vol');
export const awsEc2SnapshotIdSchema = resourceId('snap');
export const awsEc2ImageIdSchema = resourceId('ami');
export const awsEc2SubnetIdSchema = resourceId('subnet');
export const awsEc2SecurityGroupIdSchema = resourceId('sg');
export const awsEc2LaunchTemplateIdSchema = resourceId('lt');
export const awsEc2NetworkInterfaceIdSchema = resourceId('eni');
export const awsEc2AccountIdSchema = z.string().regex(/^\d{12}$/);
export const awsEc2InstanceProfileArnSchema = z
  .string()
  .regex(/^arn:aws:iam::\d{12}:instance-profile\/[A-Za-z0-9+=,.@_/-]+$/);

export const awsEc2ByocConfigurationSchema = z
  .object({
    region: awsRegionSchema,
    roleArn: awsRoleArnSchema,
    externalId: awsExternalIdSchema,
    stackId: awsStackIdSchema,
    bucket: awsBucketSchema,
    templateVersion: z.literal(AWS_EC2_STACK_VERSION),
    subnetId: awsEc2SubnetIdSchema,
    securityGroupId: awsEc2SecurityGroupIdSchema,
    imageId: awsEc2ImageIdSchema,
    launchTemplateId: awsEc2LaunchTemplateIdSchema,
    launchTemplateVersion: z.number().int().positive(),
    installation: z.uuid(),
  })
  .strict()
  .refine(
    config => {
      const account = config.roleArn.split(':')[4];
      return config.stackId.split(':')[4] === account;
    },
    { message: 'EC2 resources must belong to the customer account' }
  );
export type AwsEc2ByocConfiguration = z.infer<typeof awsEc2ByocConfigurationSchema>;
