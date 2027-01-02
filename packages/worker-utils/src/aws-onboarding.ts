import { z } from 'zod';
import { buildAwsEc2PutSecretAad } from '@kilocode/encryption/gcp-kms';
import { AWS_SETUP_UNAVAILABLE_CODE } from '@kilocode/app-shared/cloud-agent-error';
import { ByocSetupStatusSchema } from '@kilocode/db/schema-types';
import {
  AWS_BYOC_ENVELOPE_KEY_ID,
  awsBucketSchema,
  awsExternalIdSchema,
  awsRoleArnSchema,
  awsTemplateVersionSchema,
} from './aws-byoc';
import {
  AWS_EC2_BYOC_ENVELOPE_SCHEME,
  awsEc2ImageIdSchema,
  awsEc2TemplateVersionSchema,
} from './aws-ec2';

export const awsSetupAccountIdSchema = z.string().regex(/^\d{12}$/);
export const awsSetupStackNameSchema = z.string().regex(/^kilo-[a-f0-9]{32}$/);
export const awsSetupTemplateVersionSchema = awsTemplateVersionSchema;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const key = z
  .string()
  .min(1)
  .max(1024)
  .refine(value =>
    value.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..')
  );
const template = z
  .object({ bucket: awsBucketSchema, key, sha256: digest })
  .strict()
  .refine(value => value.key.includes(value.sha256) && value.key.endsWith('.json'));
const awsSetupOwnerVariants = {
  organization: { organizationId: z.uuid().toLowerCase(), userId: z.never().optional() },
  user: { organizationId: z.never().optional(), userId: z.string().min(1) },
};
export const awsSetupOwnerSchema = z.union([
  z.object(awsSetupOwnerVariants.organization).strict(),
  z.object(awsSetupOwnerVariants.user).strict(),
]);
export type AwsSetupOwner = z.infer<typeof awsSetupOwnerSchema>;
export function withAwsSetupOwner<T extends z.ZodRawShape>(shape: T) {
  return z.union([
    z.object({ ...shape, ...awsSetupOwnerVariants.organization }),
    z.object({ ...shape, ...awsSetupOwnerVariants.user }),
  ]);
}
export const AWS_EC2_BYOC_PROVIDER = 'aws-ec2';
export const awsEc2ByocProviderSchema = z.literal(AWS_EC2_BYOC_PROVIDER);
export const awsByocConnectionQuerySchema = withAwsSetupOwner({
  provider: awsEc2ByocProviderSchema,
  credentialId: z.uuid().optional(),
});
export const awsByocConnectionSchema = withAwsSetupOwner({
  credentialId: z.uuid(),
  setupStatus: ByocSetupStatusSchema,
  credentialsEncrypted: z.unknown(),
});
export type AwsByocConnection = z.infer<typeof awsByocConnectionSchema>;
export const awsSetupBindingSchema = z
  .object({
    owner: awsSetupOwnerSchema,
    credentialId: z.uuid(),
    generation: z.uuid(),
  })
  .strict();
export type AwsSetupBinding = z.infer<typeof awsSetupBindingSchema>;

const setupIntentFields = {
  format: z.literal(1),
  accountId: awsSetupAccountIdSchema,
  stackName: awsSetupStackNameSchema,
  externalId: awsExternalIdSchema,
  kiloRoleArn: awsRoleArnSchema,
};
/** Operator-published assets. Account access must exist before the customer creates its stack. */
export const awsEc2ByocReleaseSchema = z
  .object({
    format: z.literal(1),
    templateVersion: awsEc2TemplateVersionSchema,
    imageId: awsEc2ImageIdSchema,
    proxyImageId: awsEc2ImageIdSchema.optional(),
    proxyRelease: z.string().min(1).max(2048).optional(),
    template,
    customerAccounts: z
      .array(awsSetupAccountIdSchema)
      .min(1)
      .max(500)
      .refine(value => new Set(value).size === value.length)
      .optional(),
  })
  .strict()
  // A v2 template keeps the proxy AMI as a mapping, so the release must name it: a proxy-only
  // release otherwise changes the mapping while the update check cannot see it.
  .refine(release => release.templateVersion < 2 || release.proxyImageId !== undefined, {
    message: 'A Template v2 release must set proxyImageId',
  });

export const awsEc2SetupIntentSchema = z
  .object({
    ...setupIntentFields,
    provider: awsEc2ByocProviderSchema,
    installation: z.uuid(),
    release: awsEc2ByocReleaseSchema,
  })
  .strict();
export type AwsEc2SetupIntent = z.infer<typeof awsEc2SetupIntentSchema>;

export function awsSetupOwnerKey(owner: AwsSetupOwner): string {
  return owner.organizationId ?? `user:${owner.userId}`;
}

/** A separate purpose and generation prevent a draft envelope from becoming runtime authority. */
export function awsEc2SetupEnvelope(binding: AwsSetupBinding) {
  const value = awsSetupBindingSchema.parse(binding);
  return {
    scheme: 'byoc-aws-ec2-setup-rsa-aes-256-gcm',
    aad: `byoc-aws-ec2-setup:v1:${awsSetupOwnerKey(value.owner)}:${value.credentialId}:${value.generation}`,
    keyId: AWS_BYOC_ENVELOPE_KEY_ID,
  };
}

/**
 * The parameter segment of a `put_secret` AAD for a secret with no SSM parameter yet. The Worker
 * names a new parameter only after it opens the value; a real name always starts with `/kilo/`.
 */
export const AWS_EC2_PUT_SECRET_NEW_PARAMETER = 'new';

/**
 * The AAD of one `put_secret` value, from the request's own owner and previous reference. Web
 * seals under it and the Worker opens under it, so a value cannot move to another owner or secret.
 */
export function awsEc2PutSecretAad(
  owner: AwsSetupOwner,
  previous: { parameter: string } | undefined
): string {
  return buildAwsEc2PutSecretAad(
    awsSetupOwnerKey(awsSetupOwnerSchema.parse(owner)),
    previous?.parameter ?? AWS_EC2_PUT_SECRET_NEW_PARAMETER
  );
}

export function awsEc2ConfigurationEnvelope(owner: AwsSetupOwner, credentialId: string) {
  return {
    scheme: AWS_EC2_BYOC_ENVELOPE_SCHEME,
    aad: `byoc-aws-ec2-configuration:v1:${awsSetupOwnerKey(awsSetupOwnerSchema.parse(owner))}:${z.uuid().parse(credentialId)}`,
    keyId: AWS_BYOC_ENVELOPE_KEY_ID,
  };
}

export const AWS_SETUP_ERRORS = {
  [AWS_SETUP_UNAVAILABLE_CODE]: 'AWS setup is unavailable. Try again later.',
  byoc_aws_role_unavailable:
    'Kilo could not assume this AWS role. Check the role ARN and trust policy.',
  byoc_aws_external_id_not_enforced:
    'The AWS role must require the ExternalId from this setup. Update its trust policy.',
  byoc_aws_stack_unavailable: 'Kilo could not read this AWS stack. Check its role permissions.',
  byoc_aws_stack_failed:
    'The AWS stack failed or was deleted. Delete any failed stack, then restart setup.',
  byoc_aws_stack_not_ready: 'The AWS stack has not completed. Check its events, then try again.',
  byoc_aws_stack_outdated:
    'The AWS stack needs a template update. Update the existing CloudFormation stack and check the connection again.',
  byoc_aws_stack_mismatch:
    'The AWS stack does not match this setup. Use its generated stack name and parameters.',
  byoc_aws_egress_changed:
    'The AWS stack egress IP or allocation changed. Restore the original Elastic IP allocation before continuing.',
  byoc_aws_setup_changed: 'AWS setup changed. Reload the page and try again.',
  byoc_aws_secret_unavailable:
    'Kilo could not save this secret in your AWS account. Check the AWS stack, then try again.',
} as const;
export type AwsSetupErrorCode = keyof typeof AWS_SETUP_ERRORS;
