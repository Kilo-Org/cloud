import { decryptKeyedEnvelope, decryptWithPrivateKey } from '@kilocode/encryption';
import {
  awsEc2ByocReleaseSchema,
  awsEc2ConfigurationEnvelope,
  awsEc2SetupEnvelope,
  awsEc2SetupIntentSchema,
  type AwsEc2SetupIntent,
  type AwsSetupBinding,
  type AwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';
import {
  awsEc2ByocConfigurationSchema,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import { createAwsEc2Client } from '@kilocode/worker-utils/aws-ec2-client';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { AwsSetupValidation } from '@kilocode/worker-utils/aws-onboarding-api';
import {
  networkSecretInputSchema,
  type AwsNetworkSecretRef,
} from '@kilocode/worker-utils/network-secrets';
import type { Env } from '../types.js';
import { generateSandboxCredential } from '../sandbox-control/credential.js';
import { isApprovedAwsEc2Image, validateAwsEc2Stack } from './aws-ec2-stack.js';
import { enrolledByocOwner } from './owner.js';
import { createAwsSetupService } from './aws-setup-service.js';
import { readAwsBootstrapConfiguration, readAwsKiloRoleArn } from './aws-account-access.js';
import { AwsSetupError, ByocAwsProviderError } from './aws-errors.js';
import { createAwsNetworkSecretWriter } from './aws-network-secret-writer.js';

function requireAwsSetupEnrollment(env: Env, owner: AwsSetupOwner): void {
  if (
    enrolledByocOwner(env.BYOC_AWS_IDS, { userId: owner.userId, orgId: owner.organizationId }) ===
    undefined
  )
    throw new AwsSetupError('byoc_aws_setup_unavailable');
}

async function release(env: Env, ctx?: SecretsExecutionContext) {
  const [manifest, approvedImages] = await Promise.all([
    readCloudAgentNextSecret(env, 'AWS_EC2_BYOC_RELEASE', ctx),
    readCloudAgentNextSecret(env, 'AWS_EC2_HOST_AMI_IDS', ctx),
  ]);
  const selected = awsEc2ByocReleaseSchema.parse(JSON.parse(manifest));
  if (!isApprovedAwsEc2Image(approvedImages, selected.imageId))
    throw new AwsSetupError('byoc_aws_setup_unavailable');
  return selected;
}

/**
 * The approved host image ids gate every stack verification. A bundle that cannot hand the value
 * over (missing, not granted, expired or a broker outage) is a Kilo setup outage, never a
 * customer stack or role failure.
 */
export async function awsEc2ApprovedImages(
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const images = await readCloudAgentNextSecret(env, 'AWS_EC2_HOST_AMI_IDS', ctx).catch(() => {
    throw new AwsSetupError('byoc_aws_setup_unavailable');
  });
  if (images.trim() === '') throw new AwsSetupError('byoc_aws_setup_unavailable');
  return images;
}

/**
 * Rejects an image the allowlist does not name before the stack is read. The allowlist is ours:
 * a rejected image is a setup outage, never the customer's stack or role.
 */
export function assertAwsEc2ApprovedImage(
  config: Pick<AwsEc2ByocConfiguration, 'imageId'>,
  approvedImages: string
): void {
  if (!isApprovedAwsEc2Image(approvedImages, config.imageId))
    throw new AwsSetupError('byoc_aws_setup_unavailable');
}

/**
 * Maps a stack check failure to the fixed code the customer sees. `validateAwsEc2Stack` runs after
 * the image gate, so its `byoc_aws_not_ready` means the customer's CloudFormation stack is in a
 * failed state and keeps the stack code; only a changed connection is reported differently.
 */
export function awsEc2StackVerificationFailure(error: unknown): AwsSetupError {
  if (error instanceof AwsSetupError) return error;
  if (error instanceof ByocAwsProviderError && error.reason === 'byoc_aws_connection_changed')
    return new AwsSetupError('byoc_aws_stack_mismatch');
  return new AwsSetupError('byoc_aws_stack_unavailable');
}

export async function awsEc2SetupEnrollment(
  env: Env,
  owner: AwsSetupOwner,
  ctx?: SecretsExecutionContext
) {
  try {
    requireAwsSetupEnrollment(env, owner);
  } catch {
    return { enrolled: false, available: false };
  }
  try {
    await release(env, ctx);
    const [configuration, privateKey] = await Promise.all([
      readAwsBootstrapConfiguration(env, ctx).catch(() => undefined),
      readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx),
    ]);
    return { enrolled: true, available: Boolean(configuration && privateKey) };
  } catch {
    return { enrolled: true, available: false };
  }
}

function setupStackName(binding: AwsSetupBinding): string {
  return `kilo-${binding.credentialId.replaceAll('-', '').toLowerCase()}`;
}

export async function createAwsEc2SetupIntent(
  env: Env,
  binding: AwsSetupBinding,
  accountId: string,
  ctx?: SecretsExecutionContext
) {
  requireAwsSetupEnrollment(env, binding.owner);
  const selected = await release(env, ctx);
  if (!selected.customerAccounts.includes(accountId))
    throw new AwsSetupError('byoc_aws_account_not_enabled');
  const roleArn = await readAwsKiloRoleArn(env, ctx);
  return awsEc2SetupIntentSchema.parse({
    format: 1,
    provider: 'aws-ec2',
    accountId,
    stackName: setupStackName(binding),
    externalId: generateSandboxCredential(),
    kiloRoleArn: roleArn,
    installation: binding.generation,
    release: selected,
  });
}

/** The stack proxy links to this origin. It is fixed at stack creation. */
function kiloOrigin(env: Env): string {
  const origin = env.WORKER_URL ? new URL(env.WORKER_URL) : undefined;
  if (
    !origin ||
    origin.protocol !== 'https:' ||
    origin.port ||
    origin.username ||
    origin.password ||
    origin.pathname !== '/'
  )
    throw new AwsSetupError('byoc_aws_setup_unavailable');
  return origin.origin;
}

function parameters(env: Env, intent: AwsEc2SetupIntent) {
  return {
    KiloRoleArn: intent.kiloRoleArn,
    ExternalId: intent.externalId,
    InstallationId: intent.installation,
    HostAmiId: intent.release.imageId,
    KiloOrigin: kiloOrigin(env),
    // Empty creates a new Elastic IP. A customer can pass an existing allocation in the console.
    EgressAllocationId: '',
  };
}

/** The template names the controller role from the installation, so Kilo knows it before launch. */
export function awsEc2ControllerRoleArn(
  intent: Pick<AwsEc2SetupIntent, 'accountId' | 'installation'>
): string {
  return `arn:aws:iam::${intent.accountId}:role/kilo-controller-${intent.installation}`;
}

const COMPLETE_STACK_STATUSES = ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'];
/** Statuses that still end in a complete status. Every other status needs the user to act. */
const ACTIVE_STACK_STATUSES = [
  'REVIEW_IN_PROGRESS',
  'CREATE_IN_PROGRESS',
  'UPDATE_IN_PROGRESS',
  'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
  'UPDATE_ROLLBACK_IN_PROGRESS',
  'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS',
];
export function awsSetupStackProgress(status: string): 'complete' | 'in_progress' | 'failed' {
  if (COMPLETE_STACK_STATUSES.includes(status)) return 'complete';
  return ACTIVE_STACK_STATUSES.includes(status) ? 'in_progress' : 'failed';
}

export function awsEc2ResourcesFromSetupStack(
  env: Env,
  intent: AwsEc2SetupIntent,
  roleArn: string,
  stack: AwsStack
) {
  const progress = awsSetupStackProgress(stack.status);
  if (progress === 'failed') throw new AwsSetupError('byoc_aws_stack_failed');
  if (progress === 'in_progress') throw new AwsSetupError('byoc_aws_stack_not_ready');
  const pinned = parameters(env, intent);
  if (
    stack.stackName !== intent.stackName ||
    stack.stackId.split(':')[4] !== intent.accountId ||
    stack.parameters.KiloRoleArn !== pinned.KiloRoleArn ||
    stack.parameters.HostAmiId !== pinned.HostAmiId ||
    stack.parameters.InstallationId !== pinned.InstallationId ||
    stack.parameters.KiloOrigin !== pinned.KiloOrigin ||
    stack.outputs.Provider !== 'aws-ec2' ||
    stack.outputs.ControllerRoleArn !== roleArn ||
    stack.outputs.InstallationId !== pinned.InstallationId ||
    stack.outputs.HostAmiId !== pinned.HostAmiId
  )
    throw new AwsSetupError('byoc_aws_stack_mismatch');
  if (stack.outputs.TemplateVersion !== String(intent.release.templateVersion))
    throw new AwsSetupError('byoc_aws_stack_outdated');
  const result = awsEc2ByocConfigurationSchema.safeParse({
    region: 'us-east-1',
    roleArn,
    externalId: intent.externalId,
    stackId: stack.stackId,
    bucket: stack.outputs.ArtifactBucket,
    templateVersion: intent.release.templateVersion,
    subnetId: stack.outputs.PrivateSubnetId,
    securityGroupId: stack.outputs.HostSecurityGroupId,
    imageId: pinned.HostAmiId,
    launchTemplateId: stack.outputs.LaunchTemplateId,
    launchTemplateVersion: Number(stack.outputs.LaunchTemplateVersion),
    installation: pinned.InstallationId,
  });
  if (!result.success) throw new AwsSetupError('byoc_aws_stack_mismatch');
  return result.data;
}

/**
 * One poll of a launched setup stack. Until the stack creates the controller role and its
 * permissions, Kilo cannot assume the role or read the stack, so both mean "still creating".
 * A failed or rolled-back stack is final: its role is deleted next, so report it now.
 */
export async function awsEc2SetupValidation<Credentials>(steps: {
  assume: () => Promise<Credentials>;
  read: (credentials: Credentials) => Promise<AwsStack>;
  complete: (
    stack: AwsStack,
    credentials: Credentials
  ) => Promise<{ configuration: AwsEc2ByocConfiguration; egressIp: string }>;
}): Promise<AwsSetupValidation> {
  const waiting = (code: AwsSetupError['code']) =>
    code === 'byoc_aws_role_unavailable' || code === 'byoc_aws_stack_unavailable';
  let credentials: Credentials;
  try {
    credentials = await steps.assume();
  } catch (error) {
    if (error instanceof AwsSetupError && waiting(error.code))
      return { state: 'waiting', reason: 'stack_missing' };
    throw error;
  }
  let stack: AwsStack;
  try {
    stack = await steps.read(credentials);
  } catch (error) {
    if (error instanceof AwsSetupError && waiting(error.code))
      return { state: 'waiting', reason: 'stack_in_progress' };
    throw error;
  }
  const progress = awsSetupStackProgress(stack.status);
  if (progress === 'in_progress') return { state: 'waiting', reason: 'stack_in_progress' };
  if (progress === 'failed') throw new AwsSetupError('byoc_aws_stack_failed');
  return { state: 'connected', ...(await steps.complete(stack, credentials)) };
}

export function createAwsEc2SetupService(env: Env, ctx?: SecretsExecutionContext) {
  const transport = createAwsSetupService(env, { ctx });
  async function read(
    envelope: unknown,
    purpose: ReturnType<typeof awsEc2SetupEnvelope>
  ): Promise<unknown> {
    const key = await readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx).catch(
      () => undefined
    );
    if (!key) throw new AwsSetupError('byoc_aws_setup_unavailable');
    return JSON.parse(
      decryptKeyedEnvelope(
        JSON.stringify(envelope),
        purpose.scheme,
        {
          active: { keyId: purpose.keyId, privateKeyPem: key },
        },
        purpose.aad
      )
    );
  }
  async function draft(binding: AwsSetupBinding, envelope: unknown): Promise<AwsEc2SetupIntent> {
    requireAwsSetupEnrollment(env, binding.owner);
    const [kiloRoleArn, approvedImages] = await Promise.all([
      readAwsKiloRoleArn(env, ctx).catch(() => undefined),
      awsEc2ApprovedImages(env, ctx),
    ]);
    try {
      const intent = awsEc2SetupIntentSchema.parse(
        await read(envelope, awsEc2SetupEnvelope(binding))
      );
      if (
        intent.stackName === setupStackName(binding) &&
        intent.installation === binding.generation &&
        intent.kiloRoleArn === kiloRoleArn &&
        isApprovedAwsEc2Image(approvedImages, intent.release.imageId)
      )
        return intent;
    } catch {
      /* Fixed error for invalid or changed draft. */
    }
    throw new AwsSetupError('byoc_aws_setup_changed');
  }
  /** Checks the stack, then lets its proxy link in. Returns the stack's static egress address. */
  async function verify(
    config: AwsEc2ByocConfiguration,
    stack: AwsStack,
    credentials: Awaited<ReturnType<typeof transport.customer>>
  ) {
    const client = createAwsEc2Client({ credentials, region: config.region });
    const approvedImages = await awsEc2ApprovedImages(env, ctx);
    assertAwsEc2ApprovedImage(config, approvedImages);
    let egressIp: string | undefined;
    try {
      await validateAwsEc2Stack({
        config,
        approvedImages,
        read: async () => stack,
        validateTemplate: signal => client.validateLaunchTemplate(config, signal),
      });
      const allocationId = stack.outputs.EgressAllocationId;
      egressIp = allocationId ? await client.describeAddress(allocationId) : undefined;
    } catch (error) {
      throw awsEc2StackVerificationFailure(error);
    }
    if (!egressIp) throw new AwsSetupError('byoc_aws_stack_mismatch');
    await env.AWS_STACK_PROXY.getByName(config.installation).configure({
      region: config.region,
      accountId: config.roleArn.split(':')[4],
    });
    return egressIp;
  }
  return {
    async instructions(binding: AwsSetupBinding, envelope: unknown) {
      const intent = await draft(binding, envelope);
      const templateUrl = await transport.publishedTemplate(
        intent.release.template,
        AbortSignal.timeout(30_000)
      );
      const query = new URLSearchParams({ templateURL: templateUrl, stackName: intent.stackName });
      for (const [name, value] of Object.entries(parameters(env, intent)))
        query.set(`param_${name}`, value);
      return {
        launchUrl: `https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?${query.toString()}`,
        accountId: intent.accountId,
        stackName: intent.stackName,
        templateVersion: intent.release.templateVersion,
      };
    },
    async validate(binding: AwsSetupBinding, envelope: unknown): Promise<AwsSetupValidation> {
      const intent = await draft(binding, envelope);
      const roleArn = awsEc2ControllerRoleArn(intent);
      const signal = AbortSignal.timeout(45_000);
      return awsEc2SetupValidation({
        assume: () => transport.customer(roleArn, intent.externalId, signal),
        read: credentials => transport.stack(credentials, intent.stackName, signal),
        complete: async (stack, credentials) => {
          const configuration = awsEc2ResourcesFromSetupStack(env, intent, roleArn, stack);
          return { configuration, egressIp: await verify(configuration, stack, credentials) };
        },
      });
    },
    async revalidate(binding: AwsSetupBinding, envelope: unknown, roleArn: string) {
      const signal = AbortSignal.timeout(45_000);
      const { config, credentials } = await controller(binding, envelope, roleArn, signal);
      const stack = await transport.stack(credentials, config.stackId, signal);
      return verify(config, stack, credentials);
    },
    async putSecret(
      binding: AwsSetupBinding,
      envelope: unknown,
      roleArn: string,
      previous: AwsNetworkSecretRef | undefined,
      sealed: Parameters<typeof decryptWithPrivateKey>[0]
    ): Promise<AwsNetworkSecretRef> {
      const key = await readCloudAgentNextSecret(env, 'AGENT_ENV_VARS_PRIVATE_KEY', ctx).catch(
        () => undefined
      );
      if (!key) throw new AwsSetupError('byoc_aws_setup_unavailable');
      let value: string;
      try {
        value = networkSecretInputSchema.shape.value.parse(decryptWithPrivateKey(sealed, key));
      } catch {
        throw new AwsSetupError('byoc_aws_secret_unavailable');
      }
      const signal = AbortSignal.timeout(30_000);
      const writer = await secretWriter(binding, envelope, roleArn, signal);
      try {
        return await writer.put(value, previous, signal);
      } catch {
        throw new AwsSetupError('byoc_aws_secret_unavailable');
      }
    },
    async deleteSecrets(
      binding: AwsSetupBinding,
      envelope: unknown,
      roleArn: string,
      parameters: readonly string[]
    ) {
      const signal = AbortSignal.timeout(30_000);
      const writer = await secretWriter(binding, envelope, roleArn, signal);
      try {
        await writer.delete(parameters, signal);
      } catch {
        throw new AwsSetupError('byoc_aws_secret_unavailable');
      }
    },
  };
  /** A ready connection's own configuration and controller credentials. */
  async function controller(
    binding: AwsSetupBinding,
    envelope: unknown,
    roleArn: string,
    signal: AbortSignal
  ) {
    requireAwsSetupEnrollment(env, binding.owner);
    const config = awsEc2ByocConfigurationSchema.parse(
      await read(envelope, awsEc2ConfigurationEnvelope(binding.owner, binding.credentialId))
    );
    if (roleArn !== config.roleArn) throw new AwsSetupError('byoc_aws_stack_mismatch');
    const credentials = await transport.customer(roleArn, config.externalId, signal);
    return { config, credentials };
  }
  async function secretWriter(
    binding: AwsSetupBinding,
    envelope: unknown,
    roleArn: string,
    signal: AbortSignal
  ) {
    const { config, credentials } = await controller(binding, envelope, roleArn, signal);
    return createAwsNetworkSecretWriter({
      credentials,
      region: config.region,
      installation: config.installation,
    });
  }
}
