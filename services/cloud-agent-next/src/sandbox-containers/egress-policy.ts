import { z } from 'zod';
import { nativeEgressAllowlistSchema } from '../sandbox-control/egress-policy.js';

export const nativeEgressPolicySchema = z
  .object({
    allocationRef: z.string().min(1),
    allowlist: nativeEgressAllowlistSchema.optional(),
    egressAudit: z.boolean().optional(),
    githubAuthorization: z.literal('task').optional(),
  })
  .refine(
    policy =>
      policy.allowlist !== undefined ||
      policy.egressAudit === true ||
      policy.githubAuthorization === 'task',
    {
      message:
        'Container egress policy requires an allowlist, auditing, or task GitHub authorization',
    }
  );

export type NativeEgressPolicy = z.infer<typeof nativeEgressPolicySchema>;
