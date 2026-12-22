import { z } from 'zod';
import { awsBucketSchema } from './aws-byoc';
import {
  awsEc2EgressAllocationIdSchema,
  awsEc2KmsKeyArnSchema,
  awsEc2SubnetIdSchema,
} from './aws-ec2';

/**
 * The versioned environment contract the CloudFormation stack writes to /etc/kilo/proxy.env.
 * The template UserData, the kilo-role boot allowlist, and every proxy service parser derive
 * their headers, keys, and validation from this module so they cannot drift apart.
 */
export const awsStackProxyVersionSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
export const awsStackProxyInstallationIdSchema = z.uuid();

/** First line prefix for proxy user data; each version appends its version name. */
export const AWS_STACK_PROXY_ENV_HEADER_PREFIX = '#kilo-proxy-env';

/** Runtime-only file overrides that are never part of the boot allowlist. */
export const awsStackProxyEnvFilePathSchema = z.string().min(1);

/** Per-key validation shared by the boot allowlist and every consumer environment schema. */
export const awsStackProxyEnvKeySchemas = {
  KILO_ORIGIN: z.string().min(1),
  KILO_INSTALLATION_ID: awsStackProxyInstallationIdSchema,
  KILO_PROXY_ADDRESS: z.ipv4(),
  KILO_LAUNCH_BUCKET: awsBucketSchema,
  KILO_KMS_KEY_ARN: awsEc2KmsKeyArnSchema,
  KILO_EGRESS_ALLOCATION_ID: awsEc2EgressAllocationIdSchema,
  KILO_PROXY_RELEASE_PARAM: z.string().min(1),
  KILO_STACK_NAME: z.string().min(1).max(128),
  KILO_PROXY_RESOURCE_ID: z.string().min(1).max(128),
  KILO_PUBLIC_SUBNET_ID: awsEc2SubnetIdSchema,
  KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT: z.enum(['true', 'false']),
} as const;

export type AwsStackProxyEnvKey = keyof typeof awsStackProxyEnvKeySchemas;

const AWS_STACK_PROXY_ENV_V1_KEYS = [
  'KILO_ORIGIN',
  'KILO_INSTALLATION_ID',
  'KILO_PROXY_ADDRESS',
  'KILO_LAUNCH_BUCKET',
  'KILO_KMS_KEY_ARN',
] as const satisfies readonly AwsStackProxyEnvKey[];

const AWS_STACK_PROXY_ENV_V2_ADDED_KEYS = [
  'KILO_EGRESS_ALLOCATION_ID',
  'KILO_PROXY_RELEASE_PARAM',
  'KILO_STACK_NAME',
  'KILO_PROXY_RESOURCE_ID',
  'KILO_PUBLIC_SUBNET_ID',
] as const satisfies readonly AwsStackProxyEnvKey[];

const AWS_STACK_PROXY_ENV_V3_ADDED_KEYS = [
  'KILO_VM_ENDPOINT_REQUIRE_PRIVILEGED_PORT',
] as const satisfies readonly AwsStackProxyEnvKey[];

const AWS_STACK_PROXY_ENV_V2_KEYS = [
  ...AWS_STACK_PROXY_ENV_V1_KEYS,
  ...AWS_STACK_PROXY_ENV_V2_ADDED_KEYS,
] as const;

/** Ordered keys each user-data version must set. Order is the template line order. */
export const awsStackProxyEnvVersions = {
  v1: {
    header: `${AWS_STACK_PROXY_ENV_HEADER_PREFIX} v1`,
    keys: AWS_STACK_PROXY_ENV_V1_KEYS,
  },
  v2: {
    header: `${AWS_STACK_PROXY_ENV_HEADER_PREFIX} v2`,
    keys: AWS_STACK_PROXY_ENV_V2_KEYS,
  },
  v3: {
    header: `${AWS_STACK_PROXY_ENV_HEADER_PREFIX} v3`,
    keys: [...AWS_STACK_PROXY_ENV_V2_KEYS, ...AWS_STACK_PROXY_ENV_V3_ADDED_KEYS] as const,
  },
} as const;

export type AwsStackProxyEnvVersion = keyof typeof awsStackProxyEnvVersions;

function envObjectSchema<Key extends AwsStackProxyEnvKey>(keys: readonly Key[]) {
  const shape = {} as { [Property in Key]: (typeof awsStackProxyEnvKeySchemas)[Property] };
  for (const key of keys) shape[key] = awsStackProxyEnvKeySchemas[key];
  return z.object(shape);
}

/** V1 user data, still accepted by stack-proxy for stacks launched before v2. */
export const awsStackProxyEnvV1Schema = envObjectSchema(awsStackProxyEnvVersions.v1.keys);
/** V2 user data, still accepted by stack-proxy for stacks launched before v3. */
export const awsStackProxyEnvV2Schema = envObjectSchema(awsStackProxyEnvVersions.v2.keys);
/** V3 user data emitted by the current CloudFormation template. */
export const awsStackProxyEnvV3Schema = envObjectSchema(awsStackProxyEnvVersions.v3.keys);
