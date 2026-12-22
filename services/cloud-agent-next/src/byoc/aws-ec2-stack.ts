import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_MAX_STACK_VERSION,
  AWS_EC2_MIN_STACK_VERSION,
  AWS_EC2_TIER_SUPPORT_OUTPUT,
  AWS_EC2_TIER_SUPPORT_VERSION,
  awsEc2ByocConfigurationSchema,
  awsEc2EgressAllocationIdSchema,
  awsEc2ImageIdSchema,
  awsEc2KmsKeyArnSchema,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import { ByocAwsProviderError, isTransientAwsRequestError } from './aws-errors.js';

export const AWS_EC2_STACK_PARAMETERS = {
  KiloRoleArn: 'KiloRoleArn',
  ExternalId: 'ExternalId',
  InstallationId: 'InstallationId',
  KiloOrigin: 'KiloOrigin',
  EgressAllocationId: 'EgressAllocationId',
  HostAmiId: 'HostAmiId',
  ProxyAmiId: 'ProxyAmiId',
  ProxyRelease: 'ProxyRelease',
  ProxyInstanceType: 'ProxyInstanceType',
  RequirePrivilegedSourcePort: 'RequirePrivilegedSourcePort',
  PermissionsBoundaryArn: 'PermissionsBoundaryArn',
} as const;

export type AwsEc2StackParameter = keyof typeof AWS_EC2_STACK_PARAMETERS;

export type AwsEc2StackParameterMetadata = {
  /** Whether Quick-Create emits the parameter, and whether that depends on Template v2 mappings. */
  quickCreate: 'always' | 'v2' | 'never';
  /** How a Change Set preserves the parameter from the live stack. */
  preserveOnUpdate: 'always' | 'when-set' | 'never';
};

export const AWS_EC2_STACK_PARAMETER_METADATA = {
  KiloRoleArn: { quickCreate: 'always', preserveOnUpdate: 'always' },
  ExternalId: { quickCreate: 'always', preserveOnUpdate: 'always' },
  InstallationId: { quickCreate: 'always', preserveOnUpdate: 'always' },
  KiloOrigin: { quickCreate: 'always', preserveOnUpdate: 'always' },
  EgressAllocationId: { quickCreate: 'always', preserveOnUpdate: 'always' },
  HostAmiId: { quickCreate: 'always', preserveOnUpdate: 'always' },
  ProxyAmiId: { quickCreate: 'v2', preserveOnUpdate: 'always' },
  ProxyRelease: { quickCreate: 'never', preserveOnUpdate: 'always' },
  ProxyInstanceType: { quickCreate: 'never', preserveOnUpdate: 'always' },
  RequirePrivilegedSourcePort: { quickCreate: 'never', preserveOnUpdate: 'when-set' },
  PermissionsBoundaryArn: { quickCreate: 'never', preserveOnUpdate: 'when-set' },
} as const satisfies Record<AwsEc2StackParameter, AwsEc2StackParameterMetadata>;

type AwsEc2QuickCreateMetadata<K extends AwsEc2StackParameter> =
  (typeof AWS_EC2_STACK_PARAMETER_METADATA)[K];

export type AwsEc2QuickCreateParameter = {
  [K in AwsEc2StackParameter]: AwsEc2QuickCreateMetadata<K>['quickCreate'] extends 'never'
    ? never
    : K;
}[AwsEc2StackParameter];

export const AWS_EC2_STACK_OUTPUTS = {
  Provider: 'Provider',
  TemplateVersion: 'TemplateVersion',
  InstallationId: 'InstallationId',
  ControllerRoleArn: 'ControllerRoleArn',
  ArtifactBucket: 'ArtifactBucket',
  PrivateSubnetId: 'PrivateSubnetId',
  HostSecurityGroupId: 'HostSecurityGroupId',
  HostAmiId: 'HostAmiId',
  LaunchTemplateId: 'LaunchTemplateId',
  LaunchTemplateVersion: 'LaunchTemplateVersion',
  EgressAllocationId: 'EgressAllocationId',
  KmsKeyArn: 'KmsKeyArn',
  ProxyAmiId: 'ProxyAmiId',
  ProxyInstanceId: 'ProxyInstanceId',
  TierSupport: AWS_EC2_TIER_SUPPORT_OUTPUT,
} as const;

/**
 * An updated stack advertises the sandbox size tiers its launch role allows.
 * A stack created before tiers has no output and keeps the launch template size,
 * so its absence is not an error here: only a new size fails, before RunInstances.
 */
export function awsEc2StackSupportsTiers(stack: AwsStack): boolean {
  return stack.outputs[AWS_EC2_STACK_OUTPUTS.TierSupport] === AWS_EC2_TIER_SUPPORT_VERSION;
}

const READY_STACK_STATUSES = [
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'UPDATE_ROLLBACK_COMPLETE',
] as const;

/** A stack with a settled state, so its outputs are authoritative. */
export function isAwsEc2StackReady(stack: Pick<AwsStack, 'status'>): boolean {
  return (READY_STACK_STATUSES as readonly string[]).includes(stack.status);
}

export type AwsEc2TierSupport = 'supported' | 'update_required' | 'unavailable';

/**
 * The tier gate decision for a stack. An in-progress or failed stack can omit
 * outputs, so it is not evidence that the stack is old: report it as unavailable.
 */
export function awsEc2TierSupport(stack: AwsStack): AwsEc2TierSupport {
  if (!isAwsEc2StackReady(stack)) return 'unavailable';
  return awsEc2StackSupportsTiers(stack) ? 'supported' : 'update_required';
}

const POSITIVE_INTEGER = /^[1-9]\d*$/;

export type AwsEc2StackConfigurationFailure =
  | 'provider_mismatch'
  | 'template_version_exact_mismatch'
  | 'template_version_unsupported'
  | 'pinned_output_mismatch'
  | 'invalid_output';

export type AwsEc2StackConfigurationParse =
  | { ok: true; configuration: AwsEc2ByocConfiguration }
  | { ok: false; failures: readonly AwsEc2StackConfigurationFailure[] };

export type AwsEc2StackConfigurationBase = Pick<
  AwsEc2ByocConfiguration,
  'region' | 'roleArn' | 'externalId' | 'stackId' | 'installation' | 'egressIp'
>;

export type AwsEc2StackConfigurationPins = {
  artifactBucket?: string;
  privateSubnetId?: string;
  hostSecurityGroupId?: string;
  launchTemplateId?: string;
  imageId?: string;
  egressAllocationId?: string;
  kmsKeyArn?: string;
};

/**
 * Parses and validates CloudFormation stack outputs into an `AwsEc2ByocConfiguration` from the
 * canonical output catalog. Callers map the returned failures to their own error contracts while
 * keeping their existing error precedence.
 */
export function parseAwsEc2StackConfiguration(input: {
  stack: AwsStack;
  base: AwsEc2StackConfigurationBase;
  expectedTemplateVersion?: number;
  pins?: AwsEc2StackConfigurationPins;
}): AwsEc2StackConfigurationParse {
  const outputs = input.stack.outputs;
  const pins = input.pins ?? {};
  const failures: AwsEc2StackConfigurationFailure[] = [];
  if (outputs[AWS_EC2_STACK_OUTPUTS.Provider] !== 'aws-ec2') failures.push('provider_mismatch');
  if (
    input.stack.stackId !== input.base.stackId ||
    outputs[AWS_EC2_STACK_OUTPUTS.InstallationId] !== input.base.installation ||
    outputs[AWS_EC2_STACK_OUTPUTS.ControllerRoleArn] !== input.base.roleArn ||
    (pins.artifactBucket !== undefined &&
      outputs[AWS_EC2_STACK_OUTPUTS.ArtifactBucket] !== pins.artifactBucket) ||
    (pins.privateSubnetId !== undefined &&
      outputs[AWS_EC2_STACK_OUTPUTS.PrivateSubnetId] !== pins.privateSubnetId) ||
    (pins.hostSecurityGroupId !== undefined &&
      outputs[AWS_EC2_STACK_OUTPUTS.HostSecurityGroupId] !== pins.hostSecurityGroupId) ||
    (pins.launchTemplateId !== undefined &&
      outputs[AWS_EC2_STACK_OUTPUTS.LaunchTemplateId] !== pins.launchTemplateId) ||
    (pins.imageId !== undefined && outputs[AWS_EC2_STACK_OUTPUTS.HostAmiId] !== pins.imageId) ||
    (pins.egressAllocationId !== undefined &&
      outputs[AWS_EC2_STACK_OUTPUTS.EgressAllocationId] !== pins.egressAllocationId) ||
    (pins.kmsKeyArn !== undefined && outputs[AWS_EC2_STACK_OUTPUTS.KmsKeyArn] !== pins.kmsKeyArn)
  )
    failures.push('pinned_output_mismatch');

  const templateVersionText = outputs[AWS_EC2_STACK_OUTPUTS.TemplateVersion] ?? '';
  const templateVersion = POSITIVE_INTEGER.test(templateVersionText)
    ? Number(templateVersionText)
    : undefined;
  if (input.expectedTemplateVersion !== undefined) {
    if (templateVersionText !== String(input.expectedTemplateVersion))
      failures.push('template_version_exact_mismatch');
  } else if (
    templateVersion === undefined ||
    templateVersion < AWS_EC2_MIN_STACK_VERSION ||
    templateVersion > AWS_EC2_MAX_STACK_VERSION
  )
    failures.push('template_version_unsupported');

  const imageId = awsEc2ImageIdSchema.safeParse(outputs[AWS_EC2_STACK_OUTPUTS.HostAmiId]);
  const launchTemplateVersionText = outputs[AWS_EC2_STACK_OUTPUTS.LaunchTemplateVersion] ?? '';
  const launchTemplateVersionValid = POSITIVE_INTEGER.test(launchTemplateVersionText);
  const egressAllocationIdText = outputs[AWS_EC2_STACK_OUTPUTS.EgressAllocationId];
  const egressAllocationId = egressAllocationIdText
    ? awsEc2EgressAllocationIdSchema.safeParse(egressAllocationIdText)
    : undefined;
  const kmsKeyArnText = outputs[AWS_EC2_STACK_OUTPUTS.KmsKeyArn];
  const kmsKeyArn = kmsKeyArnText ? awsEc2KmsKeyArnSchema.safeParse(kmsKeyArnText) : undefined;
  const liveEgressAllocationId = egressAllocationId?.success ? egressAllocationId.data : undefined;
  const liveKmsKeyArn = kmsKeyArn?.success ? kmsKeyArn.data : undefined;
  let configuration: AwsEc2ByocConfiguration | undefined;
  if (
    templateVersion !== undefined &&
    imageId.success &&
    launchTemplateVersionValid &&
    (!egressAllocationId || egressAllocationId.success) &&
    (!kmsKeyArn || kmsKeyArn.success)
  ) {
    const parsed = awsEc2ByocConfigurationSchema.safeParse({
      region: input.base.region,
      roleArn: input.base.roleArn,
      externalId: input.base.externalId,
      stackId: input.base.stackId,
      bucket: outputs[AWS_EC2_STACK_OUTPUTS.ArtifactBucket],
      templateVersion,
      subnetId: outputs[AWS_EC2_STACK_OUTPUTS.PrivateSubnetId],
      securityGroupId: outputs[AWS_EC2_STACK_OUTPUTS.HostSecurityGroupId],
      imageId: imageId.data,
      launchTemplateId: outputs[AWS_EC2_STACK_OUTPUTS.LaunchTemplateId],
      launchTemplateVersion: Number(launchTemplateVersionText),
      installation: input.base.installation,
      ...(input.base.egressIp ? { egressIp: input.base.egressIp } : {}),
      ...(liveEgressAllocationId ? { egressAllocationId: liveEgressAllocationId } : {}),
      ...(liveKmsKeyArn ? { kmsKeyArn: liveKmsKeyArn } : {}),
    });
    if (parsed.success) configuration = parsed.data;
  }
  if (!configuration) failures.push('invalid_output');
  if (failures.length === 0 && configuration) return { ok: true, configuration };
  return { ok: false, failures };
}

/**
 * Verifies immutable stack identity and pinned invariants, and resolves live mutable stack outputs
 * (`TemplateVersion`, `HostAmiId`, numbered `LaunchTemplateVersion`) from a settled `DescribeStacks`
 * response so in-place CloudFormation stack updates take effect without invalidating the connection.
 */
export function assertAwsEc2Stack(
  stack: AwsStack,
  config: AwsEc2ByocConfiguration
): AwsEc2ByocConfiguration {
  if (stack.status.endsWith('_IN_PROGRESS'))
    throw new ByocAwsProviderError('byoc_aws_stack_unavailable');
  if (!isAwsEc2StackReady(stack)) throw new ByocAwsProviderError('byoc_aws_not_ready');
  const parsed = parseAwsEc2StackConfiguration({
    stack,
    base: {
      region: config.region,
      roleArn: config.roleArn,
      externalId: config.externalId,
      stackId: config.stackId,
      installation: config.installation,
      ...(config.egressIp ? { egressIp: config.egressIp } : {}),
    },
    pins: {
      artifactBucket: config.bucket,
      privateSubnetId: config.subnetId,
      hostSecurityGroupId: config.securityGroupId,
      launchTemplateId: config.launchTemplateId,
      ...(config.egressAllocationId ? { egressAllocationId: config.egressAllocationId } : {}),
      ...(config.kmsKeyArn ? { kmsKeyArn: config.kmsKeyArn } : {}),
    },
  });
  if (!parsed.ok) {
    if (
      parsed.failures.includes('provider_mismatch') ||
      parsed.failures.includes('template_version_unsupported')
    )
      throw new ByocAwsProviderError('byoc_aws_stack_outdated');
    throw new ByocAwsProviderError('byoc_aws_connection_changed');
  }
  return parsed.configuration;
}

/** Resolves the live stack configuration and requires its live `HostAmiId` to be allowlisted. */
export function resolveAwsEc2Stack(
  stack: AwsStack,
  config: AwsEc2ByocConfiguration,
  approvedImages: string | undefined
): AwsEc2ByocConfiguration {
  const resolved = assertAwsEc2Stack(stack, config);
  if (!isApprovedAwsEc2Image(approvedImages, resolved.imageId))
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  return resolved;
}

export type TierStackRead =
  | { kind: 'stack'; stack: AwsStack }
  | { kind: 'forbidden' }
  | { kind: 'unavailable' };

const TIER_READ_ATTEMPTS = 3;
const TIER_READ_TIMEOUT_MS = 8000;
const TIER_READ_BACKOFF_MS = 250;

function isTransientReadError(error: unknown): boolean {
  if (error instanceof AwsRequestError)
    return isTransientAwsRequestError(error) || /throttl/i.test(error.code);
  const name = error instanceof Error ? error.name : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

/**
 * Read the stack for the tier gate. Launch validation read it already, but the
 * output cannot be shared across the allocation's calls, so a single timeout or
 * throttled response retries within the launch deadline instead of failing a turn.
 */
export async function readAwsEc2StackForTiers(input: {
  read(signal: AbortSignal): Promise<AwsStack>;
  deadlineAt: number;
  now?: () => number;
  sleep?(ms: number): Promise<void>;
}): Promise<TierStackRead> {
  const now = () => input.now?.() ?? Date.now();
  const sleep = (ms: number) =>
    input.sleep ? input.sleep(ms) : new Promise<void>(r => setTimeout(r, ms));
  for (let attempt = 0; attempt < TIER_READ_ATTEMPTS; attempt += 1) {
    const remaining = input.deadlineAt - now();
    if (remaining <= 0) return { kind: 'unavailable' };
    try {
      return {
        kind: 'stack',
        stack: await input.read(AbortSignal.timeout(Math.min(TIER_READ_TIMEOUT_MS, remaining))),
      };
    } catch (error) {
      if (error instanceof AwsRequestError && error.status === 403) return { kind: 'forbidden' };
      if (!isTransientReadError(error) || attempt === TIER_READ_ATTEMPTS - 1)
        return { kind: 'unavailable' };
      const backoff = Math.min(TIER_READ_BACKOFF_MS * 2 ** attempt, input.deadlineAt - now());
      if (backoff <= 0) return { kind: 'unavailable' };
      await sleep(backoff);
    }
  }
  return { kind: 'unavailable' };
}

export function isApprovedAwsEc2Image(
  approvedImages: string | undefined,
  imageId: string
): boolean {
  return approvedImages?.split(',').some(image => image.trim() === imageId) === true;
}

export async function validateAwsEc2Stack(input: {
  config: AwsEc2ByocConfiguration;
  approvedImages: string | undefined;
  read(signal: AbortSignal): Promise<AwsStack>;
  validateTemplate(resolved: AwsEc2ByocConfiguration, signal: AbortSignal): Promise<void>;
}): Promise<{ config: AwsEc2ByocConfiguration; stack: AwsStack }> {
  if (!input.approvedImages?.trim()) throw new ByocAwsProviderError('byoc_aws_not_ready');
  const signal = AbortSignal.timeout(8000);
  try {
    const stack = await input.read(signal);
    const resolved = resolveAwsEc2Stack(stack, input.config, input.approvedImages);
    await input.validateTemplate(resolved, signal);
    return { config: resolved, stack };
  } catch (error) {
    if (!(error instanceof AwsRequestError)) throw error;
    if (error.status === 403) throw new ByocAwsProviderError('byoc_aws_forbidden');
    if (error.status === 422) throw new ByocAwsProviderError('byoc_aws_connection_changed');
    throw new ByocAwsProviderError('byoc_aws_stack_unavailable');
  }
}
