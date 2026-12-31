import * as z from 'zod';

import type { GateThreshold, ReviewStyle } from './enums';

/**
 * Bound on the optional one-off instructions of a manual review. The web route
 * validates the start request against it
 * (`ManualCodeReviewJobInputSchema.instructions`), and both clients cap their
 * own field at the same number, so a draft the form accepts is a draft the
 * route accepts. One constant instead of three copies: an over-limit note used
 * to reach the route and come back as its generic "can't be reviewed" answer.
 */
export const MANUAL_REVIEW_INSTRUCTIONS_MAX_LENGTH = 4_000;

// A source branch name excluded from automatic reviews. Trim surrounding whitespace, then
// reject remaining whitespace and Unicode control characters. Matching is exact and case-sensitive.
export const ExcludedBaseBranchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(value => !/\s/.test(value), 'Use a branch name with no whitespace')
  .refine(value => !/\p{Cc}/u.test(value), 'Use a branch name with no control characters');

// Bound each list so a caller cannot grow the JSONB config unbounded. The per-repository list is
// larger because it covers every repository the owner configures.
export const MAX_EXCLUDED_BASE_BRANCHES = 100;
export const MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY = 100;
export const MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES = 1_000;

// Wire shape of a per-repository model override. Mirrors the tRPC input/output
// contract (camelCase); the persisted snake_case shape lives in
// RepositoryModelOverrideSchema in @kilocode/db/schema-types.
export type RepositoryModelOverrideInput = {
  repositoryId: number | string;
  repoFullName: string;
  modelSlug: string;
  // Optional to mirror the tRPC input contract (RepositoryModelOverrideInputSchema
  // marks thinkingEffort `.nullable().optional()`); an omitted value means "no
  // override effort". Read sites already coalesce with `?? null` when persisting.
  thinkingEffort?: string | null;
};

// Wire shape of a manually-added repository (GitLab pagination workaround).
// Mirrors the tRPC input contract; the persisted snake_case shape lives in
// ManuallyAddedRepositorySchema in @kilocode/db/schema-types.
export type ManuallyAddedRepositoryInput = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
};

// Wire shape of a per-repository source-branch exclusion. Mirrors the tRPC
// input/output contract (camelCase); the persisted snake_case shape lives in
// RepositoryExcludedBaseBranchesSchema in @kilocode/db/schema-types.
export type RepositoryExcludedBaseBranchesInput = {
  repositoryId: number | string;
  repoFullName: string;
  branches: string[];
};

/**
 * Providers whose Code Reviewer can resolve its own review threads with the
 * integration credential this repository already uses to publish comments.
 * Bitbucket Cloud is excluded on purpose: workspace access tokens are not tied
 * to a user account, so the provider gives Kilo no immutable author identity to
 * prove a comment is its own. Settings surfaces MUST offer the toggle only for a
 * listed platform.
 */
export const AUTO_RESOLVE_FIXED_THREADS_PLATFORMS = ['github', 'gitlab'] as const;

export type AutoResolveFixedThreadsPlatform = (typeof AUTO_RESOLVE_FIXED_THREADS_PLATFORMS)[number];

export function supportsAutoResolveFixedThreads(
  platform: string
): platform is AutoResolveFixedThreadsPlatform {
  return (AUTO_RESOLVE_FIXED_THREADS_PLATFORMS as readonly string[]).includes(platform);
}

// Wire shape of the Code Reviewer council config. Its keys are snake_case,
// matching the route input and the persisted shape
// (CodeReviewCouncilConfigSchema in @kilocode/db/schema-types). Kept loose on
// purpose — callers zod-validate against the canonical schema at the route
// boundary, and this helper only needs to know it's an opaque object that
// should be preserved verbatim when the patch doesn't carry it.
export type CodeReviewCouncilConfigInput = {
  enabled?: boolean;
  aggregation_strategy?: 'majority' | 'unanimous' | 'advisory';
  specialists: Array<{
    id: string;
    role: string;
    name: string;
    enabled: boolean;
    required: boolean;
    lens: string;
    model_slug?: string;
    thinking_effort?: string | null;
  }>;
  /** Label gate for automated reviews; absent/empty means every eligible PR runs council. */
  required_labels?: string[];
};

// Mobile/personal-org save patch. All keys are optional; omission preserves the
// stored value. The PATCH route handlers spread this into the saved payload, so
// it MUST NOT carry org-only field-merge fields (manuallyAddedRepositories,
// council, councilEnabledRepositoryIds) that the strict saveReviewConfig schemas
// do not accept.
export type CodeReviewConfigPatch = Partial<{
  reviewStyle: ReviewStyle;
  focusAreas: string[];
  customInstructions: string;
  modelSlug: string;
  thinkingEffort: string | null;
  gateThreshold: GateThreshold;
  repositorySelectionMode: 'all' | 'selected';
  selectedRepositoryIds: (number | string)[];
  repositoryModelOverrides: RepositoryModelOverrideInput[];
  /** Source branches excluded from automatic reviews, owner-wide on this platform. The key is legacy. */
  excludedBaseBranches: string[];
  /** Source branches excluded from automatic reviews, per repository. The key is legacy. */
  repositoryExcludedBaseBranches: RepositoryExcludedBaseBranchesInput[];
  disableReviewMd: boolean;
  reviewGuidelineSourceRepositories: string[];
  /** GitHub only: skip automated reviews of PRs opened by bot accounts. */
  skipBotPullRequests: boolean;
  /**
   * Default-off: resolve Kilo's own review threads when a later automatic review
   * confirms the finding is fixed. Offered only where the provider can resolve
   * threads with Kilo's own integration credential.
   */
  autoResolveFixedThreads: boolean;
}>;

// Field-merge PATCH surface. Extends the save patch with the org-only fields
// that the PATCH procedures preserve but the strict saveReviewConfig schemas do
// not accept. Used by applyCodeReviewConfigPatch and the two PATCH route handlers.
export type CodeReviewFieldMergePatch = CodeReviewConfigPatch &
  Partial<{
    manuallyAddedRepositories: ManuallyAddedRepositoryInput[];
    council: CodeReviewCouncilConfigInput | null;
    councilEnabledRepositoryIds: (number | string)[];
    /**
     * Organization only: the Cloud Agent compute allocation this platform's
     * reviews run on. `null` means the dedicated Kilo review container. The
     * canonical key list lives in `CodeReviewAgentConfigSchema`.
     */
    sandboxAllocation: string | null;
  }>;

// Snapshot of a stored Code Reviewer config in camelCase, suitable as the
// `stored` argument to `applyCodeReviewConfigPatch`. Every field is optional
// because callers may have a subset (e.g. personal configs never carry
// `council`); the helper preserves whatever is supplied.
export type CodeReviewStoredConfig = Omit<CodeReviewFieldMergePatch, 'customInstructions'> & {
  customInstructions?: string | null;
};

export type CodeReviewConfigDefaults<TRepositoryId extends number | string = number | string> = {
  reviewStyle: ReviewStyle;
  focusAreas: string[];
  customInstructions: string | null;
  modelSlug: string;
  thinkingEffort: string | null;
  gateThreshold: GateThreshold;
  selectedRepositoryIds: TRepositoryId[];
  repositoryModelOverrides: Array<{
    repositoryId: TRepositoryId;
    repoFullName: string;
    modelSlug: string;
    thinkingEffort: string | null;
  }>;
  excludedBaseBranches: string[];
  repositoryExcludedBaseBranches: RepositoryExcludedBaseBranchesInput[];
  disableReviewMd: boolean;
  reviewGuidelineSourceRepositories: string[];
  skipBotPullRequests: boolean;
  autoResolveFixedThreads: boolean;
  sandboxAllocation: null;
};

/**
 * Canonical camelCase defaults for a Code Reviewer configuration. Both the
 * settings forms and the tRPC wire mapper consume these values so their
 * defaults cannot drift. Every call returns fresh arrays.
 */
export function createCodeReviewConfigDefaults<
  TRepositoryId extends number | string = number | string,
>(modelSlug: string): CodeReviewConfigDefaults<TRepositoryId> {
  return {
    reviewStyle: 'balanced',
    focusAreas: [],
    customInstructions: null,
    modelSlug,
    thinkingEffort: null,
    gateThreshold: 'off',
    selectedRepositoryIds: [],
    repositoryModelOverrides: [],
    excludedBaseBranches: [],
    repositoryExcludedBaseBranches: [],
    disableReviewMd: true,
    reviewGuidelineSourceRepositories: [],
    skipBotPullRequests: true,
    autoResolveFixedThreads: false,
    sandboxAllocation: null,
  };
}

function assignStoredField<K extends keyof CodeReviewStoredConfig>(
  target: CodeReviewStoredConfig,
  key: K,
  value: CodeReviewStoredConfig[K]
): void {
  target[key] = value;
}

// Field-merge helper for the PATCH endpoints (`personalReviewAgent.patchReviewConfig`
// and `organizations.reviewAgent.patchReviewConfig`). Returns a new object
// containing every field of `stored` plus any field explicitly set in `patch`
// (where "set" means `hasOwnProperty` AND value is not `undefined` — `null` is
// a real "clear" value, e.g. `council: null` disables council).
//
// Does not mutate either argument. Keys present on `patch` are copied via a
// shallow assignment, so complex values (arrays, council objects) are
// referenced, not cloned — callers that mutate the returned override arrays
// in place would observe the change on `patch.repositoryModelOverrides` too.
// In practice the route handler passes the result straight to upsert without
// further mutation, so this is fine and matches the spec's "smallest boring
// implementation" rule.
export function applyCodeReviewConfigPatch(
  stored: CodeReviewStoredConfig,
  patch: CodeReviewFieldMergePatch
): CodeReviewStoredConfig {
  const merged: CodeReviewStoredConfig = { ...stored };
  for (const key of Object.keys(patch) as Array<keyof CodeReviewStoredConfig>) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const value: CodeReviewStoredConfig[typeof key] = patch[key];
      if (value !== undefined) {
        assignStoredField(merged, key, value);
      }
    }
  }
  return merged;
}
