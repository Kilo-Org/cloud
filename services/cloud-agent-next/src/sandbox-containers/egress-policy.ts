import { z } from 'zod';
import { nativeEgressAllowlistSchema } from '../sandbox-control/egress-policy.js';
import { isolatedReadOnlyRepositorySchema } from '../shared/isolated-repository.js';

export const nativeEgressPolicySchema = z
  .object({
    allocationRef: z.string().min(1),
    allowlist: nativeEgressAllowlistSchema.optional(),
    egressAudit: z.boolean().optional(),
    isolatedReadOnlyRepository: isolatedReadOnlyRepositorySchema.optional(),
  })
  .refine(policy => policy.allowlist !== undefined || policy.egressAudit === true, {
    message: 'Container egress policy requires an allowlist or auditing',
  })
  .refine(
    policy =>
      policy.isolatedReadOnlyRepository === undefined ||
      (policy.allowlist?.length === 0 && policy.egressAudit !== true)
  );

export type NativeEgressPolicy = z.infer<typeof nativeEgressPolicySchema>;
