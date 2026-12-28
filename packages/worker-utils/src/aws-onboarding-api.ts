import { z } from 'zod';
import { awsRegionSchema, awsRoleArnSchema, awsStackIdSchema } from './aws-byoc';
import {
  awsSetupAccountIdSchema,
  awsSetupBindingSchema,
  awsSetupOwnerSchema,
  awsSetupStackNameSchema,
  awsSetupTemplateVersionSchema,
} from './aws-onboarding';
import {
  awsEc2ByocConfigurationSchema,
  awsEc2EgressAllocationIdSchema,
  awsEc2ImageIdSchema,
  awsEc2InstanceIdSchema,
} from './aws-ec2';
import { awsStackProxyVersionSchema } from './aws-stack-proxy';
import {
  awsNetworkSecretParameterSchema,
  awsNetworkSecretRefSchema,
  NETWORK_SECRET_LIMITS,
  networkSecretEnvelopeSchema,
} from './network-secrets';

const provider = { provider: z.literal('aws-ec2') };
const binding = { ...awsSetupBindingSchema.shape, ...provider };
const stored = { ...binding, envelope: z.unknown() };
export const awsSetupRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('enrollment'), ...provider, owner: awsSetupOwnerSchema }).strict(),
  z
    .object({ action: z.literal('prepare'), ...binding, accountId: awsSetupAccountIdSchema })
    .strict(),
  z.object({ action: z.literal('instructions'), ...stored }).strict(),
  z.object({ action: z.literal('validate'), ...stored }).strict(),
  z
    .object({
      action: z.literal('revalidate'),
      ...stored,
      roleArn: awsRoleArnSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('update_instructions'),
      ...stored,
      roleArn: awsRoleArnSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('disconnect'),
      ...stored,
      roleArn: awsRoleArnSchema,
    })
    .strict(),
  /**
   * Writes one network secret to the stack's SSM. The value is sealed to the Worker's key. A
   * previous ref keeps the secret's parameter name, so sessions pinned to older versions still work.
   */
  z
    .object({
      action: z.literal('put_secret'),
      ...stored,
      roleArn: awsRoleArnSchema,
      previous: awsNetworkSecretRefSchema.optional(),
      value: networkSecretEnvelopeSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal('delete_secrets'),
      ...stored,
      roleArn: awsRoleArnSchema,
      parameters: z
        .array(awsNetworkSecretParameterSchema)
        .min(1)
        .max(NETWORK_SECRET_LIMITS.MAX_SECRETS * 2),
    })
    .strict(),
]);
export type AwsSetupRequest = z.input<typeof awsSetupRequestSchema>;
export const awsNetworkSecretPutSchema = awsNetworkSecretRefSchema;
export const awsNetworkSecretDeleteSchema = z.object({ deleted: z.literal(true) }).strict();
export const awsEnrollmentSchema = z
  .object({ enrolled: z.boolean(), available: z.boolean() })
  .strict();
export const awsInstructionsSchema = z
  .object({
    launchUrl: z.url(),
    accountId: awsSetupAccountIdSchema,
    stackName: awsSetupStackNameSchema,
    templateVersion: awsSetupTemplateVersionSchema,
  })
  .strict();
/**
 * A draft validation. Kilo derives the controller role from the setup, so the stack can be
 * polled from launch. `waiting` means the stack is still being created; failures are errors.
 */
export const awsSetupValidationSchema = z.discriminatedUnion('state', [
  z
    .object({ state: z.literal('waiting'), reason: z.enum(['stack_missing', 'stack_in_progress']) })
    .strict(),
  z
    .object({
      state: z.literal('connected'),
      configuration: awsEc2ByocConfigurationSchema,
      /** The stack proxy's static public address. Customers allowlist it. */
      egressIp: z.ipv4(),
    })
    .strict(),
]);
export type AwsSetupValidation = z.infer<typeof awsSetupValidationSchema>;
export const awsProxyStatusSchema = z
  .object({
    connected: z.boolean(),
    /** True when the status read failed; `connected: false` alone means a confirmed disconnect. */
    unavailable: z.boolean().optional(),
    instanceId: awsEc2InstanceIdSchema.optional(),
    proxyVersion: awsStackProxyVersionSchema.optional(),
    protocolVersion: z.number().int().positive().optional(),
    connectedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AwsProxyStatus = z.infer<typeof awsProxyStatusSchema>;

export const awsTierSupportSchema = z.enum(['supported', 'update_required', 'unavailable']);
export type AwsTierSupportStatus = z.infer<typeof awsTierSupportSchema>;

/**
 * The connection check is a compatibility exchange with the independently deployed web app. It
 * reports only the two fields that app already parses; live stack status has its own action.
 */
export const awsVerificationSchema = z
  .object({ verified: z.literal(true), egressIp: z.ipv4() })
  .strict();
export type AwsVerification = z.infer<typeof awsVerificationSchema>;

export const awsUpdateInstructionsSchema = z
  .object({
    stackName: awsSetupStackNameSchema,
    stackId: awsStackIdSchema,
    region: awsRegionSchema,
    accountId: awsSetupAccountIdSchema,
    stackStatus: z.string().min(1).max(64),
    lastUpdatedTime: z.string().optional(),
    rolledBack: z.boolean(),
    updateAvailable: z.boolean(),
    requiresStagedMigration: z.boolean(),
    currentTemplateVersion: awsSetupTemplateVersionSchema,
    latestTemplateVersion: awsSetupTemplateVersionSchema,
    currentHostAmiId: awsEc2ImageIdSchema,
    latestHostAmiId: awsEc2ImageIdSchema,
    currentProxyAmiId: awsEc2ImageIdSchema.optional(),
    latestProxyAmiId: awsEc2ImageIdSchema.optional(),
    tierSupport: awsTierSupportSchema,
    egressAllocationId: awsEc2EgressAllocationIdSchema,
    egressIp: z.ipv4(),
    proxy: awsProxyStatusSchema,
    templateUrl: z.url(),
    changeSetCommand: z.string().min(1).optional(),
    consoleUrl: z.url(),
  })
  .strict()
  .refine(
    value =>
      value.updateAvailable && value.currentTemplateVersion >= 2 && value.latestTemplateVersion >= 2
        ? value.changeSetCommand !== undefined
        : value.changeSetCommand === undefined,
    {
      message:
        'A Change Set command is emitted only for an available update that keeps both stacks on Template v2',
    }
  );
export type AwsUpdateInstructions = z.infer<typeof awsUpdateInstructionsSchema>;

export const awsDisconnectSchema = z.object({ disconnected: z.literal(true) }).strict();

/**
 * The stored ready connection. The deployed web app parses this object strictly, so it keeps the
 * legacy fields only; live stack status is loaded on demand from the Worker.
 */
export const awsPublicConfigurationSchema = z
  .object({
    roleArn: awsRoleArnSchema,
    stackId: awsStackIdSchema,
    region: awsRegionSchema,
    templateVersion: awsSetupTemplateVersionSchema,
    accountId: awsSetupAccountIdSchema,
    egressIp: z.ipv4(),
  })
  .strict();
