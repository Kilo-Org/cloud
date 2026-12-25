import { z } from 'zod';

const awsRoleArnPattern = /^arn:aws:iam::(\d{12}):role\/[A-Za-z0-9+=,.@_/-]+$/;
export const awsRoleArnSchema = z.string().regex(awsRoleArnPattern);
/** The 12-digit account ID in an IAM role ARN, or null when the ARN is malformed. */
export function awsRoleArnAccountId(roleArn: string): string | null {
  return awsRoleArnPattern.exec(roleArn)?.[1] ?? null;
}
