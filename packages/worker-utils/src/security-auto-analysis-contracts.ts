import { z } from 'zod';
import { CloudAgentCallbackFailureSchema } from './cloud-agent-failure';

export const MANUAL_ANALYSIS_START_SCHEMA_VERSION = 1;

export const SecurityAnalysisCallbackPayloadSchema = z.object({
  sessionId: z.string().min(1),
  cloudAgentSessionId: z.string().min(1),
  executionId: z.string().min(1),
  status: z.enum(['completed', 'failed', 'interrupted']),
  errorMessage: z.string().optional(),
  failure: CloudAgentCallbackFailureSchema,
  kiloSessionId: z.string().optional(),
  lastSeenBranch: z.string().optional(),
  lastAssistantMessageText: z.string().optional(),
});

export type SecurityAnalysisCallbackPayload = z.infer<typeof SecurityAnalysisCallbackPayloadSchema>;

const ManualAnalysisOwnerSchema = z
  .object({
    organizationId: z.string().uuid().optional(),
    userId: z.string().min(1).optional(),
  })
  .refine(owner => Boolean(owner.organizationId) !== Boolean(owner.userId), {
    message: 'exactly one of organizationId or userId is required',
  });

export const ManualAnalysisStartCommandSchema = z.object({
  schemaVersion: z.literal(MANUAL_ANALYSIS_START_SCHEMA_VERSION),
  commandId: z.string().uuid(),
  findingId: z.string().uuid(),
  owner: ManualAnalysisOwnerSchema,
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
