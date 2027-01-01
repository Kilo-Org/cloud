import {
  POSTHOG_MAX_PROJECTED_TEXT_CHARS,
  PosthogFlagStatusValueSchema,
  type PosthogDependentFlagProjection,
  type PosthogFlagProjection,
  type PosthogFlagStatusProjection,
  type PosthogFlagStatusValue,
  type PosthogScheduledChangeProjection,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { redactSensitive } from '../upstream';

const MAX_PROJECTED_LIST_ITEMS = 100;

function normalizePosthogStatus(raw: string): PosthogFlagStatusValue {
  const parsed = PosthogFlagStatusValueSchema.safeParse(raw.trim().toUpperCase());
  return parsed.success ? parsed.data : 'UNKNOWN';
}

/**
 * Free-text PostHog fields (names, tags, contexts, payload keys, variant keys) can hold emails or
 * pasted credentials: fields passed through `sanitizeText` are redacted and capped, while `status`
 * is normalized via `normalizePosthogStatus`. The top-level flag `key`, dependent flag `key`,
 * `evaluationRuntime`, and timestamp strings (`createdAt`, `updatedAt`, `lastCalledAt`,
 * `scheduledAt`, `executedAt`, `endDate`) are passed through unchanged; multivariate variant keys
 * are passed through `sanitizeText`.
 */
type RedactText = (text: string) => string;

/**
 * Upstream PostHog response schemas that project straight to the privacy-preserving contract
 * shapes. `z.object` drops every undeclared upstream key, and the transforms retain only counts,
 * keys, booleans, bounded redacted text, timestamps, normalized status, and the unredacted
 * `evaluationRuntime` text: property filter values, payload values, creator/person data, and the
 * free-text status reason never leave this module.
 */

const NullableText = z
  .string()
  .nullish()
  .transform(value => value ?? null);
const NullableNumber = z
  .number()
  .nullish()
  .transform(value => value ?? null);
const Flag = z
  .boolean()
  .nullish()
  .transform(value => value ?? false);
const CountOf = z
  .array(z.unknown())
  .nullish()
  .transform(value => value?.length ?? 0);

const EvaluationContext = z.union([
  z.string(),
  z.object({ name: z.string() }).transform(context => context.name),
]);

export function createPosthogUpstreamFlagSchema(
  redact: RedactText = redactSensitive
): z.ZodType<PosthogFlagProjection> {
  const sanitizeText = (raw: string): string =>
    redact(raw).trim().slice(0, POSTHOG_MAX_PROJECTED_TEXT_CHARS);
  const sanitizeList = (raw: readonly string[]): string[] =>
    raw.slice(0, MAX_PROJECTED_LIST_ITEMS).map(sanitizeText);

  const FlagGroup = z
    .object({
      rollout_percentage: NullableNumber,
      properties: CountOf,
      variant: NullableText,
    })
    .transform(group => ({
      rolloutPercentage: group.rollout_percentage,
      propertyCount: group.properties,
      variant: group.variant === null ? null : sanitizeText(group.variant),
    }));

  const MultivariateVariant = z
    .object({ key: z.string(), rollout_percentage: NullableNumber })
    .transform(variant => ({
      key: sanitizeText(variant.key),
      rolloutPercentage: variant.rollout_percentage,
    }));

  const FlagFilters = z
    .object({
      groups: z.array(FlagGroup).nullish(),
      payloads: z.record(z.string(), z.unknown()).nullish(),
      holdout: z.unknown().optional(),
      super_groups: z.array(z.unknown()).nullish(),
      multivariate: z.object({ variants: z.array(MultivariateVariant).nullish() }).nullish(),
    })
    .nullish();

  return z
    .object({
      id: z.number().int(),
      key: z.string(),
      name: NullableText,
      active: z.boolean(),
      archived: Flag,
      deleted: Flag,
      status: NullableText,
      version: z
        .number()
        .int()
        .nullish()
        .transform(value => value ?? null),
      created_at: NullableText,
      updated_at: NullableText,
      last_called_at: NullableText,
      tags: z
        .array(z.string())
        .nullish()
        .transform(value => value ?? []),
      evaluation_runtime: NullableText,
      evaluation_contexts: z
        .array(EvaluationContext)
        .nullish()
        .transform(value => value ?? []),
      is_remote_configuration: Flag,
      has_encrypted_payloads: Flag,
      is_used_in_replay_settings: Flag,
      experiment_set: CountOf,
      surveys: CountOf,
      features: CountOf,
      filters: FlagFilters,
    })
    .transform((flag): PosthogFlagProjection => ({
      id: flag.id,
      key: flag.key,
      name: flag.name === null ? null : sanitizeText(flag.name),
      active: flag.active,
      archived: flag.archived,
      deleted: flag.deleted,
      status: flag.status === null ? null : normalizePosthogStatus(flag.status),
      version: flag.version,
      createdAt: flag.created_at,
      updatedAt: flag.updated_at,
      lastCalledAt: flag.last_called_at,
      tags: sanitizeList(flag.tags),
      evaluationRuntime: flag.evaluation_runtime,
      evaluationContexts: sanitizeList(flag.evaluation_contexts),
      isRemoteConfiguration: flag.is_remote_configuration,
      hasEncryptedPayloads: flag.has_encrypted_payloads,
      isUsedInReplaySettings: flag.is_used_in_replay_settings,
      experimentCount: flag.experiment_set,
      surveyCount: flag.surveys,
      earlyAccessFeatureCount: flag.features,
      payloadKeys: sanitizeList(Object.keys(flag.filters?.payloads ?? {})),
      hasHoldout: flag.filters?.holdout !== undefined && flag.filters.holdout !== null,
      hasSuperGroups: (flag.filters?.super_groups?.length ?? 0) > 0,
      groups: flag.filters?.groups ?? [],
      multivariateVariants: flag.filters?.multivariate?.variants ?? [],
    }));
}

export function createPosthogUpstreamFlagListSchema(
  redact: RedactText = redactSensitive
): z.ZodType<{ count: number; results: PosthogFlagProjection[] }> {
  return z.object({
    count: z.number().int().nonnegative(),
    results: z.array(createPosthogUpstreamFlagSchema(redact)),
  });
}

/** Stateless defaults: module-level schemas never retain cross-request redaction entries. */
export const PosthogUpstreamFlagSchema = createPosthogUpstreamFlagSchema();
export const PosthogUpstreamFlagListSchema = createPosthogUpstreamFlagListSchema();

/** Matches only the fields that survive projection, so redacted/dropped data is never probed. */
export function matchesProjectedFlagSearch(flag: PosthogFlagProjection, search: string): boolean {
  const needle = search.toLowerCase();
  return (
    flag.key.toLowerCase().includes(needle) ||
    (flag.name !== null && flag.name.toLowerCase().includes(needle)) ||
    flag.tags.some(tag => tag.toLowerCase().includes(needle))
  );
}

/** `reason` is free text and is deliberately not declared, so it is dropped. */
export const PosthogUpstreamFlagStatusSchema = z
  .object({
    status: z.string(),
    rollout: z
      .object({
        effectively_full_rollout: Flag,
        has_targeting_conditions: Flag,
        is_multivariate: Flag,
        max_rollout_percentage: NullableNumber,
      })
      .nullish(),
  })
  .transform((value): PosthogFlagStatusProjection => ({
    status: normalizePosthogStatus(value.status),
    rollout:
      value.rollout === null || value.rollout === undefined
        ? null
        : {
            effectivelyFullRollout: value.rollout.effectively_full_rollout,
            hasTargetingConditions: value.rollout.has_targeting_conditions,
            isMultivariate: value.rollout.is_multivariate,
            maxRolloutPercentage: value.rollout.max_rollout_percentage,
          },
  }));

export const PosthogUpstreamDependentsSchema = z.array(
  z
    .object({
      id: z.number().int(),
      key: z.string(),
      // A dependent without an explicit `active` is reported active: the conservative answer for
      // a caller deciding whether a flag is safe to graduate.
      active: z
        .boolean()
        .nullish()
        .transform(value => value ?? true),
    })
    .transform((dependent): PosthogDependentFlagProjection => ({
      id: dependent.id,
      key: dependent.key,
      active: dependent.active,
    }))
);

export const PosthogUpstreamScheduledChangesSchema = z
  .object({
    results: z.array(
      z
        .object({
          id: z.number().int(),
          scheduled_at: NullableText,
          executed_at: NullableText,
          is_recurring: Flag,
          end_date: NullableText,
        })
        .transform((change): PosthogScheduledChangeProjection => ({
          id: change.id,
          scheduledAt: change.scheduled_at,
          executedAt: change.executed_at,
          isRecurring: change.is_recurring,
          endDate: change.end_date,
        }))
    ),
  })
  .transform(value => value.results);
