import { z } from 'zod';
import {
  awsRegionSchema,
  awsRoleArnSchema,
  awsStackIdSchema,
  awsTemplateVersionSchema,
} from './aws-byoc';
import { awsSetupBindingSchema, awsSetupOwnerSchema } from './aws-onboarding';
import { awsEc2ByocConfigurationSchema } from './aws-ec2';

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
]);
export type AwsSetupRequest = z.input<typeof awsSetupRequestSchema>;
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
    .object({ state: z.literal('connected'), configuration: awsEc2ByocConfigurationSchema })
    .strict(),
]);
export type AwsSetupValidation = z.infer<typeof awsSetupValidationSchema>;
export const awsVerificationSchema = z.object({ verified: z.literal(true) }).strict();
export const awsPublicConfigurationSchema = z
  .object({
    roleArn: awsRoleArnSchema,
    stackId: awsStackIdSchema,
    region: awsRegionSchema,
    templateVersion: awsTemplateVersionSchema,
    accountId: z.string().regex(/^\d{12}$/),
  })
  .strict();
