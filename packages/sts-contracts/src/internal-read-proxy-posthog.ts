import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli';

/**
 * Read-only PostHog feature-flag contracts for `services/internal-read-proxy`. The Worker pins the
 * PostHog host and project server-side; callers only pick a flag or a page. Projections are
 * privacy-preserving: they never carry person data, property filter values, payload values, or
 * free-text status reasons.
 */

/** Server-pinned PostHog host and project; callers never choose either. */
export const POSTHOG_API_BASE = 'https://us.posthog.com';
export const POSTHOG_PROJECT_ID = '141915';

export const POSTHOG_MAX_OFFSET = internalReadProxyCliContract.bounds.posthog.maxOffset;

export const POSTHOG_MAX_PROJECTED_TEXT_CHARS = 120;

export const PosthogFlagIdSchema = z
  .number()
  .int()
  .min(internalReadProxyCliContract.bounds.posthog.minFlagId)
  .max(internalReadProxyCliContract.bounds.posthog.maxFlagId);

export const PosthogFlagsListRequestSchema = z.strictObject({
  active: z.enum(internalReadProxyCliContract.posthogActiveValues).optional(),
  search: z
    .string()
    .min(1)
    .max(internalReadProxyCliContract.bounds.posthog.maxSearchChars)
    .optional(),
  limit: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.posthog.minLimit)
    .max(internalReadProxyCliContract.bounds.posthog.maxLimit)
    .optional(),
  offset: z
    .number()
    .int()
    .min(internalReadProxyCliContract.bounds.posthog.minOffset)
    .max(POSTHOG_MAX_OFFSET)
    .optional(),
});
export type PosthogFlagsListRequest = z.infer<typeof PosthogFlagsListRequestSchema>;

const FlagIdRequestSchema = z.strictObject({ flagId: PosthogFlagIdSchema });
export const PosthogFlagsGetRequestSchema = FlagIdRequestSchema;
export const PosthogFlagsStatusRequestSchema = FlagIdRequestSchema;
export const PosthogFlagsDependentsRequestSchema = FlagIdRequestSchema;
export const PosthogFlagsScheduledChangesRequestSchema = FlagIdRequestSchema;
export type PosthogFlagIdRequest = z.infer<typeof FlagIdRequestSchema>;

export const PosthogFlagGroupProjectionSchema = z.strictObject({
  rolloutPercentage: z.number().nullable(),
  propertyCount: z.number().int().nonnegative(),
  variant: z.string().nullable(),
});
export type PosthogFlagGroupProjection = z.infer<typeof PosthogFlagGroupProjectionSchema>;

export const PosthogMultivariateVariantProjectionSchema = z.strictObject({
  key: z.string(),
  rolloutPercentage: z.number().nullable(),
});
export type PosthogMultivariateVariantProjection = z.infer<
  typeof PosthogMultivariateVariantProjectionSchema
>;

export const PosthogFlagStatusValueSchema = z.enum(['ACTIVE', 'STALE', 'DELETED', 'UNKNOWN']);
export type PosthogFlagStatusValue = z.infer<typeof PosthogFlagStatusValueSchema>;

export const PosthogFlagProjectionSchema = z.strictObject({
  id: z.number().int(),
  key: z.string(),
  name: z.string().max(POSTHOG_MAX_PROJECTED_TEXT_CHARS).nullable(),
  active: z.boolean(),
  archived: z.boolean(),
  deleted: z.boolean(),
  status: PosthogFlagStatusValueSchema.nullable(),
  version: z.number().int().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastCalledAt: z.string().nullable(),
  tags: z.array(z.string()),
  evaluationRuntime: z.string().nullable(),
  evaluationContexts: z.array(z.string()),
  isRemoteConfiguration: z.boolean(),
  hasEncryptedPayloads: z.boolean(),
  isUsedInReplaySettings: z.boolean(),
  experimentCount: z.number().int().nonnegative(),
  surveyCount: z.number().int().nonnegative(),
  earlyAccessFeatureCount: z.number().int().nonnegative(),
  payloadKeys: z.array(z.string()),
  hasHoldout: z.boolean(),
  hasSuperGroups: z.boolean(),
  groups: z.array(PosthogFlagGroupProjectionSchema),
  multivariateVariants: z.array(PosthogMultivariateVariantProjectionSchema),
});
export type PosthogFlagProjection = z.infer<typeof PosthogFlagProjectionSchema>;

export const PosthogFlagStatusProjectionSchema = z.strictObject({
  status: PosthogFlagStatusValueSchema,
  rollout: z
    .strictObject({
      effectivelyFullRollout: z.boolean(),
      hasTargetingConditions: z.boolean(),
      isMultivariate: z.boolean(),
      maxRolloutPercentage: z.number().nullable(),
    })
    .nullable(),
});
export type PosthogFlagStatusProjection = z.infer<typeof PosthogFlagStatusProjectionSchema>;

export const PosthogDependentFlagProjectionSchema = z.strictObject({
  id: z.number().int(),
  key: z.string(),
  active: z.boolean(),
});
export type PosthogDependentFlagProjection = z.infer<typeof PosthogDependentFlagProjectionSchema>;

export const PosthogScheduledChangeProjectionSchema = z.strictObject({
  id: z.number().int(),
  scheduledAt: z.string().nullable(),
  executedAt: z.string().nullable(),
  isRecurring: z.boolean(),
  endDate: z.string().nullable(),
});
export type PosthogScheduledChangeProjection = z.infer<
  typeof PosthogScheduledChangeProjectionSchema
>;

const Ok = { status: z.literal('ok'), durationMs: z.number().int().nonnegative() };

export const InternalReadProxyPosthogFlagsListOkSchema = z.strictObject({
  ...Ok,
  count: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  flags: z.array(PosthogFlagProjectionSchema),
});
export const InternalReadProxyPosthogFlagGetOkSchema = z.strictObject({
  ...Ok,
  flag: PosthogFlagProjectionSchema,
});
export const InternalReadProxyPosthogFlagStatusOkSchema = z.strictObject({
  ...Ok,
  flagStatus: PosthogFlagStatusProjectionSchema,
});
export const InternalReadProxyPosthogFlagDependentsOkSchema = z.strictObject({
  ...Ok,
  dependents: z.array(PosthogDependentFlagProjectionSchema),
});
export const InternalReadProxyPosthogScheduledChangesOkSchema = z.strictObject({
  ...Ok,
  scheduledChanges: z.array(PosthogScheduledChangeProjectionSchema),
});

export const InternalReadProxyPosthogResultSchema = z.union([
  InternalReadProxyPosthogFlagsListOkSchema,
  InternalReadProxyPosthogFlagGetOkSchema,
  InternalReadProxyPosthogFlagStatusOkSchema,
  InternalReadProxyPosthogFlagDependentsOkSchema,
  InternalReadProxyPosthogScheduledChangesOkSchema,
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyPosthogResult = z.infer<typeof InternalReadProxyPosthogResultSchema>;
