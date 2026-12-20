/**
 * Dependency-free canonical EC2 sandbox instance types. The stack template test
 * imports this module directly in Node, so it must have no runtime dependencies.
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

/** x86 sizes the picker and sandbox info show. The instance itself reports its type. */
export const AWS_EC2_INSTANCE_CAPACITY: Readonly<
  Record<AwsEc2InstanceType, { vcpus: number; memoryGib: number }>
> = {
  'm7i.large': { vcpus: 2, memoryGib: 8 },
  'c7i.large': { vcpus: 2, memoryGib: 4 },
  'c7i.xlarge': { vcpus: 4, memoryGib: 8 },
  'm7i.xlarge': { vcpus: 4, memoryGib: 16 },
};
