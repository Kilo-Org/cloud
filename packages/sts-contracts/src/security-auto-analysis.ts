import { z } from 'zod';

/**
 * Wire contract between the web app and the security auto-analysis Worker for
 * starting a manual analysis. Both sides validate the same payload through
 * these schemas so a field or validation change cannot drift between them.
 */
export const MANUAL_ANALYSIS_START_ROUTE_PATH = '/internal/manual-analysis-start';

/**
 * The Worker's definitive pre-enqueue rejection when manual analysis routing
 * is disabled. The web client classifies this exact body as a precondition
 * failure rather than ambiguous transport.
 */
export const MANUAL_ANALYSIS_ROUTING_DISABLED_ERROR = 'Manual analysis Worker routing is disabled';

export const ManualAnalysisOwnerSchema = z
  .object({
    organizationId: z.string().uuid().optional(),
    userId: z.string().min(1).optional(),
  })
  .refine(owner => Boolean(owner.organizationId) !== Boolean(owner.userId), {
    message: 'exactly one of organizationId or userId is required',
  });

export const ManualAnalysisRequestedModelsSchema = z.object({
  model: z.string().optional(),
  triageModel: z.string().optional(),
  analysisModel: z.string().optional(),
});

export const ManualAnalysisStartCommandSchema = z.object({
  schemaVersion: z.literal(1),
  commandId: z.string().uuid(),
  findingId: z.string().uuid(),
  owner: ManualAnalysisOwnerSchema,
  actorUserId: z.string().min(1),
  requestedModels: ManualAnalysisRequestedModelsSchema.optional(),
  forceSandbox: z.boolean().optional(),
  retrySandboxOnly: z.boolean().optional(),
  restartActive: z.boolean().optional(),
});

export const ManualAnalysisStartRequestSchema = ManualAnalysisStartCommandSchema.omit({
  commandId: true,
});

export type ManualAnalysisStartCommand = z.infer<typeof ManualAnalysisStartCommandSchema>;
export type ManualAnalysisStartRequest = z.infer<typeof ManualAnalysisStartRequestSchema>;
