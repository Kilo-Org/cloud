import {
  CODE_REVIEW_PLATFORM_CAPABILITIES,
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
import { repositoryExcludedBaseBranchesFromStored } from '@/lib/code-reviews/core/branch-exclusion-config';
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

export function buildDefaultReviewConfig<TScope extends ReviewConfigScope>(
  platform: CodeReviewPlatform,
  _scope: TScope
): ReviewConfigWire<TScope> {
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  return {
    isEnabled: false,
    reviewStyle: 'balanced',
    focusAreas: [],
    customInstructions: null,
    modelSlug: PRIMARY_DEFAULT_MODEL,
    thinkingEffort: null,
    gateThreshold: 'off',
    repositorySelectionMode: capabilities.selectionModePicker ? 'all' : 'selected',
    selectedRepositoryIds: [],
    manuallyAddedRepositories: [],
    repositoryModelOverrides: [],
    excludedBaseBranches: [],
    repositoryExcludedBaseBranches: [],
    council: null,
    councilEnabledRepositoryIds: [],
    disableReviewMd: true,
    reviewGuidelineSourceRepositories: [],
    skipBotPullRequests: true,
    autoResolveFixedThreads: false,
    reviewMemoryEnabled: false,
    sandboxAllocation: null,
    actionRequired: null,
  } as ReviewConfigWire<TScope>;
}

export function mapStoredReviewConfig<TScope extends ReviewConfigScope>(
  platform: CodeReviewPlatform,
  scope: TScope,
  config: ReviewConfigRow
): ReviewConfigWire<TScope> {
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const isPersonal = scope === 'personal';
  const isBitbucket = platform === PLATFORM.BITBUCKET;
  const cfg = config.config as CodeReviewAgentConfig;
  const rawSelectedRepositoryIds = cfg.selected_repository_ids ?? [];
  const rawOverrides = cfg.repository_model_overrides ?? [];

  const selectedRepositoryIds = isPersonal
    ? rawSelectedRepositoryIds.filter(
        (repositoryId): repositoryId is number => typeof repositoryId === 'number'
      )
    : isBitbucket
      ? rawSelectedRepositoryIds.filter(
          (repositoryId): repositoryId is string => typeof repositoryId === 'string'
        )
      : rawSelectedRepositoryIds.filter(
          (repositoryId): repositoryId is number => typeof repositoryId === 'number'
        );

  const repositoryModelOverrides = (
    isPersonal
      ? rawOverrides.filter(
          (override): override is typeof override & { repository_id: number } =>
            typeof override.repository_id === 'number'
        )
      : isBitbucket
        ? rawOverrides.filter(
            (override): override is typeof override & { repository_id: string } =>
              typeof override.repository_id === 'string'
          )
        : rawOverrides.filter(
            (override): override is typeof override & { repository_id: number } =>
              typeof override.repository_id === 'number'
          )
  ).map(override => ({
    repositoryId: override.repository_id,
    repoFullName: override.repo_full_name,
    modelSlug: override.model_slug,
    thinkingEffort: override.thinking_effort ?? null,
  }));

  const clampsBitbucket = !isPersonal && isBitbucket;
  return {
    isEnabled: config.is_enabled,
    reviewStyle: cfg.review_style || 'balanced',
    focusAreas: cfg.focus_areas || [],
    customInstructions: cfg.custom_instructions || null,
    modelSlug: cfg.model_slug || PRIMARY_DEFAULT_MODEL,
    thinkingEffort: cfg.thinking_effort ?? null,
    gateThreshold: capabilities.gateRow ? (cfg.gate_threshold ?? 'off') : 'off',
    repositorySelectionMode: capabilities.selectionModePicker
      ? cfg.repository_selection_mode || 'all'
      : 'selected',
    selectedRepositoryIds,
    manuallyAddedRepositories: clampsBitbucket ? [] : cfg.manually_added_repositories || [],
    repositoryModelOverrides,
    excludedBaseBranches: cfg.excluded_base_branches ?? [],
    repositoryExcludedBaseBranches: repositoryExcludedBaseBranchesFromStored(
      cfg.repository_excluded_base_branches
    ),
    disableReviewMd: capabilities.reviewMd ? (cfg.disable_review_md ?? true) : true,
    reviewGuidelineSourceRepositories: cfg.review_guideline_source_repositories ?? [],
    skipBotPullRequests: cfg.skip_bot_pull_requests ?? true,
    autoResolveFixedThreads: clampsBitbucket
      ? false
      : typeof cfg.auto_resolve_fixed_threads === 'boolean'
        ? cfg.auto_resolve_fixed_threads
        : false,
    council: cfg.council ?? null,
    councilEnabledRepositoryIds: cfg.council_enabled_repository_ids ?? [],
    reviewMemoryEnabled: clampsBitbucket ? false : getReviewMemoryEnabledFromConfig(config.config),
    sandboxAllocation: isPersonal ? null : (cfg.sandbox_allocation ?? null),
    actionRequired: getCodeReviewActionRequiredState(config),
  } as ReviewConfigWire<TScope>;
}

export function buildStoredReviewConfigSnapshot(input: {
  platform: CodeReviewPlatform;
  scope: ReviewConfigScope;
  cfg: Partial<CodeReviewAgentConfig>;
}): CodeReviewStoredConfig {
  const { platform, scope, cfg } = input;
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const isOrganization = scope === 'organization';
  const isBitbucket = platform === PLATFORM.BITBUCKET;

  const snapshot: CodeReviewStoredConfig = {
    reviewStyle: cfg.review_style || 'balanced',
    focusAreas: cfg.focus_areas || [],
    customInstructions: cfg.custom_instructions ?? null,
    modelSlug: cfg.model_slug || PRIMARY_DEFAULT_MODEL,
    thinkingEffort: cfg.thinking_effort ?? null,
    gateThreshold: isOrganization && !capabilities.gateRow ? 'off' : (cfg.gate_threshold ?? 'off'),
    repositorySelectionMode:
      isOrganization && !capabilities.selectionModePicker
        ? 'selected'
        : cfg.repository_selection_mode || 'all',
    selectedRepositoryIds: cfg.selected_repository_ids ?? [],
    repositoryModelOverrides: (cfg.repository_model_overrides ?? []).map(override => ({
      repositoryId: override.repository_id,
      repoFullName: override.repo_full_name,
      modelSlug: override.model_slug,
      thinkingEffort: override.thinking_effort ?? null,
    })),
    disableReviewMd:
      isOrganization && !capabilities.reviewMd ? true : (cfg.disable_review_md ?? true),
    reviewGuidelineSourceRepositories: cfg.review_guideline_source_repositories ?? [],
    skipBotPullRequests:
      isOrganization && !capabilities.skipBotPullRequests
        ? true
        : (cfg.skip_bot_pull_requests ?? true),
    autoResolveFixedThreads: cfg.auto_resolve_fixed_threads ?? false,
    manuallyAddedRepositories:
      isOrganization && isBitbucket ? [] : cfg.manually_added_repositories || [],
  };

  if (isOrganization) {
    snapshot.council = capabilities.council
      ? ((cfg.council ?? null) as CodeReviewCouncilConfig | null)
      : null;
    snapshot.councilEnabledRepositoryIds = capabilities.council
      ? (cfg.council_enabled_repository_ids ?? [])
      : [];
    snapshot.sandboxAllocation = cfg.sandbox_allocation ?? null;
  }

  return snapshot;
}
