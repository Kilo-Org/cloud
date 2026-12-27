import { z } from 'zod';
import type { SecurityAgentCommandOwner } from '@kilocode/db';

export const MANUAL_ANALYSIS_START_ROUTE_PATH = '/internal/manual-analysis-start';
export const SECURITY_AGENT_PLATFORM = 'security-agent' as const;
export const MANUAL_ANALYSIS_START_SCHEMA_VERSION = 1;

export const SecurityReviewOwnerSchema = z
  .object({
    organizationId: z.string().uuid().optional(),
    userId: z.string().min(1).optional(),
  })
  .refine(owner => Boolean(owner.organizationId) !== Boolean(owner.userId), {
    message: 'exactly one of organizationId or userId is required',
  });

export type SecurityReviewOwner =
  | { organizationId: string; userId?: never }
  | { userId: string; organizationId?: never };

export type SecurityReviewOwnerInput = z.input<typeof SecurityReviewOwnerSchema>;

export function isOrgSecurityOwner(
  owner: SecurityReviewOwnerInput
): owner is Extract<SecurityReviewOwner, { organizationId: string }> {
  return Boolean(owner.organizationId);
}

export function isUserSecurityOwner(
  owner: SecurityReviewOwnerInput
): owner is Extract<SecurityReviewOwner, { userId: string }> {
  return Boolean(owner.userId) && !owner.organizationId;
}

export function toSecurityAgentCommandOwner(
  owner: SecurityReviewOwnerInput
): SecurityAgentCommandOwner {
  if (isOrgSecurityOwner(owner)) return { type: 'org', id: owner.organizationId };
  if (isUserSecurityOwner(owner)) return { type: 'user', id: owner.userId };
  throw new Error('Invalid Security Agent owner');
}

export const ManualAnalysisStartCommandSchema = z.object({
  schemaVersion: z.literal(MANUAL_ANALYSIS_START_SCHEMA_VERSION),
  commandId: z.string().uuid(),
  findingId: z.string().uuid(),
  owner: SecurityReviewOwnerSchema,
  actorUserId: z.string().min(1),
  requestedModels: z
    .object({
      model: z.string().optional(),
      triageModel: z.string().optional(),
      analysisModel: z.string().optional(),
    })
    .optional(),
  forceSandbox: z.boolean().optional(),
  retrySandboxOnly: z.boolean().optional(),
  restartActive: z.boolean().optional(),
});

export const ManualAnalysisStartRequestSchema = ManualAnalysisStartCommandSchema.omit({
  commandId: true,
});

export const ManualAnalysisStartSuccessResponseSchema = z.object({
  success: z.literal(true),
  accepted: z.literal(true),
  commandId: z.string(),
});

export type ManualAnalysisStartCommand = z.infer<typeof ManualAnalysisStartCommandSchema>;
export type ManualAnalysisStartRequest = z.infer<typeof ManualAnalysisStartRequestSchema>;
export type ManualAnalysisStartSuccessResponse = z.infer<
  typeof ManualAnalysisStartSuccessResponseSchema
>;

export const MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR = 'Manual analysis Worker routing is disabled';
