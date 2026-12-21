import { z } from 'zod';
import {
  awsBucketSchema,
  awsExternalIdSchema,
  awsRegionSchema,
  awsRoleArnAccountId,
  awsRoleArnSchema,
  awsStackIdSchema,
} from './aws-byoc';
import { awsEc2ImageIdRegex } from './aws-patterns';

export {
  AWS_EC2_IMAGE_ID_PATTERN,
  AWS_EC2_OPTIONAL_IMAGE_ID_PATTERN,
  AWS_S3_BUCKET_NAME_PATTERN,
  awsEc2ImageIdRegex,
  awsS3BucketNameRegex,
} from './aws-patterns';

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

/**
 * An updated stack declares the sandbox size tiers its launch permissions allow.
 * A stack created before size tiers has no output, so it keeps the one launch size.
 */
export const AWS_EC2_TIER_SUPPORT_OUTPUT = 'SandboxTierSupport';
export const AWS_EC2_TIER_SUPPORT_VERSION = '1';
/** The template's one encrypted sandbox disk. It keeps the workspace across stop and start. */
export const AWS_EC2_ROOT_VOLUME_GIB = 32;
export const AWS_EC2_MIN_STACK_VERSION = 1;
export const AWS_EC2_MAX_STACK_VERSION = 2;
export const AWS_EC2_STACK_VERSION = AWS_EC2_MAX_STACK_VERSION;
export const awsEc2TemplateVersionSchema = z
  .number()
  .int()
  .min(AWS_EC2_MIN_STACK_VERSION)
  .max(AWS_EC2_MAX_STACK_VERSION);
export const AWS_EC2_BYOC_ENVELOPE_SCHEME = 'byoc-aws-ec2-configuration-rsa-aes-256-gcm';
export const AWS_EC2_TAGS = {
  installation: 'KiloInstallation',
  generation: 'KiloSandboxGeneration',
  capture: 'KiloSnapshotCapture',
} as const;
/** Maximum UTF-8 byte size of a launch document across the Worker, proxy, and VM runtime. */
export const AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES = 262_144;

export type AwsEc2HostObjectKind = 'launch' | 'stopped';
export type AwsEc2HostObjectIdentity = {
  kind: AwsEc2HostObjectKind;
  region: string;
  accountId: string;
  instanceId: string;
  allocationId: string;
};

type AwsEc2HostObjectKeyPart =
  | { readonly literal: string }
  | { readonly field: keyof AwsEc2HostObjectIdentity; readonly pattern: string };

/**
 * One description of the persisted EC2 host-object key. The writer renders it and the parser
 * builds its pattern from it, so generated and accepted keys cannot drift.
 */
const AWS_EC2_HOST_OBJECT_KEY_LAYOUT: readonly AwsEc2HostObjectKeyPart[] = [
  { literal: 'kilo/' },
  { field: 'kind', pattern: 'launch|stopped' },
  { literal: '/' },
  { literal: 'arn:aws:ec2:' },
  { field: 'region', pattern: '[a-z0-9-]+' },
  { literal: ':' },
  { field: 'accountId', pattern: '\\d{12}' },
  { literal: ':instance/' },
  { field: 'instanceId', pattern: 'i-(?:[a-f0-9]{8}|[a-f0-9]{17})' },
  { literal: '/' },
  { field: 'allocationId', pattern: '[a-f0-9-]+' },
  { literal: '.json' },
];
const awsEc2HostObjectKeyFields = AWS_EC2_HOST_OBJECT_KEY_LAYOUT.flatMap(part =>
  'field' in part ? [part.field] : []
);
const awsEc2HostObjectKeyPattern = new RegExp(
  `^${AWS_EC2_HOST_OBJECT_KEY_LAYOUT.map(part =>
    'literal' in part ? part.literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : `(${part.pattern})`
  ).join('')}$`
);

/** The S3 key for one allocation's launch document or clean-stop marker. */
export function awsEc2HostObjectKey(identity: AwsEc2HostObjectIdentity): string {
  return AWS_EC2_HOST_OBJECT_KEY_LAYOUT.map(part =>
    'literal' in part ? part.literal : identity[part.field]
  ).join('');
}

/** Parses and validates an EC2 launch/clean-stop object key; returns null for any other key. */
export function parseAwsEc2HostObjectKey(key: string): AwsEc2HostObjectIdentity | null {
  const match = awsEc2HostObjectKeyPattern.exec(key);
  if (!match) return null;
  const value = (field: keyof AwsEc2HostObjectIdentity) =>
    match[awsEc2HostObjectKeyFields.indexOf(field) + 1];
  const kind = value('kind');
  const region = value('region');
  const accountId = value('accountId');
  const instanceId = value('instanceId');
  const allocationId = value('allocationId');
  if (!kind || !region || !accountId || !instanceId || !allocationId) return null;
  if (!z.uuid().safeParse(allocationId).success) return null;
  return {
    kind: kind as AwsEc2HostObjectKind,
    region,
    accountId,
    instanceId,
    allocationId,
  };
}

const resourceId = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}-(?:[a-f0-9]{8}|[a-f0-9]{17})$`));

export const awsEc2InstanceIdSchema = resourceId('i');
export const awsEc2VolumeIdSchema = resourceId('vol');
export const awsEc2SnapshotIdSchema = resourceId('snap');
export const awsEc2ImageIdSchema = z.string().regex(awsEc2ImageIdRegex);
export const awsEc2SubnetIdSchema = resourceId('subnet');
export const awsEc2SecurityGroupIdSchema = resourceId('sg');
export const awsEc2LaunchTemplateIdSchema = resourceId('lt');
export const awsEc2NetworkInterfaceIdSchema = resourceId('eni');
export const awsEc2EgressAllocationIdSchema = z.string().regex(/^eipalloc-[a-f0-9]{8,17}$/);
export const awsEc2KmsKeyArnSchema = z
  .string()
  .regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]{36}$/);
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
    templateVersion: awsEc2TemplateVersionSchema,
    subnetId: awsEc2SubnetIdSchema,
    securityGroupId: awsEc2SecurityGroupIdSchema,
    imageId: awsEc2ImageIdSchema,
    launchTemplateId: awsEc2LaunchTemplateIdSchema,
    launchTemplateVersion: z.number().int().positive(),
    installation: z.uuid(),
    /** Pinned allowlist & stack crypto invariants. Absent only on pre-pin stored records. */
    egressAllocationId: awsEc2EgressAllocationIdSchema.optional(),
    egressIp: z.ipv4().optional(),
    kmsKeyArn: awsEc2KmsKeyArnSchema.optional(),
  })
  .strict()
  .refine(
    config => {
      const account = awsRoleArnAccountId(config.roleArn);
      if (!account || config.stackId.split(':')[4] !== account) return false;
      if (config.kmsKeyArn) {
        const parts = config.kmsKeyArn.split(':');
        if (parts[3] !== config.region || parts[4] !== account) return false;
      }
      return true;
    },
    { message: 'EC2 resources must belong to the customer account' }
  );
export type AwsEc2ByocConfiguration = z.infer<typeof awsEc2ByocConfigurationSchema>;

/**
 * Compares the immutable identity of an AWS EC2 BYOC stack. Mutable fields updated in-place by
 * CloudFormation (`templateVersion`, `imageId`, `launchTemplateVersion`) are ignored so retained
 * workspaces resume cleanly across stack updates.
 */
export function sameAwsEc2StackIdentity(
  a: AwsEc2ByocConfiguration,
  b: AwsEc2ByocConfiguration
): boolean {
  return (
    a.region === b.region &&
    a.roleArn === b.roleArn &&
    a.externalId === b.externalId &&
    a.stackId === b.stackId &&
    a.installation === b.installation &&
    a.bucket === b.bucket &&
    a.subnetId === b.subnetId &&
    a.securityGroupId === b.securityGroupId &&
    a.launchTemplateId === b.launchTemplateId &&
    (a.egressAllocationId === undefined ||
      b.egressAllocationId === undefined ||
      a.egressAllocationId === b.egressAllocationId) &&
    (a.egressIp === undefined || b.egressIp === undefined || a.egressIp === b.egressIp) &&
    (a.kmsKeyArn === undefined || b.kmsKeyArn === undefined || a.kmsKeyArn === b.kmsKeyArn)
  );
}
