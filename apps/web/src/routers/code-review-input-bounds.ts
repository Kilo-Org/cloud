import * as z from 'zod';
import { GATE_THRESHOLDS, REVIEW_STYLES } from '@kilocode/app-shared/code-review';
import { ReviewGuidelineSourceRepositoriesSchema } from '@kilocode/db/schema-types';
import { agentVariantSchema } from '@/routers/cloud-agent-next-schemas';
import {
  excludedBaseBranchesInputSchema,
  refineExclusionRepositoryIdsForPlatform,
  repositoryExcludedBaseBranchesInputSchema,
} from '@/lib/code-reviews/core/branch-exclusion-config';

/**
 * Bounds shared by the personal and organization review configuration inputs. Both write the same
 * JSONB config, so one caller must not be able to store more than the other.
 */
export const MAX_SELECTED_REPOSITORIES = 1000;

export const focusAreasField = z.array(z.string().max(200)).max(50);
export const customInstructionsField = z.string().max(50_000);
/** Keep in sync with `RepositoryModelOverrideSchema.model_slug`. */
export const modelSlugField = z.string().max(512);

/** Numeric for GitHub and GitLab, a UUID string for Bitbucket. */
export const organizationRepositoryIdField = z.union([z.number(), z.string().max(100)]);
export const organizationRepositoryIdsField = z
  .array(organizationRepositoryIdField)
  .max(MAX_SELECTED_REPOSITORIES);

export const manuallyAddedRepositoriesField = z
  .array(
    z.object({
      id: z.number(),
      name: z.string().max(511),
      full_name: z.string().max(511),
      private: z.boolean(),
    })
  )
  .max(MAX_SELECTED_REPOSITORIES);

// Bound the overrides array so a caller cannot grow the JSONB config unbounded, and
// reject duplicate entries for the same repo (by id or full name) — dispatch resolves
// via first-match, so duplicates would silently pick one. Mirrors the duplicate
// rejection already applied to Bitbucket selectedRepositoryIds.
export const MAX_REPOSITORY_MODEL_OVERRIDES = 1000;

export function rejectDuplicateRepositoryModelOverrides(
  overrides: ReadonlyArray<{ repositoryId: unknown; repoFullName: string }>,
  ctx: z.RefinementCtx
) {
  const seenIds = new Set<unknown>();
  const seenNames = new Set<string>();
  for (const override of overrides) {
    if (seenIds.has(override.repositoryId) || seenNames.has(override.repoFullName)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Duplicate repository model override for the same repository',
      });
      return;
    }
    seenIds.add(override.repositoryId);
    seenNames.add(override.repoFullName);
  }
}

export function repositoryModelOverrideInputSchema<TRepositoryId extends z.ZodTypeAny>(
  repositoryId: TRepositoryId
) {
  return z.object({
    repositoryId,
    repoFullName: z.string().max(511),
    modelSlug: modelSlugField,
    thinkingEffort: agentVariantSchema.nullable().optional(),
  });
}

export function repositoryModelOverridesField<TRepositoryId extends z.ZodTypeAny>(
  repositoryId: TRepositoryId
) {
  return z
    .array(repositoryModelOverrideInputSchema(repositoryId))
    .max(MAX_REPOSITORY_MODEL_OVERRIDES)
    .superRefine((value, ctx) => {
      rejectDuplicateRepositoryModelOverrides(
        value as unknown as ReadonlyArray<{ repositoryId: unknown; repoFullName: string }>,
        ctx
      );
    })
    .optional();
}

type ExclusionRefinementValue = {
  platform: 'github' | 'gitlab' | 'bitbucket';
  repositoryExcludedBaseBranches?: Array<{ repositoryId: number | string }>;
};

function refinePlatformExclusions(value: unknown, ctx: z.RefinementCtx) {
  const config = value as ExclusionRefinementValue;
  refineExclusionRepositoryIdsForPlatform(
    config.platform,
    config.repositoryExcludedBaseBranches,
    ctx
  );
}

function keysOfShape<TShape extends z.ZodRawShape>(shape: TShape): Array<keyof TShape> {
  return Object.keys(shape) as Array<keyof TShape>;
}

function shapeWithoutReservedKeys<TShape extends z.ZodRawShape, TReserved extends string>(
  shape: TShape,
  reservedKeys: ReadonlySet<TReserved>
): Omit<TShape, Extract<keyof TShape, TReserved>> {
  return Object.fromEntries(
    Object.entries(shape).filter(([key]) => !reservedKeys.has(key as TReserved))
  ) as Omit<TShape, Extract<keyof TShape, TReserved>>;
}

type ReviewConfigInputOptions<
  TPlatform extends z.ZodTypeAny,
  TSelectedRepositoryIds extends z.ZodTypeAny,
  TRepositoryId extends z.ZodTypeAny,
  TSandboxAllocation extends z.ZodTypeAny,
  TExtraShape extends z.ZodRawShape,
  TLeadingShape extends z.ZodRawShape,
  TTrailingShape extends z.ZodRawShape,
> = {
  platform: TPlatform;
  selectedRepositoryIds: TSelectedRepositoryIds;
  repositoryId: TRepositoryId;
  sandboxAllocation: TSandboxAllocation;
  /**
   * Fields placed before `extraShape` and `platform` (e.g. the organization
   * scope id). Zod keeps object property insertion order in JSON Schema
   * output, so catalog-visible schemas must keep their original field
   * positions.
   */
  leadingShape?: TLeadingShape;
  /** Fields placed before `platform`. Fixed fields take precedence over same-named keys. */
  extraShape?: TExtraShape;
  /**
   * Fields placed after `gateThreshold` and before `sandboxAllocation` (e.g.
   * organization council settings). Fixed fields take precedence over
   * same-named keys.
   */
  trailingShape?: TTrailingShape;
};

export function buildSaveReviewConfigInputSchema<
  TPlatform extends z.ZodTypeAny,
  TSelectedRepositoryIds extends z.ZodTypeAny,
  TRepositoryId extends z.ZodTypeAny,
  TSandboxAllocation extends z.ZodTypeAny,
  TExtraShape extends z.ZodRawShape = {},
  TLeadingShape extends z.ZodRawShape = {},
  TTrailingShape extends z.ZodRawShape = {},
>(
  options: ReviewConfigInputOptions<
    TPlatform,
    TSelectedRepositoryIds,
    TRepositoryId,
    TSandboxAllocation,
    TExtraShape,
    TLeadingShape,
    TTrailingShape
  >
) {
  const leadingShape = (options.leadingShape ?? {}) as TLeadingShape;
  const extraShape = (options.extraShape ?? {}) as TExtraShape;
  const trailingShape = (options.trailingShape ?? {}) as TTrailingShape;
  const preTrailingShape = {
    platform: options.platform,
    reviewStyle: z.enum(REVIEW_STYLES),
    focusAreas: focusAreasField,
    customInstructions: customInstructionsField.optional(),
    modelSlug: modelSlugField,
    thinkingEffort: agentVariantSchema.nullable().optional(),
    repositorySelectionMode: z.enum(['all', 'selected']).optional(),
    selectedRepositoryIds: options.selectedRepositoryIds.optional(),
    manuallyAddedRepositories: manuallyAddedRepositoriesField.optional(),
    repositoryModelOverrides: repositoryModelOverridesField(options.repositoryId),
    excludedBaseBranches: excludedBaseBranchesInputSchema,
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesInputSchema,
    disableReviewMd: z.boolean().optional(),
    reviewGuidelineSourceRepositories: ReviewGuidelineSourceRepositoriesSchema.optional(),
    skipBotPullRequests: z.boolean().optional(),
    // Default off. Offered only on a platform whose adapter can prove ownership.
    autoResolveFixedThreads: z.boolean().optional(),
    gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
  };
  const postTrailingShape = {
    sandboxAllocation: options.sandboxAllocation.nullable().optional(),
    // GitLab-specific: auto-configure webhooks
    autoConfigureWebhooks: z.boolean().optional().default(true),
  };
  const reservedKeys = new Set<keyof typeof preTrailingShape | keyof typeof postTrailingShape>([
    ...keysOfShape(preTrailingShape),
    ...keysOfShape(postTrailingShape),
  ]);
  return z
    .object({
      ...shapeWithoutReservedKeys(leadingShape, reservedKeys),
      ...shapeWithoutReservedKeys(extraShape, reservedKeys),
      ...preTrailingShape,
      ...shapeWithoutReservedKeys(trailingShape, reservedKeys),
      ...postTrailingShape,
    })
    .superRefine((value, ctx) => {
      refinePlatformExclusions(value, ctx);
    });
}

export function buildPatchReviewConfigInputSchema<
  TPlatform extends z.ZodTypeAny,
  TSelectedRepositoryIds extends z.ZodTypeAny,
  TRepositoryId extends z.ZodTypeAny,
  TSelectedRepositoryDeltaId extends z.ZodTypeAny,
  TSandboxAllocation extends z.ZodTypeAny,
  TExtraShape extends z.ZodRawShape = {},
  TLeadingShape extends z.ZodRawShape = {},
  TTrailingShape extends z.ZodRawShape = {},
>(
  options: ReviewConfigInputOptions<
    TPlatform,
    TSelectedRepositoryIds,
    TRepositoryId,
    TSandboxAllocation,
    TExtraShape,
    TLeadingShape,
    TTrailingShape
  > & {
    selectedRepositoryDeltaId: TSelectedRepositoryDeltaId;
  }
) {
  const leadingShape = (options.leadingShape ?? {}) as TLeadingShape;
  const extraShape = (options.extraShape ?? {}) as TExtraShape;
  const trailingShape = (options.trailingShape ?? {}) as TTrailingShape;
  const preTrailingShape = {
    platform: options.platform,
    reviewStyle: z.enum(REVIEW_STYLES).optional(),
    focusAreas: focusAreasField.optional(),
    customInstructions: customInstructionsField.optional(),
    modelSlug: modelSlugField.optional(),
    thinkingEffort: agentVariantSchema.nullable().optional(),
    repositorySelectionMode: z.enum(['all', 'selected']).optional(),
    selectedRepositoryIds: options.selectedRepositoryIds.optional(),
    // Compatibility: selectedRepositoryIds full-array input kept for web save and mobile clients before delta support; remove when web and all shipped mobile clients send deltas.
    selectedRepositoryDelta: z
      .object({
        add: z.array(options.selectedRepositoryDeltaId).max(500),
        remove: z.array(options.selectedRepositoryDeltaId).max(500),
      })
      .optional(),
    manuallyAddedRepositories: manuallyAddedRepositoriesField.optional(),
    repositoryModelOverrides: repositoryModelOverridesField(options.repositoryId),
    excludedBaseBranches: excludedBaseBranchesInputSchema,
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesInputSchema,
    disableReviewMd: z.boolean().optional(),
    reviewGuidelineSourceRepositories: ReviewGuidelineSourceRepositoriesSchema.optional(),
    // GitHub only: skip automated reviews of bot-authored PRs. Omission preserves
    // the stored value (field-merge); mobile exposes this toggle.
    skipBotPullRequests: z.boolean().optional(),
    // Default off. Omission preserves the stored value (field-merge).
    autoResolveFixedThreads: z.boolean().optional(),
    gateThreshold: z.enum(GATE_THRESHOLDS).optional(),
  };
  const postTrailingShape = {
    sandboxAllocation: options.sandboxAllocation.nullable().optional(),
    autoConfigureWebhooks: z.boolean().optional(),
    // Optional enable-state change carried by a patch so the settings form can
    // save edits and enable/disable in one request. Omission preserves the
    // stored enabled state, matching callers that only send config fields.
    isEnabled: z.boolean().optional(),
    // Opt-in partial GitLab enrollment for the same combined save-and-enable path.
    allowPartialEnable: z.boolean().optional(),
  };
  const reservedKeys = new Set<keyof typeof preTrailingShape | keyof typeof postTrailingShape>([
    ...keysOfShape(preTrailingShape),
    ...keysOfShape(postTrailingShape),
  ]);
  return z
    .object({
      ...shapeWithoutReservedKeys(leadingShape, reservedKeys),
      ...shapeWithoutReservedKeys(extraShape, reservedKeys),
      ...preTrailingShape,
      ...shapeWithoutReservedKeys(trailingShape, reservedKeys),
      ...postTrailingShape,
    })
    .superRefine((value, ctx) => {
      refinePlatformExclusions(value, ctx);
    });
}
