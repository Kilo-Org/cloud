import { z } from 'zod';
import {
  awsRegionSchema,
  awsRoleArnSchema,
  awsStackIdSchema,
  awsTemplateVersionSchema,
} from './aws-byoc';
import { awsSetupBindingSchema, awsSetupOwnerSchema } from './aws-onboarding';
import { awsEc2ByocConfigurationSchema } from './aws-ec2';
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
    .object({ action: z.literal('prepare'), ...binding, accountId: z.string().regex(/^\d{12}$/) })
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
    accountId: z.string().regex(/^\d{12}$/),
    stackName: z.string().regex(/^kilo-[a-f0-9]{32}$/),
    templateVersion: z.number().int().positive(),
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
/** Revalidation reports the current egress IP, so a stack update that swaps the EIP shows up. */
export const awsVerificationSchema = z
  .object({ verified: z.literal(true), egressIp: z.ipv4() })
  .strict();
export const awsPublicConfigurationSchema = z
  .object({
    roleArn: awsRoleArnSchema,
    stackId: awsStackIdSchema,
    region: awsRegionSchema,
    templateVersion: awsTemplateVersionSchema,
    accountId: z.string().regex(/^\d{12}$/),
    egressIp: z.ipv4(),
  })
  .strict();
