import { z } from 'zod';
import { SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS } from '@kilocode/app-shared/security-agent';
import type { SecurityAgentCommandOwner } from '@kilocode/db';

export const SECURITY_AGENT_PLATFORM = 'security-agent';
export const MANUAL_ANALYSIS_START_ROUTE_PATH = '/internal/manual-analysis-start';
export const MANUAL_ANALYSIS_START_SCHEMA_VERSION = 1;
export const MANUAL_REMEDIATION_START_ROUTE_PATH = '/internal/remediation/start';
export const MANUAL_REMEDIATION_START_SCHEMA_VERSION = 1;
export const REMEDIATION_CANCEL_ROUTE_PATH = '/internal/remediation/cancel';
export const REMEDIATION_CANCEL_SCHEMA_VERSION = 1;
export const APPLY_AUTO_REMEDIATION_ROUTE_PATH = '/internal/apply-auto-remediation';
export const APPLY_AUTO_REMEDIATION_SCHEMA_VERSION = 1;

export const SecurityReviewOwnerSchema = z
  .object({
    organizationId: z.string().uuid().toLowerCase().optional(),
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

export const ManualRemediationStartRequestSchema = z.object({
  schemaVersion: z.literal(MANUAL_REMEDIATION_START_SCHEMA_VERSION),
  findingId: z.string().uuid(),
  owner: SecurityReviewOwnerSchema,
  actorUserId: z.string().min(1),
  retry: z.boolean().optional(),
});

export const CancelRemediationRequestSchema = z.object({
  schemaVersion: z.literal(REMEDIATION_CANCEL_SCHEMA_VERSION),
  attemptId: z.string().uuid(),
  owner: SecurityReviewOwnerSchema,
  actorUserId: z.string().min(1),
});

export const ApplyAutoRemediationCommandSchema = z.object({
  schemaVersion: z.literal(APPLY_AUTO_REMEDIATION_SCHEMA_VERSION),
  commandId: z.string().uuid(),
  owner: SecurityReviewOwnerSchema,
  actorUserId: z.string().min(1),
});

export const ManualRemediationStartSuccessResponseSchema = z.object({
  success: z.literal(true),
  accepted: z.literal(true),
  admitted: z.literal(true),
  remediationId: z.string(),
  attemptId: z.string(),
  attemptNumber: z.number(),
});

export const ManualRemediationStartRejectedResponseSchema = z.object({
  success: z.literal(false),
  accepted: z.literal(false),
  admitted: z.literal(false),
  reason: z.enum(SECURITY_REMEDIATION_ADMISSION_REJECTION_REASONS),
});

export const ManualRemediationStartResponseSchema = z.discriminatedUnion('admitted', [
  ManualRemediationStartSuccessResponseSchema,
  ManualRemediationStartRejectedResponseSchema,
]);

export const RemediationCancellationResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['cancelled', 'cancellation_requested']),
});

export const ApplyAutoRemediationSuccessResponseSchema = z.object({
  success: z.literal(true),
  accepted: z.literal(true),
  commandId: z.string(),
});

export type ManualRemediationStartRequest = z.infer<typeof ManualRemediationStartRequestSchema>;
export type CancelRemediationRequest = z.infer<typeof CancelRemediationRequestSchema>;
export type ApplyAutoRemediationCommand = z.infer<typeof ApplyAutoRemediationCommandSchema>;
export type ManualRemediationStartSuccessResponse = z.infer<
  typeof ManualRemediationStartSuccessResponseSchema
>;
export type ManualRemediationStartRejectedResponse = z.infer<
  typeof ManualRemediationStartRejectedResponseSchema
>;
export type ManualRemediationStartResponse = z.infer<typeof ManualRemediationStartResponseSchema>;
export type RemediationCancellationResponse = z.infer<typeof RemediationCancellationResponseSchema>;
export type ApplyAutoRemediationSuccessResponse = z.infer<
  typeof ApplyAutoRemediationSuccessResponseSchema
>;
