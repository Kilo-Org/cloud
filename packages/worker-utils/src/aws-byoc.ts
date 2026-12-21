import { z } from 'zod';
import { awsS3BucketNameRegex } from './aws-patterns';

export {
  AWS_EC2_IMAGE_ID_PATTERN,
  AWS_EC2_OPTIONAL_IMAGE_ID_PATTERN,
  AWS_S3_BUCKET_NAME_PATTERN,
  awsEc2ImageIdRegex,
  awsS3BucketNameRegex,
} from './aws-patterns';

export const AWS_BYOC_ENVELOPE_KEY_ID = 'agent-env-vars-v1';
export const awsRegionSchema = z.literal('us-east-1');
const awsRoleArnPattern = /^arn:aws:iam::(\d{12}):role\/[A-Za-z0-9+=,.@_/-]+$/;
export const awsRoleArnSchema = z.string().regex(awsRoleArnPattern);
/** The 12-digit account ID in an IAM role ARN, or null when the ARN is malformed. */
export function awsRoleArnAccountId(roleArn: string): string | null {
  return awsRoleArnPattern.exec(roleArn)?.[1] ?? null;
}
export const awsExternalIdSchema = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
export const awsStackIdSchema = z
  .string()
  .regex(/^arn:aws:cloudformation:us-east-1:\d{12}:stack\/[A-Za-z0-9-]+\/[a-f0-9-]+$/);
export const awsBucketSchema = z.string().regex(awsS3BucketNameRegex);
export const awsTemplateVersionSchema = z.number().int().nonnegative();
