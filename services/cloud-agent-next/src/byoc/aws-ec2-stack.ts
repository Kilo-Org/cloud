import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_STACK_VERSION,
  AWS_EC2_TIER_SUPPORT_OUTPUT,
  AWS_EC2_TIER_SUPPORT_VERSION,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import { ByocAwsProviderError } from './aws-errors.js';

/**
 * An updated stack advertises the sandbox size tiers its launch role allows.
 * A stack created before tiers has no output and keeps the launch template size,
 * so its absence is not an error here: only a new size fails, before RunInstances.
 */
export function awsEc2StackSupportsTiers(stack: AwsStack): boolean {
  return stack.outputs[AWS_EC2_TIER_SUPPORT_OUTPUT] === AWS_EC2_TIER_SUPPORT_VERSION;
}

const READY_STACK_STATUSES = [
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'UPDATE_ROLLBACK_COMPLETE',
] as const;

/** A stack with a settled state, so its outputs are authoritative. */
export function isAwsEc2StackReady(stack: AwsStack): boolean {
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

export function assertAwsEc2Stack(stack: AwsStack, config: AwsEc2ByocConfiguration) {
  if (stack.status.endsWith('_IN_PROGRESS'))
    throw new ByocAwsProviderError('byoc_aws_stack_unavailable');
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.status))
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  if (
    stack.outputs.Provider !== 'aws-ec2' ||
    stack.outputs.TemplateVersion !== String(AWS_EC2_STACK_VERSION)
  )
    throw new ByocAwsProviderError('byoc_aws_stack_outdated');
  const expected = {
    InstallationId: config.installation,
    ControllerRoleArn: config.roleArn,
    ArtifactBucket: config.bucket,
    PrivateSubnetId: config.subnetId,
    HostSecurityGroupId: config.securityGroupId,
    HostAmiId: config.imageId,
    LaunchTemplateId: config.launchTemplateId,
    LaunchTemplateVersion: String(config.launchTemplateVersion),
  };
  if (
    stack.stackId !== config.stackId ||
    Object.entries(expected).some(([key, value]) => stack.outputs[key] !== value)
  )
    throw new ByocAwsProviderError('byoc_aws_connection_changed');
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
    return (
      error.status === 0 ||
      error.status === 429 ||
      error.status >= 500 ||
      /throttl/i.test(error.code)
    );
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
  validateTemplate(signal: AbortSignal): Promise<void>;
}) {
  const { config } = input;
  if (!isApprovedAwsEc2Image(input.approvedImages, config.imageId))
    throw new ByocAwsProviderError('byoc_aws_not_ready');
  const signal = AbortSignal.timeout(8000);
  try {
    assertAwsEc2Stack(await input.read(signal), config);
    await input.validateTemplate(signal);
  } catch (error) {
    if (!(error instanceof AwsRequestError)) throw error;
    if (error.status === 403) throw new ByocAwsProviderError('byoc_aws_forbidden');
    if (error.status === 422) throw new ByocAwsProviderError('byoc_aws_connection_changed');
    throw new ByocAwsProviderError('byoc_aws_stack_unavailable');
  }
}
