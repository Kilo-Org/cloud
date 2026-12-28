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
