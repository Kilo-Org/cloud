import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import {
  assertEncryptedEnvelope,
  decryptKeyedEnvelope,
  decryptWithPrivateKey,
  EncryptionConfigurationError,
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsTransientError,
  type AnyEncryptedEnvelope,
} from '@kilocode/encryption';
import {
  awsEc2ConfigurationEnvelope,
  awsEc2PutSecretAad,
  awsEc2SetupEnvelope,
  awsEc2SetupIntentSchema,
  type AwsEc2SetupIntent,
  type AwsSetupBinding,
  type AwsSetupOwner,
} from '@kilocode/worker-utils/aws-onboarding';
import type { AwsCredentials } from '@kilocode/worker-utils/aws-client';
import {
  awsEc2ByocConfigurationSchema,
  awsEc2EgressAllocationIdSchema,
  awsEc2ImageIdSchema,
  type AwsEc2ByocConfiguration,
} from '@kilocode/worker-utils/aws-ec2';
import { createAwsEc2Client, type AwsEc2Address } from '@kilocode/worker-utils/aws-ec2-client';
import { awsRoleArnAccountId } from '@kilocode/worker-utils/aws-byoc';
import type { AwsStack } from '@kilocode/worker-utils/aws-cloudformation';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { logger } from '../logger.js';
import type {
  AwsProxyStatus,
  AwsSetupValidation,
  AwsUpdateInstructions,
  AwsVerification,
} from '@kilocode/worker-utils/aws-onboarding-api';
import {
  networkSecretInputSchema,
  type AwsNetworkSecretRef,
} from '@kilocode/worker-utils/network-secrets';
import { doCapabilityArgs } from '../do-capability.js';
import type { Env } from '../types.js';
import { generateSandboxCredential } from '../sandbox-control/credential.js';
import {
  AWS_EC2_STACK_OUTPUTS,
  AWS_EC2_STACK_PARAMETERS,
  AWS_EC2_STACK_PARAMETER_METADATA,
  assertAwsEc2Stack,
  awsEc2TierSupport,
  isApprovedAwsEc2Image,
  isAwsEc2StackReady,
  parseAwsEc2StackConfiguration,
  validateAwsEc2Stack,
  type AwsEc2QuickCreateParameter,
  type AwsEc2StackParameter,
  type AwsEc2TierSupport,
} from './aws-ec2-stack.js';
import { AwsSetupDiscardedError, createAwsSetupService } from './aws-setup-service.js';
import { readAwsEc2HostAmiIds, readAwsEc2Release } from './aws-ec2-release-config.js';
import { readAwsBootstrapConfiguration, readAwsKiloRoleArn } from './aws-account-access.js';
import { AwsSetupError, ByocAwsProviderError } from './aws-errors.js';
import { createAwsNetworkSecretWriter } from './aws-network-secret-writer.js';
import { enrolledByocOwner } from './owner.js';
import {
  cloudAgentEnvelopeKeys,
  openByocEnvelope,
  requiresCloudAgentKms,
  type EnvelopeKeys,
} from '../kms-envelope.js';

function requireAwsSetupEnrollment(env: Env, owner: AwsSetupOwner): void {
  if (
    enrolledByocOwner(env.BYOC_AWS_IDS, { userId: owner.userId, orgId: owner.organizationId }) ===
    undefined
  )
    throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
}

/**
 * The approved host image ids gate every stack verification. A missing or invalid list is a
 * Kilo setup outage, never a customer stack or role failure.
 */
export async function awsEc2ApprovedImages(
  env: Env,
  ctx?: SecretsExecutionContext
): Promise<string> {
  const images = await readAwsEc2HostAmiIds(env, ctx).catch(() => {
    throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
  });
  if (images.trim() === '') throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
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
    throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
}

/**
 * Maps a stack check failure to the fixed code the customer sees. `validateAwsEc2Stack` runs after
 * the image gate, so its `byoc_aws_not_ready` means the customer's CloudFormation stack is in a
 * failed state and keeps the stack code; only a changed connection is reported differently.
 */
export function awsEc2StackVerificationFailure(error: unknown): AwsSetupError {
  if (error instanceof AwsSetupError) return error;
  if (error instanceof ByocAwsProviderError) {
    if (error.reason === 'byoc_aws_connection_changed')
      return new AwsSetupError('byoc_aws_stack_mismatch');
    if (error.reason === 'byoc_aws_stack_outdated')
      return new AwsSetupError('byoc_aws_stack_outdated');
  }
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
    await readAwsEc2Release(env, ctx);
    const configuration = await readAwsBootstrapConfiguration(env, ctx);
    return {
      enrolled: true,
      available: Boolean(
        configuration && (requiresCloudAgentKms(env) ? env.KMS_GCP : env.AGENT_ENV_VARS_PRIVATE_KEY)
      ),
    };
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
  const selected = await readAwsEc2Release(env, ctx);
  const roleArn = await readAwsKiloRoleArn(env, ctx);
  return awsEc2SetupIntentSchema.parse({
    format: 1,
    provider: 'aws-ec2',
    accountId,
    stackName: setupStackName(binding),
    externalId: generateSandboxCredential(),
    kiloRoleArn: roleArn,
    installation: binding.generation,
    // The previous Web build requires this field to include the account during rollout.
    release: { ...selected, customerAccounts: [accountId] },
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
    throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
  return origin.origin;
}

function parameters(env: Env, intent: AwsEc2SetupIntent) {
  // Template v2+ bakes per-region AMIs in Mappings so future updates use UsePreviousValue=true.
  const useMappings = intent.release.templateVersion >= 2;
  const values: Record<AwsEc2QuickCreateParameter, string> = {
    [AWS_EC2_STACK_PARAMETERS.KiloRoleArn]: intent.kiloRoleArn,
    [AWS_EC2_STACK_PARAMETERS.ExternalId]: intent.externalId,
    [AWS_EC2_STACK_PARAMETERS.InstallationId]: intent.installation,
    [AWS_EC2_STACK_PARAMETERS.HostAmiId]: useMappings ? '' : intent.release.imageId,
    [AWS_EC2_STACK_PARAMETERS.ProxyAmiId]: '',
    [AWS_EC2_STACK_PARAMETERS.KiloOrigin]: kiloOrigin(env),
    // Empty creates a new Elastic IP. A customer can pass an existing allocation in the console.
    [AWS_EC2_STACK_PARAMETERS.EgressAllocationId]: '',
  };
  return Object.fromEntries(
    Object.entries(values).filter(([name]) => {
      const metadata = AWS_EC2_STACK_PARAMETER_METADATA[name as AwsEc2StackParameter];
      return metadata.quickCreate === 'always' || (metadata.quickCreate === 'v2' && useMappings);
    })
  ) as Record<AwsEc2QuickCreateParameter, string>;
}

/**
 * Builds the AWS CLI Change Set command for a safe in-place update of a Template v2 stack. Every
 * customer-chosen parameter keeps its value: the update changes the template and its AMI mappings.
 */
export function buildAwsEc2ChangeSetCommand(input: {
  region: string;
  stackName: string;
  templateUrl: string;
  preservePermissionsBoundary?: boolean;
}): string {
  const liveParameters = new Set<AwsEc2StackParameter>(
    input.preservePermissionsBoundary ? [AWS_EC2_STACK_PARAMETERS.PermissionsBoundaryArn] : []
  );
  const paramArgs = (Object.keys(AWS_EC2_STACK_PARAMETER_METADATA) as AwsEc2StackParameter[])
    .filter(name => {
      const metadata = AWS_EC2_STACK_PARAMETER_METADATA[name];
      return (
        metadata.preserveOnUpdate === 'always' ||
        (metadata.preserveOnUpdate === 'when-set' && liveParameters.has(name))
      );
    })
    .map(name => `ParameterKey=${name},UsePreviousValue=true`);
  return [
    'aws cloudformation create-change-set',
    `--region ${input.region}`,
    `--stack-name ${input.stackName}`,
    '--change-set-name kilo-update',
    '--change-set-type UPDATE',
    `--template-url '${input.templateUrl}'`,
    '--capabilities CAPABILITY_NAMED_IAM',
    `--parameters ${paramArgs.join(' ')}`,
  ].join(' ');
}

/**
 * An update is available only when the Change Set changes a value when executed. A v2 command
 * keeps every customer parameter, so a stack with an explicit host or proxy AMI override keeps its
 * image: there the template's mapping is the only AMI the update can move. The manifest schema
 * requires `proxyImageId` for a Template v2 release, so a v2 proxy AMI is always compared.
 */
export function awsEc2UpdateAvailable(input: {
  stack: AwsStack;
  current: AwsEc2ByocConfiguration;
  currentProxyAmiId: string | undefined;
  latest: AwsEc2SetupIntent['release'];
  tierSupport: AwsEc2TierSupport;
}): boolean {
  const { stack, current, currentProxyAmiId, latest, tierSupport } = input;
  if (current.templateVersion < latest.templateVersion) return true;
  if (tierSupport === 'update_required') return true;
  if (latest.templateVersion < 2) return current.imageId !== latest.imageId;
  const hostOverride = (stack.parameters[AWS_EC2_STACK_PARAMETERS.HostAmiId] ?? '') !== '';
  if (!hostOverride && current.imageId !== latest.imageId) return true;
  const proxyOverride = (stack.parameters[AWS_EC2_STACK_PARAMETERS.ProxyAmiId] ?? '') !== '';
  return (
    !proxyOverride && currentProxyAmiId !== undefined && currentProxyAmiId !== latest.proxyImageId
  );
}

/** The template names the controller role from the installation, so Kilo knows it before launch. */
export function awsEc2ControllerRoleArn(
  intent: Pick<AwsEc2SetupIntent, 'accountId' | 'installation'>
): string {
  return `arn:aws:iam::${intent.accountId}:role/kilo-controller-${intent.installation}`;
}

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
  if (isAwsEc2StackReady({ status })) return 'complete';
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
  const parsed = parseAwsEc2StackConfiguration({
    stack,
    base: {
      region: 'us-east-1',
      roleArn,
      externalId: intent.externalId,
      stackId: stack.stackId,
      installation: pinned.InstallationId,
    },
    expectedTemplateVersion: intent.release.templateVersion,
    pins: { imageId: intent.release.imageId },
  });
  const hostAmiParameter = stack.parameters[AWS_EC2_STACK_PARAMETERS.HostAmiId];
  const hostAmiParamOk =
    intent.release.templateVersion >= 2
      ? hostAmiParameter === undefined ||
        hostAmiParameter === '' ||
        hostAmiParameter === intent.release.imageId
      : hostAmiParameter === intent.release.imageId;
  const proxyAmiOutput = stack.outputs[AWS_EC2_STACK_OUTPUTS.ProxyAmiId];
  const proxyAmiOk =
    !intent.release.proxyImageId ||
    proxyAmiOutput === undefined ||
    proxyAmiOutput === intent.release.proxyImageId;
  if (
    stack.stackName !== intent.stackName ||
    stack.stackId.split(':')[4] !== intent.accountId ||
    stack.parameters[AWS_EC2_STACK_PARAMETERS.KiloRoleArn] !== pinned.KiloRoleArn ||
    !hostAmiParamOk ||
    !proxyAmiOk ||
    stack.parameters[AWS_EC2_STACK_PARAMETERS.InstallationId] !== pinned.InstallationId ||
    stack.parameters[AWS_EC2_STACK_PARAMETERS.KiloOrigin] !== pinned.KiloOrigin ||
    (!parsed.ok &&
      (parsed.failures.includes('provider_mismatch') ||
        parsed.failures.includes('pinned_output_mismatch')))
  )
    throw new AwsSetupError('byoc_aws_stack_mismatch');
  if (!parsed.ok && parsed.failures.includes('template_version_exact_mismatch'))
    throw new AwsSetupError('byoc_aws_stack_outdated');
  if (!parsed.ok) throw new AwsSetupError('byoc_aws_stack_mismatch');
  return parsed.configuration;
}

/**
 * The draft validation response is a compatibility exchange. The deployed web app parses the
 * configuration with the v1 strict schema and writes the sealed credentials from it, so a v1 stack
 * reports exactly the fields that schema has. The expanded fields ride on v2 stacks, which only
 * the web app that understands them can set up.
 */
export function awsEc2DraftConfiguration(config: AwsEc2ByocConfiguration): AwsEc2ByocConfiguration {
  if (config.templateVersion >= 2) return config;
  const legacy: AwsEc2ByocConfiguration = { ...config };
  delete legacy.egressAllocationId;
  delete legacy.egressIp;
  delete legacy.kmsKeyArn;
  return legacy;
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

/**
 * Opens one `put_secret` value. A KMS value opens under the request's owner and previous
 * parameter, so it cannot move to another owner or secret. Only local readers accept legacy
 * values through the no-AAD RSA path.
 */
export async function openAwsEc2PutSecretValue(input: {
  keys: EnvelopeKeys;
  owner: AwsSetupOwner;
  previous: AwsNetworkSecretRef | undefined;
  sealed: AnyEncryptedEnvelope;
}): Promise<string> {
  return networkSecretInputSchema.shape.value.parse(
    await openByocEnvelope(
      input.sealed,
      input.keys,
      awsEc2PutSecretAad(input.owner, input.previous),
      (sealed, privateKey) => {
        assertEncryptedEnvelope(sealed);
        return decryptWithPrivateKey(sealed, privateKey);
      }
    )
  );
}

function rejectOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export function createAwsEc2SetupService(env: Env, ctx?: SecretsExecutionContext) {
  const transport = createAwsSetupService(env, { ctx });
  const keys = cloudAgentEnvelopeKeys(env, 'byoc-credentials');
  /**
   * A persisted setup or configuration envelope: a KMS envelope opens under the purpose AAD it
   * was written with, a legacy keyed envelope with the RSA key and the same AAD.
   */
  async function read(
    envelope: unknown,
    purpose: ReturnType<typeof awsEc2SetupEnvelope>
  ): Promise<unknown> {
    return JSON.parse(
      await openByocEnvelope(envelope, keys, purpose.aad, (value, privateKeyPem) =>
        decryptKeyedEnvelope(
          JSON.stringify(value),
          purpose.scheme,
          { active: { keyId: purpose.keyId, privateKeyPem } },
          purpose.aad
        )
      )
    );
  }
  async function draft(
    binding: AwsSetupBinding,
    envelope: unknown
  ): Promise<{ intent: AwsEc2SetupIntent; approvedImages: string }> {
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
        return { intent, approvedImages };
    } catch {
      /* Fixed error for invalid or changed draft. */
    }
    throw new AwsSetupError('byoc_aws_setup_changed');
  }
  async function readProxyStatus(installation: string): Promise<AwsProxyStatus> {
    try {
      return await env.AWS_STACK_PROXY.getByName(installation).status(
        ...doCapabilityArgs(env, 'AwsStackProxy', 'status', installation)
      );
    } catch (error) {
      // A failed status read is not evidence that the proxy disconnected.
      logger
        .withTags({ logTag: 'aws_proxy_status_unavailable' })
        .withFields({
          provider: 'aws-ec2',
          errorName: error instanceof Error ? error.name : 'unknown',
        })
        .warn('AWS stack proxy status check failed');
      return { connected: false, unavailable: true };
    }
  }
  /**
   * Authorizes the stack proxy DO from the trusted setup intent before CloudFormation completes.
   * Template v2+ gates ProxyInstance CreationPolicy on the proxy completing its DO handshake, so
   * configuring only after CREATE_COMPLETE deadlocks fresh stacks. A disconnect is final for the
   * installation, so a rejected configuration restarts setup instead of restoring authority.
   */
  async function configureProxy(
    installation: string,
    region: AwsEc2ByocConfiguration['region'],
    accountId: string
  ) {
    const authorized = await env.AWS_STACK_PROXY.getByName(installation).configure(
      { region, accountId },
      ...doCapabilityArgs(env, 'AwsStackProxy', 'configure', installation)
    );
    if (!authorized) throw new AwsSetupError('byoc_aws_setup_changed');
  }
  async function disconnectProxy(installation: string) {
    await env.AWS_STACK_PROXY.getByName(installation).disconnect(
      ...doCapabilityArgs(env, 'AwsStackProxy', 'disconnect', installation)
    );
  }
  async function configureDraftProxy(intent: AwsEc2SetupIntent) {
    await configureProxy(intent.installation, 'us-east-1', intent.accountId);
  }
  /** Resolves the stack, verifies its pinned static egress EIP, and returns the live pins. */
  async function verifyStackAndEgress(input: {
    config: AwsEc2ByocConfiguration;
    stack: AwsStack;
    credentials: AwsCredentials;
    signal: AbortSignal;
    resolve(client: ReturnType<typeof createAwsEc2Client>): Promise<AwsEc2ByocConfiguration>;
  }): Promise<{
    resolved: AwsEc2ByocConfiguration;
    allocationId: string;
    address: AwsEc2Address;
  }> {
    const { config, stack, credentials, signal } = input;
    const client = createAwsEc2Client({ credentials, region: config.region });
    // The stack assertion maps a pinned allocation drift to a generic stack mismatch. Compare the
    // pin first so the customer gets the actionable egress message.
    const liveAllocation = awsEc2EgressAllocationIdSchema.safeParse(
      stack.outputs[AWS_EC2_STACK_OUTPUTS.EgressAllocationId]
    );
    if (
      config.egressAllocationId &&
      liveAllocation.success &&
      config.egressAllocationId !== liveAllocation.data
    )
      throw new AwsSetupError('byoc_aws_egress_changed');
    let resolved: AwsEc2ByocConfiguration;
    if (!liveAllocation.success) {
      try {
        await input.resolve(client);
      } catch (error) {
        throw awsEc2StackVerificationFailure(error);
      }
      throw new AwsSetupError('byoc_aws_stack_mismatch');
    }
    const allocationId = liveAllocation.data;
    const addressController = new AbortController();
    const addressSignal = AbortSignal.any([signal, addressController.signal]);
    // Resolve the stack and verify its launch template while the live address lookup is already
    // in flight. Keep the resolver error as the winning failure when both reject.
    const resolvedPromise = Promise.resolve().then(() => input.resolve(client));
    let addressPromise: Promise<AwsEc2Address | undefined>;
    try {
      addressPromise = Promise.resolve(client.describeAddressDetails(allocationId, addressSignal));
    } catch (error) {
      addressPromise = Promise.reject(error);
    }
    // Attach the rejection handler immediately so an earlier resolver failure cannot leave the
    // speculative address lookup unhandled.
    const addressResult = addressPromise.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    try {
      resolved = await resolvedPromise;
    } catch (error) {
      addressController.abort();
      throw awsEc2StackVerificationFailure(error);
    }
    const liveAddress = await addressResult;
    if (!liveAddress.ok) throw awsEc2StackVerificationFailure(liveAddress.error);
    const address = liveAddress.value;
    if (!address) throw new AwsSetupError('byoc_aws_stack_mismatch');
    if (config.egressIp && address.publicIp !== config.egressIp)
      throw new AwsSetupError('byoc_aws_egress_changed');
    if (
      !address.associationId ||
      (stack.outputs[AWS_EC2_STACK_OUTPUTS.ProxyInstanceId] &&
        address.instanceId !== stack.outputs[AWS_EC2_STACK_OUTPUTS.ProxyInstanceId])
    )
      throw new AwsSetupError('byoc_aws_stack_mismatch');
    return { resolved, allocationId, address };
  }
  /** Checks the stack, pins/verifies its static egress EIP, and authorizes its proxy DO. */
  async function verify(
    config: AwsEc2ByocConfiguration,
    stack: AwsStack,
    credentials: AwsCredentials,
    approvedImages: string,
    proxyConfigured: boolean,
    signal: AbortSignal
  ): Promise<{ configuration: AwsEc2ByocConfiguration; verification: AwsVerification }> {
    // The connection check is a compatibility exchange: the deployed web app parses exactly these
    // two fields. The update panel's live stack status comes from updateInstructions instead.
    const { resolved, allocationId, address } = await verifyStackAndEgress({
      config,
      stack,
      credentials,
      signal,
      resolve: async client =>
        (
          await validateAwsEc2Stack({
            config,
            approvedImages,
            read: async () => stack,
            validateTemplate: (live, validateSignal) =>
              client.validateLaunchTemplate(live, validateSignal),
          })
        ).config,
    });
    if (!proxyConfigured) {
      const accountId = awsRoleArnAccountId(resolved.roleArn);
      if (!accountId) throw new AwsSetupError('byoc_aws_stack_mismatch');
      await configureProxy(resolved.installation, resolved.region, accountId);
    }
    const pinnedConfig = awsEc2ByocConfigurationSchema.parse({
      ...resolved,
      egressAllocationId: allocationId,
      egressIp: address.publicIp,
    });
    return {
      configuration: pinnedConfig,
      verification: { verified: true, egressIp: address.publicIp },
    };
  }
  return {
    async instructions(binding: AwsSetupBinding, envelope: unknown) {
      const { intent } = await draft(binding, envelope);
      const templateUrl = await transport.publishedTemplate(
        intent.release.template,
        AbortSignal.timeout(30_000)
      );
      await configureDraftProxy(intent);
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
      const { intent, approvedImages } = await draft(binding, envelope);
      await configureDraftProxy(intent);
      const roleArn = awsEc2ControllerRoleArn(intent);
      const signal = AbortSignal.timeout(45_000);
      try {
        return await awsEc2SetupValidation({
          assume: () => transport.customer(roleArn, intent.externalId, signal),
          read: credentials => transport.stack(credentials, intent.stackName, signal),
          complete: async (stack, credentials) => {
            const initial = awsEc2ResourcesFromSetupStack(env, intent, roleArn, stack);
            const { configuration, verification } = await verify(
              initial,
              stack,
              credentials,
              approvedImages,
              true,
              signal
            );
            return {
              configuration: awsEc2DraftConfiguration(configuration),
              egressIp: verification.egressIp,
            };
          },
        });
      } catch (error) {
        if (error instanceof AwsSetupError && error.code === 'byoc_aws_stack_failed') {
          try {
            await disconnectProxy(intent.installation);
          } catch (cleanupError) {
            // The stack failure stays the user-visible outcome, but its cleanup must be visible.
            logger
              .withTags({ logTag: 'aws_stack_proxy_rollback_cleanup_failed' })
              .withFields({
                provider: 'aws-ec2',
                errorName: cleanupError instanceof Error ? cleanupError.name : 'unknown',
              })
              .warn('AWS setup rollback cleanup failed');
          }
        }
        throw error;
      }
    },
    async revalidate(
      binding: AwsSetupBinding,
      envelope: unknown,
      roleArn: string
    ): Promise<AwsVerification> {
      const signal = AbortSignal.timeout(45_000);
      const { config, credentials } = await controller(binding, envelope, roleArn, signal);
      const stack = await transport.stack(credentials, config.stackId, signal);
      const approvedImages = await awsEc2ApprovedImages(env, ctx);
      const { verification } = await verify(
        config,
        stack,
        credentials,
        approvedImages,
        false,
        signal
      );
      return verification;
    },
    async updateInstructions(
      binding: AwsSetupBinding,
      envelope: unknown,
      roleArn: string
    ): Promise<AwsUpdateInstructions> {
      const signal = AbortSignal.timeout(45_000);
      const [{ config, credentials }, latest] = await Promise.all([
        controller(binding, envelope, roleArn, signal),
        readAwsEc2Release(env, ctx),
      ]);
      const stackPromise = transport.stack(credentials, config.stackId, signal);
      const verification = stackPromise
        .then(stack =>
          verifyStackAndEgress({
            config,
            stack,
            credentials,
            signal,
            resolve: async () => assertAwsEc2Stack(stack, config),
          })
        )
        .then(
          value => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error })
        );
      const [stack, templateUrl, proxy] = await Promise.all([
        stackPromise,
        transport.publishedTemplate(latest.template, signal),
        readProxyStatus(config.installation),
      ]);
      const verified = await verification;
      if (!verified.ok) throw verified.error;
      const { resolved, allocationId: liveAllocationId, address } = verified.value;
      const tierSupport = awsEc2TierSupport(stack);
      const currentProxyAmiId = awsEc2ImageIdSchema.safeParse(
        stack.outputs[AWS_EC2_STACK_OUTPUTS.ProxyAmiId]
      ).data;
      const updateAvailable = awsEc2UpdateAvailable({
        stack,
        current: resolved,
        currentProxyAmiId,
        latest,
        tierSupport,
      });
      // Only a v2 stack can be updated in place. In v1, ProxyInterface owns 10.84.0.10 as its
      // primary private IP at device 0, so a Change Set would replace the proxy without moving the
      // address. Every v1 live stack stays untouched, whatever the target template version is.
      const offersChangeSet = resolved.templateVersion >= 2 && latest.templateVersion >= 2;
      // A v1 -> v2 single step cannot claim the address: EC2 AssignPrivateIpAddresses only
      // reassigns secondary IPs, while CloudFormation create-before-delete waits for the
      // replacement v2 ProxyInstance to signal before deleting the old instance and ENI. Gate it
      // on a staged migration that releases the old primary ENI while keeping the retained EIP.
      const requiresStagedMigration = resolved.templateVersion < 2 && latest.templateVersion >= 2;
      const accountId = awsRoleArnAccountId(resolved.roleArn);
      if (!accountId) throw new AwsSetupError('byoc_aws_stack_mismatch');
      return {
        stackName: stack.stackName,
        stackId: stack.stackId,
        region: resolved.region,
        accountId,
        stackStatus: stack.status,
        ...(stack.lastUpdatedTime ? { lastUpdatedTime: stack.lastUpdatedTime } : {}),
        rolledBack: stack.status === 'UPDATE_ROLLBACK_COMPLETE',
        updateAvailable,
        requiresStagedMigration,
        currentTemplateVersion: resolved.templateVersion,
        latestTemplateVersion: latest.templateVersion,
        currentHostAmiId: resolved.imageId,
        latestHostAmiId: latest.imageId,
        ...(currentProxyAmiId ? { currentProxyAmiId } : {}),
        ...(latest.proxyImageId ? { latestProxyAmiId: latest.proxyImageId } : {}),
        tierSupport,
        egressAllocationId: liveAllocationId,
        egressIp: address.publicIp,
        proxy,
        templateUrl,
        ...(offersChangeSet && updateAvailable
          ? {
              changeSetCommand: buildAwsEc2ChangeSetCommand({
                region: resolved.region,
                stackName: stack.stackName,
                templateUrl,
                preservePermissionsBoundary: Boolean(
                  stack.parameters[AWS_EC2_STACK_PARAMETERS.PermissionsBoundaryArn]
                ),
              }),
            }
          : {}),
        consoleUrl: `https://${resolved.region}.console.aws.amazon.com/cloudformation/home?region=${resolved.region}#/stacks/changesets?stackId=${encodeURIComponent(stack.stackId)}`,
      };
    },
    async disconnect(binding: AwsSetupBinding, envelope: unknown, roleArn: string) {
      const config = await readConfig(binding, envelope, roleArn);
      await disconnectProxy(config.installation);
      return { disconnected: true as const };
    },
    async putSecret(
      binding: AwsSetupBinding,
      envelope: unknown,
      roleArn: string,
      previous: AwsNetworkSecretRef | undefined,
      sealed: AnyEncryptedEnvelope
    ): Promise<AwsNetworkSecretRef> {
      // Decrypting the value and preparing the writer are independent. Prepare the writer while
      // decrypting, but preserve the value-decryption error when both fail.
      const prepController = new AbortController();
      const prepared = secretWriter(binding, envelope, roleArn, prepController.signal).then(
        writer => ({ ok: true as const, writer }),
        (error: unknown) => ({ ok: false as const, error })
      );
      let value: string;
      try {
        value = await openAwsEc2PutSecretValue({
          keys,
          owner: binding.owner,
          previous,
          sealed,
        });
      } catch (error) {
        prepController.abort(new AwsSetupDiscardedError());
        if (error instanceof AwsSetupError) throw error;
        // Cloud KMS outages, auth refusals, and missing bindings are ours, not the customer's AWS stack.
        if (
          error instanceof GcpKmsTransientError ||
          error instanceof GcpKmsConfigurationError ||
          error instanceof EncryptionConfigurationError ||
          error instanceof GcpKmsAuthError
        ) {
          throw new AwsSetupError(AWS_SETUP_UNAVAILABLE_CODE);
        }
        throw new AwsSetupError('byoc_aws_secret_unavailable');
      }
      // Keep the writer's 30-second budget measured from when the value finished decrypting.
      const signal = AbortSignal.timeout(30_000);
      const abortPrep = () => prepController.abort(signal.reason);
      if (signal.aborted) abortPrep();
      else signal.addEventListener('abort', abortPrep, { once: true });
      try {
        const writer = await prepared;
        if (!writer.ok) throw writer.error;
        try {
          return await writer.writer.put(value, previous, signal);
        } catch {
          throw new AwsSetupError('byoc_aws_secret_unavailable');
        }
      } finally {
        signal.removeEventListener('abort', abortPrep);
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
  async function readConfig(
    binding: AwsSetupBinding,
    envelope: unknown,
    roleArn: string,
    signal?: AbortSignal
  ) {
    signal?.throwIfAborted();
    requireAwsSetupEnrollment(env, binding.owner);
    const decrypted = read(
      envelope,
      awsEc2ConfigurationEnvelope(binding.owner, binding.credentialId)
    );
    const config = awsEc2ByocConfigurationSchema.parse(
      await (signal ? rejectOnAbort(decrypted, signal) : decrypted)
    );
    signal?.throwIfAborted();
    if (roleArn !== config.roleArn) throw new AwsSetupError('byoc_aws_stack_mismatch');
    return config;
  }
  /** A ready connection's own configuration and controller credentials. */
  async function controller(
    binding: AwsSetupBinding,
    envelope: unknown,
    roleArn: string,
    signal: AbortSignal
  ) {
    const config = await readConfig(binding, envelope, roleArn, signal);
    signal.throwIfAborted();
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
