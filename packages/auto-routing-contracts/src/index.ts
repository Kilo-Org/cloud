import * as z from 'zod';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from './header-limits';
import { NormalizedClassifierInputSchema } from './input';
import { OwnerIdentityShape } from './owner';
import { OptionalAutoRoutingRecordSchema } from './routing-record';
import { ReasoningEffortSchema, refineVariantExclusivity, VariantSchema } from './reasoning';
import { BenchmarkPairSchema } from './routing-table';
import {
  AutoRoutingPreviewComparisonContextReadSchema,
  AutoRoutingPreviewComparisonsSchema,
} from './preview-comparisons';
import {
  CustomRouterAliasTargetsSchema,
  CustomRouterClientEntryIdSchema,
  CustomRouterDefinitionSchema,
  CustomRouterEntryRefSchema,
  CustomRouterReferenceSchema,
  CustomRouterServingPinSchema,
  refineEntryModelMatch,
} from './custom-router';
import { AutoRouterSchema, AutoRoutingModeSchema } from './router';
import {
  ClassifierSubtaskTypeSchema,
  ClassifierTaskTypeSchema,
  ContextComplexitySchema,
  ExecutionModeSchema,
  ReasoningComplexitySchema,
  RiskLevelSchema,
  SUBTYPES_BY_TASK_TYPE,
} from './taxonomy';

export {
  NormalizedClassifierInputSchema,
  type JsonValue,
  type NormalizedClassifierInput,
} from './input';

export {
  AUTO_ROUTERS,
  AUTO_ROUTER_MODEL_IDS,
  AutoRouterModelIdSchema,
  AutoRouterSchema,
  AutoRoutingModeSchema,
  DEFAULT_AUTO_ROUTER,
  DEFAULT_AUTO_ROUTING_MODE,
  type AutoRouter,
  type AutoRouterModelId,
  type AutoRoutingMode,
} from './router';

export { OwnerIdSchema, OwnerIdentityShape, OwnerTypeSchema, type OwnerType } from './owner';

// Capability-aware routing hints attached to the mirrored request payload.
// Absent `constraints` (or absent fields within it) means "no extra
// constraint": the worker must not narrow the candidate set beyond what the
// table says. Modality strings are intentionally unconstrained at the
// contract boundary — the routing table owns the canonical vocabulary
// (`image`, `file`, `audio`, ...) and this schema only guarantees they are
// non-empty after trimming so a malformed caller cannot send whitespace.
export const RoutingConstraintsSchema = z.object({
  requiredInputModalities: z.array(z.string().trim().min(1)).optional(),
  promptTokensEstimate: z.number().int().positive().optional(),
});
export type RoutingConstraints = z.infer<typeof RoutingConstraintsSchema>;

// Builds the optional `constraints` payload attached to a mirrored request.
// Returns undefined when neither field carries information so callers can omit
// the whole key and preserve the text-only payload shape.
export function buildRoutingConstraints(input: {
  requiredInputModalities?: string[];
  promptTokensEstimate?: number;
}): RoutingConstraints | undefined {
  const requiredInputModalities =
    input.requiredInputModalities?.filter(modality => modality.trim().length > 0) ?? [];
  const hasModalities = requiredInputModalities.length > 0;
  const promptTokensEstimate = input.promptTokensEstimate;
  const hasPromptTokensEstimate =
    promptTokensEstimate !== undefined &&
    Number.isInteger(promptTokensEstimate) &&
    promptTokensEstimate > 0;
  if (!hasModalities && !hasPromptTokensEstimate) return undefined;
  return {
    ...(hasModalities ? { requiredInputModalities } : {}),
    ...(hasPromptTokensEstimate ? { promptTokensEstimate } : {}),
  };
}

export { isVirtualAutoModelId } from './virtual-auto-model';
export {
  AUTO_ROUTING_BILLING_MODEL_PREFIX,
  AUTO_ROUTING_CLASSIFIER_MODEL,
  AUTO_ROUTING_GRADER_MODEL,
  isAutoRoutingBillingModelId,
} from './billing-models';
export {
  AutoRoutingPreviewComparisonCandidateSchema,
  AutoRoutingPreviewComparisonContextSchema,
  AutoRoutingPreviewComparisonsSchema,
  AutoRoutingPreviewComparisonUnavailableReasonSchema,
  type AutoRoutingPreviewComparisonContext,
  type AutoRoutingPreviewComparisons,
  type AutoRoutingPreviewComparisonUnavailableReason,
} from './preview-comparisons';

export { GATEWAY_HEADER_VALUE_MAX_LENGTH } from './header-limits';
export {
  classifierPromptPrefix,
  SYSTEM_PROMPT_PREFIX_MAX_LENGTH,
  USER_PROMPT_PREFIX_MAX_LENGTH,
} from './classifier/prompt-prefix';

// Shares the gateway's client header value cap so routing and gateway cannot drift.
export const MAX_PARENT_SESSION_ID_LENGTH = GATEWAY_HEADER_VALUE_MAX_LENGTH;

import {
  AllowedClassifiersSchema,
  ClassifierProviderSchema,
  RegionalClassifiersSchema,
} from './classifier-policy';

export {
  AllowedClassifiersSchema,
  CLASSIFIER_NOT_ALLOWED_ERROR,
  ClassifierProviderSchema,
  RegionalClassifiersSchema,
  selectRegionalClassifier,
  type AllowedClassifiers,
  type ClassifierPolicy,
  type ClassifierProvider,
  type RegionalClassifiers,
} from './classifier-policy';

// What the gateway mirrors to the auto-routing worker per request: the
// already-normalized classifier input plus caller identity. The gateway
// normalizes before sending so the multi-hundred-KB request body never
// leaves it, and skips the mirror entirely when normalization fails.
export const MirrorPayloadSchema = z.object({
  input: NormalizedClassifierInputSchema,
  router: AutoRouterSchema.optional(),
  routingPolicy: z
    .object({
      deniedModelIds: z.array(z.string().trim().min(1)),
    })
    .optional(),
  // The organization's and the request's policies for the classifier call (`ClassifierPolicy`).
  // Optional so an older gateway still decides; its classifier request is then unrestricted.
  classifierProvider: ClassifierProviderSchema.optional(),
  allowedClassifiers: AllowedClassifiersSchema.optional(),
  regionalClassifiers: RegionalClassifiersSchema.optional(),
  // Authenticated user id, or the gateway's synthetic anonymous id
  // ('anon:<ip>'). Scopes the worker's conversation identity.
  userId: z.string().trim().min(1),
  // Authenticated organization context for org-scoped mode overrides. Null
  // means personal context.
  organizationId: z.string().trim().min(1).nullable().optional().default(null),
  sessionId: z.string().trim().min(1).nullable(),
  machineId: z.string().trim().min(1).nullable(),
  // Per-message id from the kilocode client, joinable to PostHog feedback.
  clientRequestId: z.string().trim().min(1).nullable(),
  mode: z.string().trim().min(1).nullable(),
  userAgent: z.string().nullable(),
  // Usage attribution the worker copies onto its classifier usage: the gateway's validated product
  // feature and the client's parent session id. Optional so an older gateway still decides, and a
  // malformed or oversized value reads as unknown instead of rejecting the decision or the usage
  // write (the feature lands in a uniquely indexed lookup table).
  feature: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .nullable()
    .optional()
    .catch(null),
  parentSessionId: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PARENT_SESSION_ID_LENGTH)
    .refine(value => value.isWellFormed() && !value.includes('\0'))
    .nullable()
    .optional()
    .catch(null),
  // Size of the original request body, kept as an analytics dimension now
  // that the body itself is no longer mirrored.
  bodyBytes: z.number().int().nonnegative(),
  // Capability-aware routing hints. Optional and intentionally absent-by-
  // default so today's behavior is unchanged when the gateway does not yet
  // supply them. The schema is non-strict (plain z.object above) so an old
  // worker can safely ignore unknown keys added by a newer gateway.
  constraints: RoutingConstraintsSchema.optional(),
  // Custom router reference (ADR 0005). Optional so an old worker or gateway still parses.
  customRouter: CustomRouterReferenceSchema.optional(),
  // The exact saved pool the authenticated gateway resolved for this request, so the private
  // decide path and the gateway route from one definition generation. Server-to-server only: the
  // worker accepts it only after it re-checks owner, slug, and base router, and the public CLI
  // route never reads it.
  customRouterDefinition: CustomRouterDefinitionSchema.optional(),
  // Alias id -> the concrete target the gateway's own primary snapshot stored for it, so the
  // worker can rank and exclude the model that would actually run instead of the alias that could
  // move. Server-to-server only, like `customRouterDefinition`; the worker narrows it to that
  // definition's alias entries, so it can never name a model outside the pool. Optional so an
  // older gateway still decides.
  customRouterAliasTargets: CustomRouterAliasTargetsSchema.optional(),
  // Client entries the caller can serve; present only on the public CLI decide path.
  clientEntries: z.array(CustomRouterClientEntryIdSchema).optional(),
});
export type MirrorPayload = z.infer<typeof MirrorPayloadSchema>;

export const ClassifierOutputSchema = z
  .strictObject({
    taskType: ClassifierTaskTypeSchema,
    subtaskType: ClassifierSubtaskTypeSchema,
    contextComplexity: ContextComplexitySchema,
    reasoningComplexity: ReasoningComplexitySchema,
    riskLevel: RiskLevelSchema,
    executionMode: ExecutionModeSchema,
    requiresTools: z.boolean(),
    confidence: z.number().min(0).max(1),
  })
  .superRefine((output, ctx) => {
    const allowedSubtypes = SUBTYPES_BY_TASK_TYPE[output.taskType];
    if (!allowedSubtypes.some(subtype => subtype === output.subtaskType)) {
      ctx.addIssue({
        code: 'custom',
        path: ['subtaskType'],
        message: `Subtype ${output.subtaskType} does not belong to task type ${output.taskType}`,
      });
    }
  });
export type ClassifierOutput = z.infer<typeof ClassifierOutputSchema>;

export const AutoRoutingPreviewRequestSchema = MirrorPayloadSchema.pick({
  input: true,
  router: true,
  routingPolicy: true,
  userId: true,
  organizationId: true,
  constraints: true,
  classifierProvider: true,
  allowedClassifiers: true,
  regionalClassifiers: true,
})
  .required({ router: true })
  .extend({
    // The caller's current model after the gateway's alias and policy checks.
    currentModel: BenchmarkPairSchema.optional(),
    bouncerSpendWatch: z
      .object({
        requestId: z.uuid(),
        occurredAt: z.iso.datetime(),
        accountId: z.string().min(1).max(300),
        apiKind: z.literal('systemone'),
        ip: z.union([z.ipv4(), z.ipv6()]).optional(),
        ja4: z.string().max(128).optional(),
        inputTokens: z.literal(0),
        outputTokens: z.literal(0),
        clientAttributed: z.boolean(),
        feature: z.string().max(64).optional(),
        hasTools: z.literal(false),
        requestedLogprobs: z.literal(false),
      })
      .optional(),
  })
  .strict();
export type AutoRoutingPreviewRequest = z.infer<typeof AutoRoutingPreviewRequestSchema>;

export const AutoRoutingPreviewResponseSchema = z.object({
  model: z.string().min(1).nullable(),
  predictedVariant: VariantSchema,
  taskType: ClassifierTaskTypeSchema,
  subtaskType: ClassifierSubtaskTypeSchema,
  classifierAttributes: z.object({
    contextComplexity: ClassifierOutputSchema.shape.contextComplexity,
    reasoningComplexity: ClassifierOutputSchema.shape.reasoningComplexity,
    riskLevel: ClassifierOutputSchema.shape.riskLevel,
    executionMode: ClassifierOutputSchema.shape.executionMode,
    requiresTools: ClassifierOutputSchema.shape.requiresTools,
  }),
  comparisonContext: AutoRoutingPreviewComparisonContextReadSchema.optional().catch(undefined),
});
export type AutoRoutingPreviewResponse = z.infer<typeof AutoRoutingPreviewResponseSchema>;

/** Public HTTP request accepted by the auto-routing preview endpoint. */
export const AutoRoutingPreviewPublicRequestSchema = z.strictObject({
  prompt: z.string().trim().min(1).max(8_000),
  profile: AutoRouterSchema,
  currentModel: BenchmarkPairSchema.strict().optional(),
});
export type AutoRoutingPreviewPublicRequest = z.infer<typeof AutoRoutingPreviewPublicRequestSchema>;

/** Public HTTP response returned by the auto-routing preview endpoint. */
export const AutoRoutingPreviewPublicResponseSchema = AutoRoutingPreviewResponseSchema.omit({
  comparisonContext: true,
})
  .extend({ comparisons: AutoRoutingPreviewComparisonsSchema })
  .strict();
export type AutoRoutingPreviewPublicResponse = z.infer<
  typeof AutoRoutingPreviewPublicResponseSchema
>;

const SwitchReasonSchema = z.enum(['threshold', 'cost', 'capability']);

const AutoRoutingDecisionFieldsSchema = z.object({
  model: z.string(),
  // Null only on a custom router fallback decision made without a classification (ADR 0005).
  taskType: ClassifierTaskTypeSchema.nullable(),
  subtaskType: ClassifierSubtaskTypeSchema.nullable(),
  source: z.literal('benchmark'),
  tableVersion: z.string().nullable(),
  // Canonical catalog variant key the chosen model was benchmarked with.
  variant: VariantSchema.optional(),
  // Legacy effort the chosen model was benchmarked with; retained for
  // rolling deploy reads. Prefer `variant` when present.
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  // True when the session's incumbent model was kept over a cheaper fresh
  // pick. Defaulted so responses from a not-yet-redeployed worker still
  // parse.
  sticky: z.boolean().default(false),
  // Why the session's incumbent model was abandoned, when it was:
  // 'threshold' — the incumbent is denied, off the route, or below the
  // accuracy bar; 'cost' — eligible, but the mode's switch condition made
  // the fresh pick worth it; 'capability' — ejected by the modality/context
  // capability filters. Null when there was no incumbent or it was kept.
  // Optional so responses from a not-yet-redeployed worker still parse.
  switchReason: SwitchReasonSchema.nullish(),
  // Custom router fields (ADR 0005). Optional so decisions from or to a not-yet-redeployed
  // worker or gateway still parse.
  entry: CustomRouterEntryRefSchema.optional(),
  // The concrete target a pinned gateway entry dispatches instead of its pool model.
  servingPin: CustomRouterServingPinSchema.optional(),
  stale: z.boolean().optional(),
  fallback: z.boolean().optional(),
  // True only when a pinned alias entry served its live alias target because the pinned concrete
  // target left the catalog. The gateway refuses a bare alias for a pinned entry without it.
  servingFallback: z.literal(true).optional(),
  // Auto Efficient and Frontier context not carried elsewhere (see AutoRoutingRecordSchema).
  routing: OptionalAutoRoutingRecordSchema,
});

function refineAutoRoutingDecision(
  decision: z.infer<typeof AutoRoutingDecisionFieldsSchema>,
  ctx: z.RefinementCtx
): void {
  refineVariantExclusivity(decision, ctx, 'Decision');
  refineEntryModelMatch(decision, ctx);
  // The three fields are independently nullable, so each omission is
  // reported at its own path. One issue fixed to a single path would name a
  // field that is present in the decision it rejects.
  if (decision.fallback !== true) {
    for (const field of ['taskType', 'subtaskType', 'tableVersion'] as const) {
      if (decision[field] === null) {
        ctx.addIssue({
          code: 'custom',
          path: [field],
          message: 'Only a fallback decision may omit taskType, subtaskType, and tableVersion',
        });
      }
    }
  }
}

/** Variant precedence: {@link refineVariantExclusivity}. */
export const AutoRoutingDecisionSchema =
  AutoRoutingDecisionFieldsSchema.superRefine(refineAutoRoutingDecision);

export type AutoRoutingDecision = z.infer<typeof AutoRoutingDecisionSchema>;

export const AutoRoutingDecisionResponseSchema = z.object({
  cost: z.number(),
  // Null when classification failed or no routing table is published; the
  // gateway then falls back to its static balanced defaults.
  decision: AutoRoutingDecisionSchema.nullable(),
  classifierResult: z
    .object({
      classification: ClassifierOutputSchema,
      normalized: NormalizedClassifierInputSchema,
    })
    .nullable(),
});
export type AutoRoutingDecisionResponse = z.infer<typeof AutoRoutingDecisionResponseSchema>;

// A newer worker's reason may be unknown to the gateway. It is reporting metadata,
// so preserve the decision and its independent routing.switched flag.
export const ConsumerAutoRoutingDecisionResponseSchema = AutoRoutingDecisionResponseSchema.extend({
  decision: AutoRoutingDecisionFieldsSchema.extend({
    switchReason: z.union([SwitchReasonSchema, z.string().transform(() => null)]).nullish(),
  })
    .superRefine(refineAutoRoutingDecision)
    .nullable(),
});

// This call labels a manual turn without routing or customer usage. `sampled`
// reports whether the manual rate (a kill switch, planned at 1 on activation)
// selected the turn; a classifier failure on a selected turn returns a null
// classification.
export const ClassifyOnlyResponseSchema = z.object({
  sampled: z.boolean(),
  classification: ClassifierOutputSchema.nullable(),
});
export type ClassifyOnlyResponse = z.infer<typeof ClassifyOnlyResponseSchema>;

/** Auto-routing admin route paths shared by the web client and the worker. */
export const AUTO_ROUTING_ADMIN_CLASSIFIER_MODEL_PATH = '/admin/classifier-model';
export const AUTO_ROUTING_ADMIN_ROUTING_MODE_PATH = '/admin/routing-mode';
export const AUTO_ROUTING_ADMIN_CLASSIFIER_ANALYTICS_PATH = '/admin/classifier-analytics';

/** Internal auto-routing route paths shared by the gateway client, router, and auth guard. */
export const AUTO_ROUTING_DECIDE_PATH = '/decide';
export const AUTO_ROUTING_CLASSIFY_PATH = '/classify';
export const AUTO_ROUTING_PREVIEW_PATH = '/preview';

// model: null clears the admin override (benchmark winner takes effect).
// regionalModel: the classifier for inference regions that do not serve `model`; null unsets it.
export const UpdateClassifierModelRequestSchema = z.union([
  z.strictObject({ model: z.string().trim().min(1).nullable() }),
  z.strictObject({ regionalModel: z.string().trim().min(1).nullable() }),
]);
export type UpdateClassifierModelRequest = z.infer<typeof UpdateClassifierModelRequestSchema>;

export const AutoRoutingClassifierModelResponseSchema = z.object({
  // Effective model used by /decide: override ?? benchmark winner ?? default.
  model: z.string(),
  override: z.string().nullable(),
  benchmarkWinner: z.string().nullable(),
  defaultModel: z.string(),
  // The classifier for organizations whose inference region does not serve `model`. Missing from a
  // worker that cannot classify in a region.
  regional: z
    .object({
      // Null until an admin sets one: there is no default.
      model: z.string().nullable(),
      // Whether the worker has its Vercel AI Gateway key; without it nothing is classified. Null
      // when the worker could not read its secrets.
      keyConfigured: z.boolean().nullable(),
    })
    .optional(),
});
export type AutoRoutingClassifierModelResponse = z.infer<
  typeof AutoRoutingClassifierModelResponseSchema
>;

export const AutoRoutingModeOwnerQuerySchema = z.object(OwnerIdentityShape);
export type AutoRoutingModeOwnerQuery = z.infer<typeof AutoRoutingModeOwnerQuerySchema>;

export const UpdateAutoRoutingModeRequestSchema = AutoRoutingModeOwnerQuerySchema.extend({
  mode: AutoRoutingModeSchema.nullable(),
});
export type UpdateAutoRoutingModeRequest = z.infer<typeof UpdateAutoRoutingModeRequestSchema>;

export const AutoRoutingModeResponseSchema = AutoRoutingModeOwnerQuerySchema.extend({
  mode: AutoRoutingModeSchema,
  configuredMode: AutoRoutingModeSchema.nullable(),
  defaultMode: AutoRoutingModeSchema,
});
export type AutoRoutingModeResponse = z.infer<typeof AutoRoutingModeResponseSchema>;

export const AutoRoutingAnalyticsPeriodSchema = z.enum(['1h', '24h', '7d', '30d']);
export type AutoRoutingAnalyticsPeriod = z.infer<typeof AutoRoutingAnalyticsPeriodSchema>;

export const AutoRoutingClassifierAnalyticsResponseSchema = z.object({
  period: AutoRoutingAnalyticsPeriodSchema,
  summary: z.object({
    totalRequests: z.number(),
    classifiedRequests: z.number(),
    cachedRequests: z.number(),
    classifierErrors: z.number(),
    invalidRequests: z.number(),
    totalCostCredits: z.number(),
    avgDurationMs: z.number(),
    p95DurationMs: z.number(),
  }),
  statusBreakdown: z.array(z.object({ status: z.string(), requests: z.number() })),
  taskTypeBreakdown: z.array(
    z.object({ taskType: z.string(), requests: z.number(), avgConfidence: z.number() })
  ),
  taskSubtypeBreakdown: z.array(
    z.object({
      taskType: z.string(),
      subtaskType: z.string(),
      requests: z.number(),
      avgConfidence: z.number(),
    })
  ),
  classifierModelBreakdown: z.array(
    z.object({ classifierModel: z.string(), requests: z.number() })
  ),
});
export type AutoRoutingClassifierAnalyticsResponse = z.infer<
  typeof AutoRoutingClassifierAnalyticsResponseSchema
>;

export {
  normalizeClassifierInput,
  normalizeRoutingRequest,
  redactProviderHints,
  detectRequiredInputModalities,
  estimateRoutingTokens,
  estimateJsonLength,
  ENFORCED_INPUT_MODALITIES,
  INPUT_MODALITY_SYNONYMS,
  INPUT_MODALITY_VOCABULARY,
  foldInputModalities,
  PROMPT_WALK_MAX_DEPTH,
  type ClassifierApiKind,
  type InputModality,
  type MediaPartModality,
  type NormalizeOverrides,
  type NormalizedRoutingRequest,
} from './normalize';

export * from './reasoning';
export * from './reasoning-variants';
export * from './routing-record';
export * from './taxonomy';
export * from './routing-table';
export * from './router-snapshot';
export * from './model-capabilities';
export * from './policy-settings';
export * from './benchmark';
export * from './custom-router';
export * from './paid-benchmark';
export * from './benchmark-inference';
export * from './benchmark-project';
export * from './paid-benchmark-admin';
export * from './alias-promotion';
export * from './decision-timings';
export * from './worker-origins';

// A canonical unpadded 32-byte base64url value. Reject alternate pad bits.
const manualDigest = z.string().regex(/^[\w-]{42}[AEIMQUYcgkosw048]$/);
const manualAttempt = z.uuidv7().refine(id => id === id.toLowerCase());
const manualId = z
  .string()
  .min(1)
  .refine(id => id.trim() === id && id.isWellFormed() && !id.includes('\0'));

export const ManualClassifyPayloadSchema = MirrorPayloadSchema.extend({
  userId: manualId.refine(id => !id.startsWith('anon:')),
  sessionId: manualId,
  organizationId: manualId.nullable(),
  clientRequestId: manualId.max(500).nullable(),
  manualRequest: z.strictObject({
    requestClaim: manualDigest,
    firstUsageId: manualAttempt,
    usageId: manualAttempt,
    stepKind: z.enum(['first_step', 'tool_follow_up']),
    requestedModel: manualId,
    proof: manualDigest,
  }),
})
  .strict()
  .refine(({ manualRequest: m, input, clientRequestId }) => {
    const time = (id: string) => Number.parseInt(id.slice(0, 13).replace('-', ''), 16);
    const age = time(m.usageId) - time(m.firstUsageId);
    return (
      age >= 0 &&
      age <= 35 * 86400000 &&
      m.requestedModel === input.requestedModel &&
      (m.stepKind === 'tool_follow_up' || clientRequestId !== null)
    );
  });

export type ManualClassifyPayload = z.infer<typeof ManualClassifyPayloadSchema>;

// Both peers sign the parsed wire representation. The proof itself is excluded.
export function manualProofMessage(payload: ManualClassifyPayload): string {
  const {
    userId,
    organizationId,
    sessionId,
    clientRequestId,
    manualRequest: m,
    input,
    classifierProvider,
    allowedClassifiers,
    regionalClassifiers,
  } = payload;
  return JSON.stringify([
    'manual-v1',
    userId,
    organizationId,
    m.requestClaim,
    m.firstUsageId,
    m.usageId,
    sessionId,
    clientRequestId,
    m.stepKind,
    m.requestedModel,
    input,
    classifierProvider,
    allowedClassifiers,
    regionalClassifiers,
  ]);
}
