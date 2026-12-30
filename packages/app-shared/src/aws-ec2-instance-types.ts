/**
 * AWS EC2 sandbox instance types shared by the presentation contract and
 * Node-native release tests. This module has zero imports and uses only
 * erasable TypeScript syntax so `node` can import it directly without a
 * bundler or the package's extensionless relative imports.
 */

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
