import {
  CODE_REVIEW_PLATFORM_CAPABILITIES,
  createCodeReviewConfigDefaults,
  type CodeReviewPlatform,
  type GateThreshold,
  type RepositoryExcludedBaseBranchesInput,
  type ReviewStyle,
  type CodeReviewStoredConfig,
} from '@kilocode/app-shared/code-review';
import {
  type CodeReviewAgentConfig,
  type ManuallyAddedRepository,
} from '@/lib/agent-config/core/types';
import type {
  CodeReviewCouncilConfig,
  StoredCodeReviewSandboxAllocation,
} from '@kilocode/db/schema-types';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { getCodeReviewActionRequiredState } from '@/lib/code-reviews/action-required';
import {
  repositoryExcludedBaseBranchesFromStored,
  type BranchExclusionWriteFields,
} from '@/lib/code-reviews/core/branch-exclusion-config';
import { getReviewMemoryEnabledFromConfig } from '@/lib/code-reviews/review-memory/settings';

type ReviewConfigScope = 'personal' | 'organization';
type RepositoryIdForScope<TScope extends ReviewConfigScope> = TScope extends 'personal'
  ? number
  : number | string;

type RepositoryModelOverrideWire<TScope extends ReviewConfigScope> = {
  repositoryId: RepositoryIdForScope<TScope>;
  repoFullName: string;
  modelSlug: string;
  thinkingEffort: string | null;
};

type ReviewConfigActionRequired = ReturnType<typeof getCodeReviewActionRequiredState>;

type ReviewConfigRow = {
  is_enabled: boolean;
  config: unknown;
  runtime_state?: Record<string, unknown> | null;
};

export type ReviewConfigWire<TScope extends ReviewConfigScope> = {
  isEnabled: boolean;
  reviewStyle: ReviewStyle;
  focusAreas: string[];
  customInstructions: string | null;
  modelSlug: string;
  thinkingEffort: string | null;
  gateThreshold: GateThreshold;
  repositorySelectionMode: 'all' | 'selected';
  selectedRepositoryIds: RepositoryIdForScope<TScope>[];
  manuallyAddedRepositories: ManuallyAddedRepository[];
  repositoryModelOverrides: RepositoryModelOverrideWire<TScope>[];
  excludedBaseBranches: string[];
  repositoryExcludedBaseBranches: RepositoryExcludedBaseBranchesInput[];
  disableReviewMd: boolean;
  reviewGuidelineSourceRepositories: string[];
  skipBotPullRequests: boolean;
  autoResolveFixedThreads: boolean;
  council: CodeReviewCouncilConfig | null;
  councilEnabledRepositoryIds: (number | string)[];
  reviewMemoryEnabled: boolean;
  sandboxAllocation: TScope extends 'personal' ? null : StoredCodeReviewSandboxAllocation | null;
  actionRequired: ReviewConfigActionRequired;
};

// Repository IDs are numeric except for organization Bitbucket, which uses UUID strings.
function matchesRepositoryId(
  scope: ReviewConfigScope,
  platform: CodeReviewPlatform,
  repositoryId: number | string
): boolean {
  const expectsString = scope === 'organization' && platform === PLATFORM.BITBUCKET;
  return typeof repositoryId === (expectsString ? 'string' : 'number');
}

function normalizeStoredReviewConfig<TScope extends ReviewConfigScope>(
  platform: CodeReviewPlatform,
  scope: TScope,
  config: ReviewConfigRow
): Omit<ReviewConfigWire<TScope>, 'isEnabled' | 'actionRequired'> {
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const isOrganization = scope === 'organization';
  const isBitbucket = platform === PLATFORM.BITBUCKET;
  const defaults =
    createCodeReviewConfigDefaults<RepositoryIdForScope<TScope>>(PRIMARY_DEFAULT_MODEL);
  const cfg = config.config as CodeReviewAgentConfig;

  const selectedRepositoryIds = (cfg.selected_repository_ids ?? []).filter(repositoryId =>
    matchesRepositoryId(scope, platform, repositoryId)
  ) as RepositoryIdForScope<TScope>[];

  const repositoryModelOverrides = (cfg.repository_model_overrides ?? [])
    .filter(override => matchesRepositoryId(scope, platform, override.repository_id))
    .map(override => ({
      repositoryId: override.repository_id as RepositoryIdForScope<TScope>,
      repoFullName: override.repo_full_name,
      modelSlug: override.model_slug,
      thinkingEffort: override.thinking_effort ?? null,
    })) as RepositoryModelOverrideWire<TScope>[];

  return {
    reviewStyle: cfg.review_style || defaults.reviewStyle,
    focusAreas: cfg.focus_areas || defaults.focusAreas,
    customInstructions: cfg.custom_instructions || defaults.customInstructions,
    modelSlug: cfg.model_slug || defaults.modelSlug,
    thinkingEffort: cfg.thinking_effort ?? defaults.thinkingEffort,
    gateThreshold: capabilities.gateRow
      ? (cfg.gate_threshold ?? defaults.gateThreshold)
      : defaults.gateThreshold,
    repositorySelectionMode: capabilities.selectionModePicker
      ? cfg.repository_selection_mode || 'all'
      : 'selected',
    selectedRepositoryIds,
    manuallyAddedRepositories: isBitbucket ? [] : cfg.manually_added_repositories || [],
    repositoryModelOverrides,
    excludedBaseBranches: cfg.excluded_base_branches ?? defaults.excludedBaseBranches,
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesFromStored(
      cfg.repository_excluded_base_branches
    ),
    disableReviewMd: capabilities.reviewMd
      ? (cfg.disable_review_md ?? defaults.disableReviewMd)
      : defaults.disableReviewMd,
    reviewGuidelineSourceRepositories:
      cfg.review_guideline_source_repositories ?? defaults.reviewGuidelineSourceRepositories,
    skipBotPullRequests: capabilities.skipBotPullRequests
      ? (cfg.skip_bot_pull_requests ?? defaults.skipBotPullRequests)
      : defaults.skipBotPullRequests,
    autoResolveFixedThreads: isBitbucket
      ? false
      : typeof cfg.auto_resolve_fixed_threads === 'boolean'
        ? cfg.auto_resolve_fixed_threads
        : defaults.autoResolveFixedThreads,
    council: capabilities.council ? (cfg.council ?? null) : null,
    councilEnabledRepositoryIds: capabilities.council
      ? (cfg.council_enabled_repository_ids ?? [])
      : [],
    reviewMemoryEnabled: isBitbucket ? false : getReviewMemoryEnabledFromConfig(config.config),
    sandboxAllocation: isOrganization
      ? (cfg.sandbox_allocation ?? defaults.sandboxAllocation)
      : null,
  } as Omit<ReviewConfigWire<TScope>, 'isEnabled' | 'actionRequired'>;
}

export function buildDefaultReviewConfig<TScope extends ReviewConfigScope>(
  platform: CodeReviewPlatform,
  _scope: TScope
): ReviewConfigWire<TScope> {
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  return {
    isEnabled: false,
    ...createCodeReviewConfigDefaults<RepositoryIdForScope<TScope>>(PRIMARY_DEFAULT_MODEL),
    repositorySelectionMode: capabilities.selectionModePicker ? 'all' : 'selected',
    manuallyAddedRepositories: [],
    council: null,
    councilEnabledRepositoryIds: [],
    reviewMemoryEnabled: false,
    actionRequired: null,
  } as ReviewConfigWire<TScope>;
}

export function mapStoredReviewConfig<TScope extends ReviewConfigScope>(
  platform: CodeReviewPlatform,
  scope: TScope,
  config: ReviewConfigRow
): ReviewConfigWire<TScope> {
  return {
    isEnabled: config.is_enabled,
    ...normalizeStoredReviewConfig(platform, scope, config),
    actionRequired: getCodeReviewActionRequiredState(config),
  } as ReviewConfigWire<TScope>;
}

export function buildStoredReviewConfigSnapshot(input: {
  platform: CodeReviewPlatform;
  scope: ReviewConfigScope;
  cfg: Partial<CodeReviewAgentConfig>;
}): CodeReviewStoredConfig {
  const { platform, scope, cfg } = input;
  const normalized = normalizeStoredReviewConfig(platform, scope, {
    is_enabled: false,
    config: cfg,
  });

  const snapshot: CodeReviewStoredConfig = {
    reviewStyle: normalized.reviewStyle,
    focusAreas: normalized.focusAreas,
    customInstructions: normalized.customInstructions,
    modelSlug: normalized.modelSlug,
    thinkingEffort: normalized.thinkingEffort,
    gateThreshold: normalized.gateThreshold,
    repositorySelectionMode: normalized.repositorySelectionMode,
    selectedRepositoryIds: normalized.selectedRepositoryIds,
    repositoryModelOverrides: normalized.repositoryModelOverrides,
    excludedBaseBranches: normalized.excludedBaseBranches,
    repositoryExcludedBaseBranches: normalized.repositoryExcludedBaseBranches,
    disableReviewMd: normalized.disableReviewMd,
    reviewGuidelineSourceRepositories: normalized.reviewGuidelineSourceRepositories,
    skipBotPullRequests: normalized.skipBotPullRequests,
    autoResolveFixedThreads: normalized.autoResolveFixedThreads,
    manuallyAddedRepositories: normalized.manuallyAddedRepositories,
  };

  if (scope === 'organization') {
    snapshot.council = normalized.council;
    snapshot.councilEnabledRepositoryIds = normalized.councilEnabledRepositoryIds;
    snapshot.sandboxAllocation = normalized.sandboxAllocation;
  }

  return snapshot;
}

export type StoredReviewConfigSource = Partial<CodeReviewStoredConfig>;
/**
 * Mirrors `configForAtomicUpdate`'s repository-selection preservation so callers
 * can validate the config an upsert will actually persist. When the upsert
 * preserves selection, the stored row's selection keys win over the partial
 * snapshot built from a filtered read (for example legacy GitLab string IDs).
 */
export function applyPreservedReviewSelection<TConfig extends object>(input: {
  platform: CodeReviewPlatform;
  config: TConfig;
  previousConfig: unknown;
}): TConfig {
  const previous = input.previousConfig;
  if (typeof previous !== 'object' || previous === null || Array.isArray(previous)) {
    return input.config;
  }
  const previousRecord = previous as Record<string, unknown>;
  const preservedKeys: readonly string[] =
    input.platform === PLATFORM.GITLAB || input.platform === PLATFORM.BITBUCKET
      ? ['selected_repository_ids', 'manually_added_repositories']
      : ['repository_selection_mode', 'selected_repository_ids', 'manually_added_repositories'];
  const next: Record<string, unknown> = { ...(input.config as Record<string, unknown>) };
  for (const key of preservedKeys) {
    if (Object.prototype.hasOwnProperty.call(previousRecord, key)) {
      next[key] = previousRecord[key];
    } else {
      delete next[key];
    }
  }
  return next as TConfig;
}

// Wire/merged-to-JSONB builder shared by all Code Reviewer save and patch mutations.
export function buildStoredReviewConfig(
  input: StoredReviewConfigSource & {
    platform: CodeReviewPlatform;
    scope: ReviewConfigScope;
    exclusionFields: BranchExclusionWriteFields;
  }
): CodeReviewAgentConfig {
  const { platform, scope } = input;
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const isOrganization = scope === 'organization';
  const isBitbucket = platform === PLATFORM.BITBUCKET;
  const defaults = createCodeReviewConfigDefaults(PRIMARY_DEFAULT_MODEL);

  const repositoryModelOverrides = (input.repositoryModelOverrides ?? [])
    .filter(override => matchesRepositoryId(scope, platform, override.repositoryId))
    .map(override => ({
      repository_id: override.repositoryId,
      repo_full_name: override.repoFullName,
      model_slug: override.modelSlug,
      thinking_effort: override.thinkingEffort ?? null,
    }));

  const config: CodeReviewAgentConfig = {
    review_style: input.reviewStyle ?? defaults.reviewStyle,
    focus_areas: input.focusAreas ?? defaults.focusAreas,
    custom_instructions: input.customInstructions || defaults.customInstructions,
    model_slug: input.modelSlug || defaults.modelSlug,
    thinking_effort: input.thinkingEffort ?? defaults.thinkingEffort,
    gate_threshold: capabilities.gateRow
      ? (input.gateThreshold ?? defaults.gateThreshold)
      : defaults.gateThreshold,
    repository_selection_mode: capabilities.selectionModePicker
      ? (input.repositorySelectionMode ?? 'all')
      : 'selected',
    selected_repository_ids: (input.selectedRepositoryIds ?? []).filter(repositoryId =>
      matchesRepositoryId(scope, platform, repositoryId)
    ),
    manually_added_repositories: isBitbucket ? [] : (input.manuallyAddedRepositories ?? []),
    repository_model_overrides: repositoryModelOverrides,
    ...input.exclusionFields,
    disable_review_md: capabilities.reviewMd
      ? (input.disableReviewMd ?? defaults.disableReviewMd)
      : defaults.disableReviewMd,
    review_guideline_source_repositories:
      input.reviewGuidelineSourceRepositories ?? defaults.reviewGuidelineSourceRepositories,
    skip_bot_pull_requests: capabilities.skipBotPullRequests
      ? (input.skipBotPullRequests ?? defaults.skipBotPullRequests)
      : defaults.skipBotPullRequests,
    ...(input.autoResolveFixedThreads !== undefined
      ? {
          auto_resolve_fixed_threads: isBitbucket ? false : input.autoResolveFixedThreads,
        }
      : {}),
    review_memory_enabled: false,
    review_analytics_enabled: false,
  };

  if (isOrganization) {
    config.council = capabilities.council
      ? ((input.council as CodeReviewCouncilConfig | null | undefined) ?? undefined)
      : undefined;
    config.council_enabled_repository_ids = capabilities.council
      ? [...(input.councilEnabledRepositoryIds ?? [])]
      : [];
    if (input.sandboxAllocation !== undefined) {
      config.sandbox_allocation =
        input.sandboxAllocation as StoredCodeReviewSandboxAllocation | null;
    }
  }

  return config;
}
