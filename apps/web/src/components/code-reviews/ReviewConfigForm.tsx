'use client';

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Checkbox } from '@/components/ui/checkbox';
import { Switch } from '@/components/ui/switch';
import {
  Settings,
  Save,
  RefreshCw,
  Webhook,
  AlertCircle,
  CheckCircle2,
  Copy,
  Check,
  ChevronDown,
  Sparkles,
  Loader2,
} from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { useTRPC } from '@/lib/trpc/utils';
import { getQueryErrorCode, isRetryableQueryError } from '@/lib/trpc/query-error';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import {
  CODE_REVIEW_PLATFORM_CAPABILITIES,
  GATE_THRESHOLDS,
  REVIEW_FOCUS_AREAS,
  REVIEW_STYLES as REVIEW_STYLE_VALUES,
  supportsAutoResolveFixedThreads,
  type GateThreshold,
  type PersonalReviewPlatform,
  type ReviewFocusArea,
  type ReviewStyle,
} from '@kilocode/app-shared/code-review';

import { useRefreshRepositories } from '@/hooks/useRefreshRepositories';
import { useOrganizationModels } from '@/components/cloud-agent/hooks/useOrganizationModels';
import { CouncilSpecialistPicker } from './CouncilSpecialistPicker';
import {
  buildCouncilSpecialists,
  councilSelectionsFromConfig,
  countEnabledSelections,
  defaultCouncilSelections,
  type CouncilSpecialistSelection,
} from '@/lib/code-reviews/core/council-selection';
import type {
  CodeReviewCouncilConfig,
  StoredCodeReviewSandboxAllocation,
} from '@kilocode/db/schema-types';
import {
  COUNCIL_AGGREGATION_STRATEGIES,
  COUNCIL_MAX_REQUIRED_LABELS,
  COUNCIL_REQUIRED_LABEL_MAX_LENGTH,
  DEFAULT_COUNCIL_AGGREGATION_STRATEGY,
  type CouncilAggregationStrategy,
} from '@kilocode/db/schema-types';
import {
  COUNCIL_MIN_SPECIALISTS,
  formatAggregationStrategy,
} from '@kilocode/worker-utils/code-review-council';
import { ModelCombobox } from '@/components/shared/ModelCombobox';
import { cn } from '@/lib/utils';
import { RepositoryMultiSelect } from './RepositoryMultiSelect';
import { ReviewMdConversionDialog } from './ReviewMdConversionDialog';
import { buildSelectableRepositories } from '@/lib/code-reviews/core/selectable-repositories';
import {
  buildRepositoryOverrideCards,
  buildRepositoryOverridePayload,
  mergeRepositoryBranchEntries,
  repositorySelectionChanged,
  withCurrentRepositoryNames,
  type RepositoryModelOverrideValue,
  type RepositoryOverrideCard,
} from './repository-override-cards';
import {
  RepositoryOverrideSection,
  type RepositoryOverrideCardState,
} from './RepositoryOverrideCards';
import { CodeReviewActionRequiredAlert } from './CodeReviewActionRequiredAlert';
import { CodeReviewComputeNotice } from './CodeReviewComputeNotice';
import { CodeReviewComputeField } from './CodeReviewComputeField';
import { parseGuidelineSourceRepositories } from './guideline-source-repositories';
import { GlobalSkipBranchesEditor } from './BranchExclusions';
import { repositoryIdKey, type RepositoryId } from '@/lib/code-reviews/core/repository-id';
import { parseLegacyGitLabProjectId } from '@/lib/code-reviews/core/repository-selection';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import {
  getModelVariants,
  resolveThinkingEffort,
  thinkingEffortLabel,
  type ModelVariantSource,
} from '@/lib/code-reviews/core/model-variants';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';

/** GitHub and GitLab repository IDs are numeric; Bitbucket UUIDs never reach this form. */
type NumericBranchExclusionEntry = {
  repositoryId: number;
  repoFullName: string;
  branches: string[];
};

export type ReviewConfigFormProps = {
  organizationId?: string;
  platform?: PersonalReviewPlatform;
  /** Same gate as the manual council UI: local dev, or an entitled org behind the rollout flag. */
  councilUiEnabled?: boolean;
  /** Local dev, or behind the `code-review-md-conversion` flag: gates the conversion button/dialog. */
  conversionUiEnabled?: boolean;
  /** Organization billing permission. Defaults to editable for personal settings. */
  canManage?: boolean;
  /**
   * Whether the platform integration is connected. Controls whether Save Configuration is the
   * primary action or a secondary action behind the setup CTA.
   */
  integrationConnected?: boolean;
  /**
   * Local development without an installed integration still exposes the primary Save action
   * even when the repository query reports the integration is not installed.
   */
  localCodeReviewDevelopmentEnabled?: boolean;
};

// Labels/descriptions stay web-local; the ids/values themselves are derived
// from the shared arrays (@kilocode/app-shared/code-review) so they can't
// drift from the db schema's review_style/gate_threshold enums or mobile's
// copy. Order matches the original literal arrays exactly.
const FOCUS_AREA_COPY: Record<ReviewFocusArea, { label: string; description: string }> = {
  security: { label: 'Security vulnerabilities', description: 'SQL injection, XSS, etc.' },
  performance: { label: 'Performance issues', description: 'N+1 queries, inefficient loops' },
  bugs: { label: 'Bug detection', description: 'Logic errors, edge cases' },
  style: { label: 'Code style', description: 'Formatting, naming conventions' },
  testing: { label: 'Test coverage', description: 'Missing or inadequate tests' },
  documentation: { label: 'Documentation', description: 'Missing comments, unclear APIs' },
};

export const FOCUS_AREAS = REVIEW_FOCUS_AREAS.map(id => ({ id, ...FOCUS_AREA_COPY[id] }));

const REVIEW_STYLE_COPY: Record<ReviewStyle, { label: string; description: string }> = {
  strict: {
    label: 'Strict',
    description: 'Flag all potential issues, prioritize quality and security',
  },
  balanced: {
    label: 'Balanced',
    description: 'Focus on confidence, balance thoroughness with practicality',
  },
  lenient: {
    label: 'Lenient',
    description: 'Only critical bugs and security issues, be encouraging',
  },
  roast: {
    label: 'Roast',
    description:
      'Brutally honest, technically accurate feedback wrapped in sharp, witty commentary',
  },
};

export const REVIEW_STYLES = REVIEW_STYLE_VALUES.map(value => ({
  value,
  ...REVIEW_STYLE_COPY[value],
}));

const GATE_THRESHOLD_COPY: Record<GateThreshold, string> = {
  off: 'Off',
  all: 'All findings',
  warning: 'Warnings and above',
  critical: 'Critical issues only',
};

export const GATE_THRESHOLD_OPTIONS = GATE_THRESHOLDS.map(value => ({
  value,
  label: GATE_THRESHOLD_COPY[value],
}));

function queryErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function nonRetryableQueryErrorMessage(error: unknown, accessMessage: string): string {
  if (getQueryErrorCode(error) === 'PAYLOAD_TOO_LARGE') {
    return queryErrorMessage(
      error,
      'This integration has more repositories than can be listed here. Limit its repository access and reload the page.'
    );
  }
  return accessMessage;
}

function parseCouncilRequiredLabels(input: string): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const raw of input.split(',')) {
    const label = raw.trim();
    const key = label.toLowerCase();
    if (label && !seen.has(key)) {
      seen.add(key);
      labels.push(label);
    }
  }
  return labels;
}

function comparableGuidelineSources(input: string): string[] {
  const parsed = parseGuidelineSourceRepositories(input);
  return parsed.success
    ? parsed.data
    : input
        .split('\n')
        .map(value => value.trim())
        .filter(Boolean);
}

export type SavedReviewConfigSource = {
  reviewStyle: ReviewStyle;
  focusAreas: readonly string[];
  customInstructions: string | null | undefined;
  modelSlug: string;
  thinkingEffort: string | null | undefined;
  gateThreshold: GateThreshold | null | undefined;
  repositorySelectionMode: 'all' | 'selected' | null | undefined;
  repositoryModelOverrides:
    | ReadonlyArray<{
        repositoryId: string | number;
        repoFullName: string;
        modelSlug: string;
        thinkingEffort: string | null | undefined;
      }>
    | null
    | undefined;
  excludedBaseBranches: readonly string[] | null | undefined;
  repositoryExcludedBaseBranches:
    | ReadonlyArray<{
        repositoryId: string | number;
        repoFullName: string;
        branches: readonly string[];
      }>
    | null
    | undefined;
  council: CodeReviewCouncilConfig | null | undefined;
  councilEnabledRepositoryIds: readonly (string | number)[] | null | undefined;
  disableReviewMd: boolean | null | undefined;
  reviewGuidelineSourceRepositories: readonly string[] | null | undefined;
  skipBotPullRequests: boolean | null | undefined;
  autoResolveFixedThreads: boolean | null | undefined;
  sandboxAllocation: StoredCodeReviewSandboxAllocation | null | undefined;
};

export type NormalizedSavedReviewConfig = {
  reviewStyle: ReviewStyle;
  focusAreas: string[];
  customInstructions: string;
  hasCustomInstructions: boolean;
  selectedModel: string;
  thinkingEffort: string | null;
  gateThreshold: GateThreshold;
  repositorySelectionMode: 'all' | 'selected';
  selectedRepositoryIds: number[];
  repositoryModelOverrides: Map<number, RepositoryModelOverrideValue>;
  excludedBaseBranches: string[];
  repositoryExcludedBaseBranches: NumericBranchExclusionEntry[];
  councilAggregation: CouncilAggregationStrategy;
  councilSelections: Record<string, CouncilSpecialistSelection>;
  councilRequiredLabelsInput: string;
  councilEnabledRepositoryIds: Set<number>;
  useReviewMd: boolean;
  guidelineSourcesInput: string;
  skipBotPullRequests: boolean;
  autoResolveFixedThreads: boolean;
  sandboxAllocation: StoredCodeReviewSandboxAllocation | null;
};

export function normalizeSavedReviewConfig(
  config: SavedReviewConfigSource,
  options: {
    selectionModePicker: boolean;
    selectedRepositoryIds: readonly number[];
    modelOptions: readonly ModelVariantSource[];
    isCatalogLoaded: boolean;
  }
): NormalizedSavedReviewConfig {
  const normalizedThinkingEffort = resolveThinkingEffort({
    thinkingEffort: config.thinkingEffort,
    modelSlug: config.modelSlug,
    modelOptions: options.modelOptions,
    catalogLoaded: options.isCatalogLoaded,
  });
  const loadedCouncil = config.council ?? null;
  const repositoryModelOverrides = new Map<number, RepositoryModelOverrideValue>();
  for (const override of config.repositoryModelOverrides ?? []) {
    if (typeof override.repositoryId === 'number') {
      repositoryModelOverrides.set(override.repositoryId, {
        repoFullName: override.repoFullName,
        modelSlug: override.modelSlug,
        thinkingEffort: override.thinkingEffort ?? null,
      });
    }
  }
  return {
    reviewStyle: config.reviewStyle,
    focusAreas: [...config.focusAreas],
    customInstructions: config.customInstructions || '',
    hasCustomInstructions: Boolean(config.customInstructions?.trim()),
    selectedModel: config.modelSlug,
    thinkingEffort: normalizedThinkingEffort,
    gateThreshold: config.gateThreshold ?? 'off',
    repositorySelectionMode: options.selectionModePicker
      ? (config.repositorySelectionMode ?? 'all')
      : 'selected',
    selectedRepositoryIds: [...options.selectedRepositoryIds],
    repositoryModelOverrides,
    excludedBaseBranches: [...(config.excludedBaseBranches ?? [])],
    repositoryExcludedBaseBranches: (config.repositoryExcludedBaseBranches ?? []).flatMap(entry =>
      typeof entry.repositoryId === 'number'
        ? [
            {
              repositoryId: entry.repositoryId,
              repoFullName: entry.repoFullName,
              branches: [...entry.branches],
            },
          ]
        : []
    ),
    councilAggregation: loadedCouncil?.aggregation_strategy ?? DEFAULT_COUNCIL_AGGREGATION_STRATEGY,
    councilSelections: loadedCouncil
      ? councilSelectionsFromConfig(loadedCouncil)
      : defaultCouncilSelections(),
    councilRequiredLabelsInput: (loadedCouncil?.required_labels ?? []).join(', '),
    councilEnabledRepositoryIds: new Set(
      (config.councilEnabledRepositoryIds ?? []).filter(
        (repositoryId): repositoryId is number => typeof repositoryId === 'number'
      )
    ),
    useReviewMd: !(config.disableReviewMd ?? false),
    guidelineSourcesInput: (config.reviewGuidelineSourceRepositories ?? []).join('\n'),
    skipBotPullRequests: config.skipBotPullRequests ?? true,
    autoResolveFixedThreads: config.autoResolveFixedThreads ?? false,
    sandboxAllocation: config.sandboxAllocation ?? null,
  };
}

export type ReviewCoverageState =
  | 'disconnected'
  | 'loading'
  | 'error'
  | 'partial'
  | 'off'
  | 'empty-selection'
  | 'active';

export type ReviewCoverageStateInput = {
  isEnabled: boolean;
  integrationConnected: boolean | undefined;
  repositoriesIntegrationInstalled: boolean | undefined;
  repositoriesPartial?: boolean;
  repositoriesLoading: boolean;
  repositoriesError: boolean;
  localCodeReviewDevelopmentEnabled: boolean;
  selectionMode: 'all' | 'selected';
  selectedRepositoryIds: readonly number[];
  accessibleRepositoryIds: readonly number[];
};

/**
 * Resolves the one coverage state the settings UI may present. Precedence is strict so cached
 * repository data can never make settings claim automatic reviews are running while the
 * integration is disconnected, repositories are loading, errored, or only partially listed, or
 * the saved scope covers zero accessible repositories.
 */
export function resolveReviewCoverageState(input: ReviewCoverageStateInput): ReviewCoverageState {
  const explicitlyDisconnected =
    input.integrationConnected === false || input.repositoriesIntegrationInstalled === false;
  if (!input.localCodeReviewDevelopmentEnabled && explicitlyDisconnected) {
    return 'disconnected';
  }
  if (input.repositoriesLoading) return 'loading';
  if (input.repositoriesError) return 'error';
  const connected =
    input.localCodeReviewDevelopmentEnabled ||
    input.integrationConnected === true ||
    input.repositoriesIntegrationInstalled === true;
  if (!connected) return 'disconnected';
  if (input.repositoriesPartial) return 'partial';
  if (!input.isEnabled) return 'off';
  if (input.selectionMode === 'selected') {
    const accessibleIds = new Set(input.accessibleRepositoryIds);
    const hasAccessibleSelection = input.selectedRepositoryIds.some(id => accessibleIds.has(id));
    if (!hasAccessibleSelection) return 'empty-selection';
  }
  return 'active';
}

type WebhookSyncSummary = {
  created: number;
  updated: number;
  deleted: number;
  errors: Array<{ projectId: number; error: string; operation: string }>;
};

type SkippedRepository = {
  projectId: number;
  repoFullName: string;
  reason: string;
  webhookCleanupFailed?: boolean;
};

export function ReviewConfigForm({
  organizationId,
  platform = 'github',
  councilUiEnabled = false,
  conversionUiEnabled = false,
  canManage = true,
  integrationConnected,
  localCodeReviewDevelopmentEnabled = false,
}: ReviewConfigFormProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const capabilities = CODE_REVIEW_PLATFORM_CAPABILITIES[platform];
  const isGitLab = platform === 'gitlab';
  const platformLabel = capabilities.label;
  const prLabel = isGitLab ? 'merge requests' : 'pull requests';
  const reviewMdGuideHref = organizationId
    ? `/organizations/${organizationId}/code-reviews/review-md`
    : '/code-reviews/review-md';
  const hydrationContextKey = `${organizationId ?? 'personal'}:${platform}`;
  const configQueryKey = organizationId
    ? trpc.organizations.reviewAgent.getReviewConfig.queryKey({ organizationId, platform })
    : trpc.personalReviewAgent.getReviewConfig.queryKey({ platform });

  const organizationConfigQuery = useQuery({
    ...trpc.organizations.reviewAgent.getReviewConfig.queryOptions({
      organizationId: organizationId ?? '',
      platform,
    }),
    enabled: Boolean(organizationId),
  });
  const personalConfigQuery = useQuery({
    ...trpc.personalReviewAgent.getReviewConfig.queryOptions({ platform }),
    enabled: !organizationId,
  });
  const {
    data: configData,
    isLoading,
    isFetching: isFetchingConfig,
    error: configError,
    isError: isConfigError,
    refetch,
  } = organizationId ? organizationConfigQuery : personalConfigQuery;
  const hasConfigError = !configData && (Boolean(configError) || Boolean(isConfigError));
  type ReviewConfigData = NonNullable<typeof configData>;

  const {
    data: repositoriesData,
    isLoading: isLoadingRepositories,
    isFetching: isFetchingRepositories,
    error: repositoriesError,
    refetch: refetchRepositories,
  } = useQuery({
    ...(organizationId
      ? isGitLab
        ? trpc.organizations.reviewAgent.listGitLabRepositories.queryOptions({
            organizationId,
            forceRefresh: false,
          })
        : trpc.organizations.reviewAgent.listGitHubRepositories.queryOptions({
            organizationId,
            forceRefresh: false,
          })
      : isGitLab
        ? trpc.personalReviewAgent.listGitLabRepositories.queryOptions({
            forceRefresh: false,
          })
        : trpc.personalReviewAgent.listGitHubRepositories.queryOptions({
            forceRefresh: false,
          })),
    enabled: localCodeReviewDevelopmentEnabled || integrationConnected !== false,
  });

  const { refresh: refreshRepositories, isRefreshing: isRefreshingRepos } = useRefreshRepositories({
    getRefreshQueryOptions: useCallback(
      () =>
        organizationId
          ? isGitLab
            ? trpc.organizations.reviewAgent.listGitLabRepositories.queryOptions({
                organizationId,
                forceRefresh: true,
              })
            : trpc.organizations.reviewAgent.listGitHubRepositories.queryOptions({
                organizationId,
                forceRefresh: true,
              })
          : isGitLab
            ? trpc.personalReviewAgent.listGitLabRepositories.queryOptions({
                forceRefresh: true,
              })
            : trpc.personalReviewAgent.listGitHubRepositories.queryOptions({
                forceRefresh: true,
              }),
      [organizationId, trpc, isGitLab]
    ),
    getCacheQueryKey: useCallback(
      () =>
        organizationId
          ? isGitLab
            ? trpc.organizations.reviewAgent.listGitLabRepositories.queryKey({
                organizationId,
                forceRefresh: false,
              })
            : trpc.organizations.reviewAgent.listGitHubRepositories.queryKey({
                organizationId,
                forceRefresh: false,
              })
          : isGitLab
            ? trpc.personalReviewAgent.listGitLabRepositories.queryKey({
                forceRefresh: false,
              })
            : trpc.personalReviewAgent.listGitHubRepositories.queryKey({
                forceRefresh: false,
              }),
      [organizationId, trpc, isGitLab]
    ),
  });

  const { modelOptions, isLoadingModels, isCatalogLoaded } = useOrganizationModels(
    organizationId,
    'shared_services'
  );

  const [isEnabled, setIsEnabled] = useState(false);
  const [reviewStyle, setReviewStyle] = useState<ReviewStyle>('balanced');
  const [focusAreas, setFocusAreas] = useState<string[]>([]);
  const [customInstructions, setCustomInstructions] = useState('');
  // Custom Instructions is deprecated in favour of REVIEW.md. The field is only
  // surfaced to configs that already have something stored in it, and stays
  // visible for the rest of the session even if the user clears it.
  const [showCustomInstructions, setShowCustomInstructions] = useState(false);
  const [conversionDialogOpen, setConversionDialogOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState(PRIMARY_DEFAULT_MODEL);
  const [thinkingEffort, setThinkingEffort] = useState<string | null>(null);
  const [gateThreshold, setGateThreshold] = useState<GateThreshold>('off');
  const [repositorySelectionMode, setRepositorySelectionMode] = useState<'all' | 'selected'>('all');
  const [selectedRepositoryIds, setSelectedRepositoryIds] = useState<number[]>([]);
  const [repositoryModelOverrides, setRepositoryModelOverrides] = useState<
    Map<number, RepositoryModelOverrideValue>
  >(new Map());
  // Repositories added under "Per-repository overrides" in this session. They are
  // not saved until they carry an override, a skip branch or a council opt-in.
  const [draftRepositories, setDraftRepositories] = useState<
    Map<string, { id: number; full_name: string }>
  >(new Map());
  const [excludedBaseBranches, setExcludedBaseBranches] = useState<string[]>([]);
  const [repositoryExcludedBaseBranches, setRepositoryExcludedBaseBranches] = useState<
    NumericBranchExclusionEntry[]
  >([]);
  // Org-level council config (shared by every council-enabled repo) + per-repo opt-in set.
  // Council is "on" when at least one repo opts in — there is no separate global toggle.
  const [councilAggregation, setCouncilAggregation] = useState<CouncilAggregationStrategy>(
    DEFAULT_COUNCIL_AGGREGATION_STRATEGY
  );
  const [councilSelections, setCouncilSelections] = useState<
    Record<string, CouncilSpecialistSelection>
  >(() => defaultCouncilSelections());
  const [councilEnabledRepositoryIds, setCouncilEnabledRepositoryIds] = useState<Set<number>>(
    new Set()
  );
  // Optional council label gate, edited as a comma-separated string; parsed to a list on save.
  const [councilRequiredLabelsInput, setCouncilRequiredLabelsInput] = useState<string>('');
  const [useReviewMd, setUseReviewMd] = useState(true);
  const [guidelineSourcesInput, setGuidelineSourcesInput] = useState('');
  const [guidelineSourcesError, setGuidelineSourcesError] = useState('');
  // Feature-level guardrail; defaults to skipping bot PRs (matches the server default).
  const [skipBotPullRequests, setSkipBotPullRequests] = useState(true);
  // Default off. Only offered on a platform whose adapter can prove thread ownership.
  const [autoResolveFixedThreads, setAutoResolveFixedThreads] = useState(false);
  // Organization compute choice; null keeps the dedicated Kilo review container.
  const [sandboxAllocation, setSandboxAllocation] =
    useState<StoredCodeReviewSandboxAllocation | null>(null);
  // GitLab-specific: auto-configure webhooks
  const [autoConfigureWebhooks, setAutoConfigureWebhooks] = useState(true);
  // Webhook sync result from last save or explicit setup
  const [webhookSyncResult, setWebhookSyncResult] = useState<WebhookSyncSummary | null>(null);
  const [skippedRepositoriesOnEnable, setSkippedRepositoriesOnEnable] = useState<
    SkippedRepository[]
  >([]);
  const [isToggleFlowPending, setIsToggleFlowPending] = useState(false);
  const preserveDraftOnNextHydrationRef = useRef(false);
  const savedDraftSnapshotBeforeToggleRef = useRef<string | null>(null);
  const pendingToggleDraftSnapshotRef = useRef<string | null>(null);
  const toggleFlowRefetchPendingRef = useRef(false);
  const currentConfigSnapshotRef = useRef<string>('');
  const hasUnsavedChangesRef = useRef(false);
  const hydratedContextKeyRef = useRef<string | null>(null);
  const hydrationContextKeyRef = useRef(hydrationContextKey);
  hydrationContextKeyRef.current = hydrationContextKey;
  const [showManualWebhookSetup, setShowManualWebhookSetup] = useState(false);
  const [copiedWebhookUrl, setCopiedWebhookUrl] = useState(false);
  const [copiedWebhookSecret, setCopiedWebhookSecret] = useState(false);
  const [regeneratedSecret, setRegeneratedSecret] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [hydratedContextKey, setHydratedContextKey] = useState<string | null>(null);
  const [webhookOrigin, setWebhookOrigin] = useState('');

  useEffect(() => {
    setWebhookOrigin(window.location.origin);
  }, []);

  const webhookUrl = `${webhookOrigin}/api/webhooks/gitlab`;

  const availableVariants = useMemo(
    () => getModelVariants(modelOptions, selectedModel),
    [modelOptions, selectedModel]
  );

  // Stored GitLab configs may carry legacy canonical decimal-string project IDs in
  // manually_added_repositories. Normalize them to numbers so the picker, coverage,
  // and saved payload agree with the server admission rule.
  const normalizedManualAddedRepositories = useMemo(
    () =>
      (configData?.manuallyAddedRepositories ?? []).flatMap(repository => {
        if (!isGitLab) return [repository];
        const id = parseLegacyGitLabProjectId(repository.id);
        return id === null ? [] : [{ ...repository, id }];
      }),
    [configData?.manuallyAddedRepositories, isGitLab]
  );
  const selectableRepositories = useMemo(
    () =>
      buildSelectableRepositories(
        repositoriesData?.repositories ?? [],
        normalizedManualAddedRepositories
      ),
    [normalizedManualAddedRepositories, repositoriesData?.repositories]
  );
  const accessibleRepositoryIds = useMemo(
    () => selectableRepositories.map(repository => repository.id),
    [selectableRepositories]
  );
  const savedSelectedRepositoryIds = useMemo(
    () =>
      (configData?.selectedRepositoryIds ?? []).filter(
        (repositoryId): repositoryId is number => typeof repositoryId === 'number'
      ),
    [configData?.selectedRepositoryIds]
  );
  // GitLab admission treats saved manual entries as selected alongside selected_repository_ids.
  const savedCoverageSelectedRepositoryIds = useMemo(() => {
    const ids = new Set<number>(savedSelectedRepositoryIds);
    if (isGitLab) {
      for (const repository of normalizedManualAddedRepositories) ids.add(repository.id);
    }
    return Array.from(ids);
  }, [isGitLab, normalizedManualAddedRepositories, savedSelectedRepositoryIds]);

  // Repos the conversion dialog may offer. Fetched integration repos ONLY (no manually-added
  // entries, which are unverified client input) so this list stays in sync with the server route's
  // allowlist — a repo the dialog offers is always one the route will authorize.
  const conversionRepositories = useMemo(
    () => buildSelectableRepositories(repositoriesData?.repositories ?? [], []),
    [repositoriesData?.repositories]
  );

  // The conversion runs on the SAVED config server-side, so the button gates on the persisted value
  // and blocks (with an explanation) while there are unsaved edits or nothing is saved yet.
  const savedCustomInstructions = configData?.customInstructions ?? '';
  const hasSavedCustomInstructions = savedCustomInstructions.trim().length > 0;
  const hasUnsavedCustomInstructionEdits = customInstructions !== savedCustomInstructions;

  useEffect(() => {
    if (!isCatalogLoaded) return;
    if (thinkingEffort && !availableVariants.includes(thinkingEffort)) {
      setThinkingEffort(null);
    }
  }, [availableVariants, isCatalogLoaded, thinkingEffort]);

  // Mutation for regenerating webhook secret. The org path is billing-gated
  // (owner/billing_manager only); the personal path is self-gated. The
  // secret is returned ONCE on success and never re-fetched from status —
  // status no longer carries it.
  const orgRegenerateSecretMutation = useMutation(
    trpc.organizations.reviewAgent.rotateGitLabWebhookSecret.mutationOptions({
      onSuccess: data => {
        setMutationError(null);
        setRegeneratedSecret(data.webhookSecret);
        const updated = data.webhookSync.updated;
        const errors = data.webhookSync.errors.length;
        toast.success(
          errors > 0
            ? `Webhook secret rotated. ${updated} webhooks updated, ${errors} error(s) — check audit log.`
            : `Webhook secret rotated. ${updated} webhook(s) re-synced.`
        );
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.reviewAgent.getGitLabStatus.queryKey({
            organizationId: organizationId ?? '',
          }),
        });
      },
      onError: error => {
        setMutationError(error.message);
        toast.error('Failed to rotate webhook secret', {
          description: error.message,
        });
      },
    })
  );
  const personalRegenerateSecretMutation = useMutation(
    trpc.gitlab.regenerateWebhookSecret.mutationOptions({
      onSuccess: data => {
        setMutationError(null);
        setRegeneratedSecret(data.webhookSecret);
        const updated = data.webhookSync.updated;
        const errors = data.webhookSync.errors.length;
        toast.success(
          errors > 0
            ? `Webhook secret regenerated. ${updated} webhooks updated, ${errors} error(s) — check audit log.`
            : `Webhook secret regenerated. ${updated} webhook(s) re-synced.`
        );
        void queryClient.invalidateQueries({
          queryKey: trpc.personalReviewAgent.getGitLabStatus.queryKey(),
        });
      },
      onError: error => {
        setMutationError(error.message);
        toast.error('Failed to regenerate webhook secret', {
          description: error.message,
        });
      },
    })
  );

  const handleRegenerateSecret = () => {
    if (
      !canManage ||
      orgRegenerateSecretMutation.isPending ||
      personalRegenerateSecretMutation.isPending
    ) {
      return;
    }
    setMutationError(null);
    setRegeneratedSecret(null); // Clear any previously shown secret
    if (organizationId) {
      orgRegenerateSecretMutation.mutate({ organizationId });
    } else {
      personalRegenerateSecretMutation.mutate();
    }
  };

  const regenerateSecretMutation = organizationId
    ? orgRegenerateSecretMutation
    : personalRegenerateSecretMutation;

  const handleCopyWebhookUrl = async () => {
    await navigator.clipboard.writeText(webhookUrl);
    setCopiedWebhookUrl(true);
    toast.success('Webhook URL copied to clipboard');
    setTimeout(() => setCopiedWebhookUrl(false), 2000);
  };

  // The status endpoint no longer returns the webhook secret, so the old
  // `handleCopyWebhookSecret` (which copied the status-provided secret) and
  // its markup are removed. The only path to view/copy the secret is the
  // rotate mutation, which returns it once into `regeneratedSecret` below.
  const handleCopyRegeneratedSecret = async () => {
    if (regeneratedSecret) {
      await navigator.clipboard.writeText(regeneratedSecret);
      setCopiedWebhookSecret(true);
      toast.success('New webhook secret copied to clipboard');
      setTimeout(() => setCopiedWebhookSecret(false), 2000);
    }
  };

  const serializeComparableConfig = useCallback(
    (state: {
      reviewStyle: string;
      focusAreas: readonly string[];
      customInstructions: string;
      showCustomInstructions: boolean;
      selectedModel: string;
      thinkingEffort: string | null;
      gateThreshold: string;
      repositorySelectionMode: 'all' | 'selected';
      selectedRepositoryIds: readonly number[];
      repositoryModelOverrides: ReadonlyMap<number, RepositoryModelOverrideValue>;
      excludedBaseBranches: readonly string[];
      repositoryExcludedBaseBranches: readonly NumericBranchExclusionEntry[];
      councilAggregation: CouncilAggregationStrategy;
      councilSelections: Record<string, CouncilSpecialistSelection>;
      councilRequiredLabelsInput: string;
      councilEnabledRepositoryIds: ReadonlySet<number>;
      useReviewMd: boolean;
      guidelineSourcesInput: string;
      skipBotPullRequests: boolean;
      autoResolveFixedThreads: boolean;
      sandboxAllocation: StoredCodeReviewSandboxAllocation | null;
    }) =>
      JSON.stringify({
        reviewStyle: state.reviewStyle,
        focusAreas: [...state.focusAreas].sort(),
        customInstructions: state.showCustomInstructions ? state.customInstructions.trim() : null,
        selectedModel: state.selectedModel,
        thinkingEffort: state.thinkingEffort,
        gateThreshold: state.gateThreshold,
        repositorySelectionMode: capabilities.selectionModePicker
          ? state.repositorySelectionMode
          : 'selected',
        selectedRepositoryIds: [...new Set(state.selectedRepositoryIds)].sort((a, b) => a - b),
        repositoryModelOverrides: Array.from(state.repositoryModelOverrides.entries())
          .sort(([a], [b]) => a - b)
          .map(([id, value]) => [id, value.modelSlug, value.thinkingEffort]),
        excludedBaseBranches: [...state.excludedBaseBranches],
        repositoryExcludedBaseBranches: [...state.repositoryExcludedBaseBranches]
          .sort((a, b) => a.repositoryId - b.repositoryId)
          .map(entry => [entry.repositoryId, entry.branches]),
        councilAggregation: state.councilAggregation,
        councilSelections: Object.entries(state.councilSelections)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => [key, value.enabled, value.modelSlug, value.thinkingEffort]),
        councilRequiredLabelsInput: parseCouncilRequiredLabels(state.councilRequiredLabelsInput),
        councilEnabledRepositoryIds: Array.from(state.councilEnabledRepositoryIds).sort(
          (a, b) => a - b
        ),
        useReviewMd: state.useReviewMd,
        guidelineSourcesInput: isGitLab
          ? null
          : comparableGuidelineSources(state.guidelineSourcesInput),
        skipBotPullRequests: capabilities.skipBotPullRequests ? state.skipBotPullRequests : null,
        autoResolveFixedThreads: supportsAutoResolveFixedThreads(platform)
          ? state.autoResolveFixedThreads
          : null,
        sandboxAllocation: organizationId ? state.sandboxAllocation : null,
      }),
    [capabilities, isGitLab, organizationId, platform]
  );

  const normalizedSavedConfig = useMemo(
    () =>
      configData
        ? normalizeSavedReviewConfig(configData, {
            selectionModePicker: capabilities.selectionModePicker,
            selectedRepositoryIds: savedCoverageSelectedRepositoryIds,
            modelOptions,
            isCatalogLoaded,
          })
        : null,
    [
      capabilities.selectionModePicker,
      configData,
      isCatalogLoaded,
      modelOptions,
      savedCoverageSelectedRepositoryIds,
    ]
  );

  const savedConfigSnapshot = useMemo(() => {
    if (!normalizedSavedConfig) return null;
    const { hasCustomInstructions, ...state } = normalizedSavedConfig;
    return serializeComparableConfig({
      ...state,
      showCustomInstructions: showCustomInstructions || hasCustomInstructions,
    });
  }, [normalizedSavedConfig, serializeComparableConfig, showCustomInstructions]);

  const currentConfigSnapshot = useMemo(
    () =>
      serializeComparableConfig({
        reviewStyle,
        focusAreas,
        customInstructions,
        showCustomInstructions,
        selectedModel,
        thinkingEffort,
        gateThreshold,
        repositorySelectionMode,
        selectedRepositoryIds,
        repositoryModelOverrides,
        excludedBaseBranches,
        repositoryExcludedBaseBranches,
        councilAggregation,
        councilSelections,
        councilRequiredLabelsInput,
        councilEnabledRepositoryIds,
        useReviewMd,
        guidelineSourcesInput,
        skipBotPullRequests,
        autoResolveFixedThreads,
        sandboxAllocation,
      }),
    [
      autoResolveFixedThreads,
      councilAggregation,
      councilEnabledRepositoryIds,
      councilRequiredLabelsInput,
      councilSelections,
      customInstructions,
      excludedBaseBranches,
      focusAreas,
      gateThreshold,
      guidelineSourcesInput,
      repositoryExcludedBaseBranches,
      repositoryModelOverrides,
      repositorySelectionMode,
      reviewStyle,
      sandboxAllocation,
      selectedModel,
      selectedRepositoryIds,
      serializeComparableConfig,
      showCustomInstructions,
      skipBotPullRequests,
      thinkingEffort,
      useReviewMd,
    ]
  );

  currentConfigSnapshotRef.current = currentConfigSnapshot;

  const isDraftHydrated = Boolean(configData) && hydratedContextKey === hydrationContextKey;
  const hasUnsavedChanges =
    isDraftHydrated &&
    savedConfigSnapshot !== null &&
    currentConfigSnapshot !== savedConfigSnapshot;

  // Runs before the ref sync below so it sees whether the previous render had unsaved edits.
  useEffect(() => {
    if (!configData || !normalizedSavedConfig) return;
    const isNewHydrationContext = hydratedContextKeyRef.current !== hydrationContextKey;
    const hadUnsavedChanges = hasUnsavedChangesRef.current;
    hydratedContextKeyRef.current = hydrationContextKey;
    setHydratedContextKey(hydrationContextKey);
    setIsEnabled(configData.isEnabled);
    if (preserveDraftOnNextHydrationRef.current) {
      preserveDraftOnNextHydrationRef.current = false;
      if (!isNewHydrationContext) return;
    }
    // Keep local draft edits when a same-context refetch arrives with a new config
    // object (for example window focus). Initial/context hydration still runs below,
    // and a refetch matching the saved draft can still hydrate. The refetch issued by
    // the save-and-enable toggle flow also hydrates server-adjusted state, but only
    // when it is that specific refetch and the user has not edited since saving.
    const isExpectedToggleRefetch =
      toggleFlowRefetchPendingRef.current &&
      currentConfigSnapshotRef.current === savedDraftSnapshotBeforeToggleRef.current;
    if (
      !isNewHydrationContext &&
      hadUnsavedChanges &&
      hasUnsavedChanges &&
      !isExpectedToggleRefetch
    ) {
      savedDraftSnapshotBeforeToggleRef.current = null;
      toggleFlowRefetchPendingRef.current = false;
      return;
    }
    savedDraftSnapshotBeforeToggleRef.current = null;
    toggleFlowRefetchPendingRef.current = false;
    setReviewStyle(normalizedSavedConfig.reviewStyle);
    setFocusAreas(normalizedSavedConfig.focusAreas);
    setCustomInstructions(normalizedSavedConfig.customInstructions);
    if (normalizedSavedConfig.hasCustomInstructions) {
      setShowCustomInstructions(true);
    }
    setSelectedModel(normalizedSavedConfig.selectedModel);
    setThinkingEffort(normalizedSavedConfig.thinkingEffort);
    setGateThreshold(normalizedSavedConfig.gateThreshold);
    setRepositorySelectionMode(normalizedSavedConfig.repositorySelectionMode);
    setSelectedRepositoryIds(normalizedSavedConfig.selectedRepositoryIds);
    setRepositoryModelOverrides(normalizedSavedConfig.repositoryModelOverrides);
    setDraftRepositories(new Map());
    setExcludedBaseBranches(normalizedSavedConfig.excludedBaseBranches);
    setRepositoryExcludedBaseBranches(normalizedSavedConfig.repositoryExcludedBaseBranches);
    setCouncilAggregation(normalizedSavedConfig.councilAggregation);
    setCouncilSelections(normalizedSavedConfig.councilSelections);
    setCouncilRequiredLabelsInput(normalizedSavedConfig.councilRequiredLabelsInput);
    setCouncilEnabledRepositoryIds(normalizedSavedConfig.councilEnabledRepositoryIds);
    setUseReviewMd(normalizedSavedConfig.useReviewMd);
    setGuidelineSourcesInput(normalizedSavedConfig.guidelineSourcesInput);
    setSkipBotPullRequests(normalizedSavedConfig.skipBotPullRequests);
    setAutoResolveFixedThreads(normalizedSavedConfig.autoResolveFixedThreads);
    setSandboxAllocation(normalizedSavedConfig.sandboxAllocation);
  }, [capabilities, configData, hydrationContextKey, savedCoverageSelectedRepositoryIds]);

  useEffect(() => {
    hasUnsavedChangesRef.current = hasUnsavedChanges;
  }, [hasUnsavedChanges]);

  const reconcileSkippedRepositoriesAfterSave = (
    refreshed:
      | {
          repositorySelectionMode?: 'all' | 'selected';
          selectedRepositoryIds?: readonly (number | string)[];
        }
      | undefined
  ) => {
    if (!refreshed) return;
    setSkippedRepositoriesOnEnable(prev => {
      if (prev.length === 0) return prev;
      if (capabilities.selectionModePicker && refreshed.repositorySelectionMode === 'all') {
        return [];
      }
      const selectedIds = new Set(
        (refreshed.selectedRepositoryIds ?? []).filter((id): id is number => typeof id === 'number')
      );
      return prev.filter(repo => !selectedIds.has(repo.projectId));
    });
  };

  const armToggleFlowRefetchHydration = () => {
    const snapshot = pendingToggleDraftSnapshotRef.current;
    if (snapshot === null) return;
    savedDraftSnapshotBeforeToggleRef.current = snapshot;
    toggleFlowRefetchPendingRef.current = true;
  };

  const clearToggleFlowRefetchHydration = () => {
    savedDraftSnapshotBeforeToggleRef.current = null;
    toggleFlowRefetchPendingRef.current = false;
  };

  const refreshConfigWithHydrationGuard = async (queryKey: readonly unknown[] = configQueryKey) => {
    // Compare the returned config against the cache reference captured before
    // refetch instead of a stale render-scope `configData`, so a genuinely new
    // object still hydrates while an unchanged reference disarms the guard.
    const previousConfig = queryClient.getQueryData(queryKey);
    armToggleFlowRefetchHydration();
    const refreshed = await refetch();
    const nextConfig = refreshed?.data;
    if (nextConfig !== undefined && nextConfig === previousConfig) {
      clearToggleFlowRefetchHydration();
    }
    return refreshed;
  };

  const updateConfigCacheWithHydrationGuard = (
    config: ReviewConfigData,
    queryKey: readonly unknown[] = configQueryKey
  ) => {
    const previousConfig = queryClient.getQueryData(queryKey);
    const updatedConfig = queryClient.setQueryData(queryKey, config);
    // TanStack Query structural sharing returns the previous cached reference
    // when the payload is deeply equal, so the hydration effect will not fire.
    if (updatedConfig !== undefined && updatedConfig === previousConfig) {
      clearToggleFlowRefetchHydration();
    }
  };

  type ReviewMutationVariables = { organizationId?: string; platform?: string };

  const hydrationContextKeyForMutation = (variables?: ReviewMutationVariables) => {
    if (!variables || typeof variables.platform !== 'string') return hydrationContextKey;
    return `${variables.organizationId ?? 'personal'}:${variables.platform}`;
  };

  const configQueryKeyForMutation = (variables?: ReviewMutationVariables) => {
    if (!variables || typeof variables.platform !== 'string') return configQueryKey;
    const mutationPlatform = variables.platform as typeof platform;
    return variables.organizationId
      ? trpc.organizations.reviewAgent.getReviewConfig.queryKey({
          organizationId: variables.organizationId,
          platform: mutationPlatform,
        })
      : trpc.personalReviewAgent.getReviewConfig.queryKey({ platform: mutationPlatform });
  };

  const applyToggleSuccessState = (data: {
    isEnabled: boolean;
    skippedRepositories?: SkippedRepository[];
  }) => {
    const skipped = data.skippedRepositories ?? [];
    setSkippedRepositoriesOnEnable(skipped);
    if (data.isEnabled && skipped.length > 0) {
      toast.warning('Code Reviewer enabled with skipped repositories', {
        description: `${skipped.length} ${skipped.length === 1 ? 'repository was' : 'repositories were'} turned off. Review the details below.`,
      });
    } else {
      toast.success(data.isEnabled ? 'Code Reviewer enabled' : 'Code Reviewer disabled');
    }
    setIsEnabled(data.isEnabled);
    if (!data.isEnabled && hasUnsavedChangesRef.current) {
      preserveDraftOnNextHydrationRef.current = true;
    }
  };

  const handleToggleSuccess = async (
    data: {
      isEnabled: boolean;
      skippedRepositories?: SkippedRepository[];
      config?: ReviewConfigData;
    },
    variables?: ReviewMutationVariables
  ) => {
    if (hydrationContextKeyForMutation(variables) !== hydrationContextKeyRef.current) return;
    const queryKey = configQueryKeyForMutation(variables);
    setMutationError(null);
    applyToggleSuccessState(data);
    if (data.config) {
      armToggleFlowRefetchHydration();
      updateConfigCacheWithHydrationGuard(data.config, queryKey);
      reconcileSkippedRepositoriesAfterSave(data.config);
      return;
    }
    const refreshed = await refreshConfigWithHydrationGuard(queryKey);
    if (hydrationContextKeyForMutation(variables) !== hydrationContextKeyRef.current) return;
    reconcileSkippedRepositoriesAfterSave(refreshed?.data);
  };

  const handleToggleError = (error: { message: string }) => {
    setMutationError(error.message);
    toast.error('Failed to toggle Code Reviewer', {
      description: error.message,
    });
  };

  const handleSaveSuccess = async (
    data: {
      webhookSync?: WebhookSyncSummary | null;
      isEnabled?: boolean;
      skippedRepositories?: SkippedRepository[];
      config?: ReviewConfigData;
      enableError?: { code?: string; message: string };
    },
    variables?: ReviewMutationVariables
  ) => {
    if (hydrationContextKeyForMutation(variables) !== hydrationContextKeyRef.current) return;
    const queryKey = configQueryKeyForMutation(variables);
    setMutationError(null);
    if (data.webhookSync) {
      setWebhookSyncResult(data.webhookSync);
      const { created, updated, deleted, errors } = data.webhookSync;
      if (errors.length > 0) {
        toast.warning('Configuration saved with webhook errors', {
          description: `${errors.length} webhook(s) failed to configure`,
        });
      } else if (created > 0 || updated > 0 || deleted > 0) {
        toast.success('Configuration saved', {
          description: `Webhooks: ${created} created, ${updated} updated, ${deleted} removed`,
        });
      } else {
        toast.success('Review configuration saved');
      }
    } else {
      toast.success('Review configuration saved');
    }
    const isCombinedEnable = data.isEnabled !== undefined || data.enableError !== undefined;
    if (data.enableError) {
      setMutationError(data.enableError.message);
      toast.error('Failed to toggle Code Reviewer', {
        description: data.enableError.message,
      });
    } else if (data.isEnabled !== undefined) {
      applyToggleSuccessState({
        isEnabled: data.isEnabled,
        skippedRepositories: data.skippedRepositories,
      });
    }
    if (data.config) {
      if (isCombinedEnable) {
        armToggleFlowRefetchHydration();
      }
      updateConfigCacheWithHydrationGuard(data.config, queryKey);
      if (data.enableError) {
        setIsEnabled(data.config.isEnabled);
      }
      reconcileSkippedRepositoriesAfterSave(data.config);
      return;
    }
    const refreshed = isCombinedEnable
      ? await refreshConfigWithHydrationGuard(queryKey)
      : await refetch();
    if (hydrationContextKeyForMutation(variables) !== hydrationContextKeyRef.current) return;
    reconcileSkippedRepositoriesAfterSave(refreshed?.data);
  };

  const handleSaveError = (error: { message: string }) => {
    setMutationError(error.message);
    toast.error('Failed to save configuration', {
      description: error.message,
    });
  };

  const orgToggleMutation = useMutation(
    trpc.organizations.reviewAgent.toggleReviewAgent.mutationOptions({
      onSuccess: handleToggleSuccess,
      onError: handleToggleError,
    })
  );

  const orgSaveMutation = useMutation(
    trpc.organizations.reviewAgent.patchReviewConfig.mutationOptions({
      onSuccess: handleSaveSuccess,
      onError: handleSaveError,
    })
  );

  const personalToggleMutation = useMutation(
    trpc.personalReviewAgent.toggleReviewAgent.mutationOptions({
      onSuccess: handleToggleSuccess,
      onError: handleToggleError,
    })
  );

  const personalSaveMutation = useMutation(
    trpc.personalReviewAgent.patchReviewConfig.mutationOptions({
      onSuccess: handleSaveSuccess,
      onError: handleSaveError,
    })
  );

  const showWebhookSetupResult = (webhookSync: WebhookSyncSummary | null) => {
    if (!webhookSync) {
      toast.error('Webhook setup did not run', {
        description: 'Connect GitLab with its webhook secret, then try again.',
      });
      return;
    }
    setWebhookSyncResult(webhookSync);
    const { created, updated, deleted, errors } = webhookSync;
    if (errors.length > 0) {
      toast.warning('Some webhooks could not be set up', {
        description: `${errors.length} webhook(s) failed to configure`,
      });
      return;
    }
    toast.success('Webhooks configured', {
      description: `${created} created, ${updated} updated, ${deleted} removed`,
    });
  };

  const orgReconcileMutation = useMutation(
    trpc.organizations.reviewAgent.reconcileGitLabWebhooks.mutationOptions({
      onSuccess: data => {
        setMutationError(null);
        showWebhookSetupResult(data.webhookSync);
      },
      onError: error => {
        setMutationError(error.message);
        toast.error('Failed to set up webhooks', { description: error.message });
      },
    })
  );

  const personalReconcileMutation = useMutation(
    trpc.personalReviewAgent.reconcileGitLabWebhooks.mutationOptions({
      onSuccess: data => {
        setMutationError(null);
        showWebhookSetupResult(data.webhookSync);
      },
      onError: error => {
        setMutationError(error.message);
        toast.error('Failed to set up webhooks', { description: error.message });
      },
    })
  );

  const isTogglePending =
    orgToggleMutation.isPending || personalToggleMutation.isPending || isToggleFlowPending;
  const isSavePending = orgSaveMutation.isPending || personalSaveMutation.isPending;
  const isReconcilePending = orgReconcileMutation.isPending || personalReconcileMutation.isPending;
  const isMutationPending = isTogglePending || isSavePending || isReconcilePending;
  // Require a positive connection signal and never override an explicit "not installed"
  // repository response; loading or errored states stay disconnected for styling so the
  // setup CTA is the only filled primary action until the integration is usable.
  const isIntegrationConnected =
    localCodeReviewDevelopmentEnabled ||
    ((integrationConnected ?? repositoriesData?.integrationInstalled === true) &&
      repositoriesData?.integrationInstalled !== false);

  // Per-repository cards come from the saved settings plus the repositories added in
  // this session. The review scope is not an input to this list, so a scope edit can
  // never add or drop a saved override.
  const overrideCards = useMemo<RepositoryOverrideCardState[]>(() => {
    const cards: RepositoryOverrideCard[] = buildRepositoryOverrideCards(
      {
        modelOverrides: Array.from(repositoryModelOverrides.entries()).map(
          ([repositoryId, value]) => ({ repositoryId, repoFullName: value.repoFullName })
        ),
        branchEntries: repositoryExcludedBaseBranches,
        councilRepositoryIds: councilUiEnabled ? Array.from(councilEnabledRepositoryIds) : [],
        drafts: Array.from(draftRepositories.values()).map(repository => ({
          repositoryId: repository.id,
          repoFullName: repository.full_name,
        })),
      },
      {
        repositories: selectableRepositories,
        reviewAllRepositories:
          capabilities.selectionModePicker && repositorySelectionMode === 'all',
        selectedRepositoryIds,
        repositoriesLoaded:
          !isLoadingRepositories &&
          !repositoriesError &&
          Boolean(repositoriesData?.integrationInstalled),
      }
    );

    const branchEntriesById = new Map(
      mergeRepositoryBranchEntries(repositoryExcludedBaseBranches).map(entry => [
        repositoryIdKey(entry.repositoryId),
        entry.branches,
      ])
    );

    return cards.map((card): RepositoryOverrideCardState => {
      const numericId = typeof card.repositoryId === 'number' ? card.repositoryId : null;
      return {
        ...card,
        override: numericId === null ? null : (repositoryModelOverrides.get(numericId) ?? null),
        branches: branchEntriesById.get(repositoryIdKey(card.repositoryId)) ?? [],
        councilEnabled:
          numericId !== null && councilUiEnabled && councilEnabledRepositoryIds.has(numericId),
      };
    });
  }, [
    capabilities,
    councilEnabledRepositoryIds,
    councilUiEnabled,
    draftRepositories,
    isLoadingRepositories,
    repositoriesData?.integrationInstalled,
    repositoriesError,
    repositoryExcludedBaseBranches,
    repositoryModelOverrides,
    repositorySelectionMode,
    selectableRepositories,
    selectedRepositoryIds,
  ]);

  const councilCardEnabled = overrideCards.some(card => card.councilEnabled);
  const councilEnabledCount = countEnabledSelections(councilSelections);
  const councilBelowMin = councilCardEnabled && councilEnabledCount < COUNCIL_MIN_SPECIALISTS;
  // Council settings are shared by every opted-in repository and the personal
  // form has no council UI. Omit the fields when they are unavailable here, so a
  // save cannot clear a saved council configuration that is not on screen.
  const councilAvailableForOwner =
    Boolean(organizationId) && councilUiEnabled && capabilities.council;

  const handleAddOverrideRepository = useCallback(
    (repository: { id: RepositoryId; full_name: string }) => {
      const repositoryId = repository.id;
      if (typeof repositoryId !== 'number') return;
      setDraftRepositories(prev =>
        new Map(prev).set(repositoryIdKey(repositoryId), {
          id: repositoryId,
          full_name: repository.full_name,
        })
      );
    },
    []
  );

  const handleRemoveOverrideRepository = useCallback((repositoryId: RepositoryId) => {
    if (typeof repositoryId !== 'number') return;
    setRepositoryModelOverrides(prev => {
      const next = new Map(prev);
      next.delete(repositoryId);
      return next;
    });
    setRepositoryExcludedBaseBranches(prev =>
      prev.filter(entry => repositoryIdKey(entry.repositoryId) !== repositoryIdKey(repositoryId))
    );
    setCouncilEnabledRepositoryIds(prev => {
      const next = new Set(prev);
      next.delete(repositoryId);
      return next;
    });
    setDraftRepositories(prev => {
      const next = new Map(prev);
      next.delete(repositoryIdKey(repositoryId));
      return next;
    });
  }, []);

  const handleOverrideChange = useCallback(
    (repositoryId: RepositoryId, value: RepositoryModelOverrideValue | null) => {
      if (typeof repositoryId !== 'number') return;
      setRepositoryModelOverrides(prev => {
        const next = new Map(prev);
        if (value) next.set(repositoryId, value);
        else next.delete(repositoryId);
        return next;
      });
    },
    []
  );

  const handleRepositoryBranchesChange = useCallback(
    (repositoryId: RepositoryId, repoFullName: string, branches: string[]) => {
      if (typeof repositoryId !== 'number') return;
      setRepositoryExcludedBaseBranches(prev => {
        const key = repositoryIdKey(repositoryId);
        const rest = prev.filter(entry => repositoryIdKey(entry.repositoryId) !== key);
        return branches.length === 0 ? rest : [...rest, { repositoryId, repoFullName, branches }];
      });
    },
    []
  );

  const handleCouncilRepoToggle = useCallback((repositoryId: RepositoryId, enabled: boolean) => {
    if (typeof repositoryId !== 'number') return;
    setCouncilEnabledRepositoryIds(prev => {
      const next = new Set(prev);
      if (enabled) next.add(repositoryId);
      else next.delete(repositoryId);
      return next;
    });
  }, []);

  const buildSavePatch = () => {
    let guidelineSources: string[] | null = null;
    if (!isGitLab) {
      const sources = parseGuidelineSourceRepositories(guidelineSourcesInput);
      if (!sources.success) {
        setGuidelineSourcesError(sources.error);
        return null;
      }
      setGuidelineSourcesError('');
      guidelineSources = sources.data;
    } else {
      setGuidelineSourcesError('');
    }
    // Scope fields are authorization inputs on the server: they change work grants
    // and trigger GitLab webhook sync. Send only the fields this edit changed.
    const savedMode = configData?.repositorySelectionMode ?? 'all';
    const modeChanged = capabilities.selectionModePicker && repositorySelectionMode !== savedMode;
    const selectionChanged = repositorySelectionChanged(
      selectedRepositoryIds,
      savedCoverageSelectedRepositoryIds
    );
    // Preserve selected legacy live-search entries until their persisted contract is migrated.
    const selectedRepositoryIdSet = new Set(selectedRepositoryIds);
    const manuallyAddedRepositories = normalizedManualAddedRepositories.filter(repo =>
      selectedRepositoryIdSet.has(repo.id)
    );

    const councilActiveForSave = councilAvailableForOwner && councilCardEnabled;
    if (councilActiveForSave && councilBelowMin) {
      toast.error('Council needs more specialists', {
        description: `Select at least ${COUNCIL_MIN_SPECIALISTS} council specialists.`,
      });
      return null;
    }
    // Parse the comma-separated label gate into a deduped, trimmed list (case-insensitive dedupe).
    // Empty ⇒ omit the field entirely (no label requirement), keeping the persisted config clean.
    const requiredLabels = parseCouncilRequiredLabels(councilRequiredLabelsInput);
    // Enforce the same caps the server schema applies, so exceeding them shows a targeted message
    // instead of failing the whole save with a raw Zod error. Only relevant when council persists.
    if (councilActiveForSave && requiredLabels.length > COUNCIL_MAX_REQUIRED_LABELS) {
      toast.error('Too many council labels', {
        description: `Use at most ${COUNCIL_MAX_REQUIRED_LABELS} labels.`,
      });
      return null;
    }
    if (
      councilActiveForSave &&
      requiredLabels.some(label => label.length > COUNCIL_REQUIRED_LABEL_MAX_LENGTH)
    ) {
      toast.error('Council label too long', {
        description: `Each label must be ${COUNCIL_REQUIRED_LABEL_MAX_LENGTH} characters or fewer.`,
      });
      return null;
    }
    const councilPayload = councilActiveForSave
      ? {
          enabled: true,
          aggregation_strategy: councilAggregation,
          specialists: buildCouncilSpecialists(councilSelections),
          ...(requiredLabels.length > 0 ? { required_labels: requiredLabels } : {}),
        }
      : null;

    const overridePayload = buildRepositoryOverridePayload({
      modelOverrides: withCurrentRepositoryNames(
        Array.from(repositoryModelOverrides.entries()).map(([repositoryId, value]) => ({
          repositoryId,
          repoFullName: value.repoFullName,
          modelSlug: value.modelSlug,
          thinkingEffort: value.thinkingEffort,
        })),
        selectableRepositories
      ),
      branchEntries: withCurrentRepositoryNames(
        repositoryExcludedBaseBranches,
        selectableRepositories
      ),
      councilEnabledRepositoryIds: Array.from(councilEnabledRepositoryIds),
      includeCouncil: councilAvailableForOwner,
    });

    return {
      platform,
      reviewStyle,
      focusAreas,
      modelSlug: selectedModel,
      thinkingEffort,
      gateThreshold,
      disableReviewMd: !useReviewMd,
      excludedBaseBranches,
      repositoryModelOverrides: overridePayload.repositoryModelOverrides,
      repositoryExcludedBaseBranches: overridePayload.repositoryExcludedBaseBranches,
      ...(showCustomInstructions ? { customInstructions: customInstructions.trim() } : {}),
      ...(guidelineSources !== null ? { reviewGuidelineSourceRepositories: guidelineSources } : {}),
      ...(capabilities.skipBotPullRequests ? { skipBotPullRequests } : {}),
      ...(supportsAutoResolveFixedThreads(platform) ? { autoResolveFixedThreads } : {}),
      // Only a changed choice needs validation. Sending an unchanged saved value
      // would let a retired offer block an unrelated settings save.
      ...(organizationId && sandboxAllocation !== (configData?.sandboxAllocation ?? null)
        ? { sandboxAllocation }
        : {}),
      ...(councilAvailableForOwner
        ? {
            council: councilPayload,
            councilEnabledRepositoryIds: overridePayload.councilEnabledRepositoryIds,
          }
        : {}),
      ...(selectionChanged ? { selectedRepositoryIds, manuallyAddedRepositories } : {}),
      ...(modeChanged ? { repositorySelectionMode } : {}),
      ...(isGitLab && selectionChanged ? { autoConfigureWebhooks } : {}),
    };
  };

  const handleToggle = async (checked: boolean) => {
    if (!canManage || isMutationPending) return;
    setMutationError(null);
    // Enabling with unsaved edits persists the on-screen selection and settings first so
    // enabling never discards edits or enrolls a stale saved repository selection.
    if (checked && hasUnsavedChanges) {
      const patch = buildSavePatch();
      if (!patch) return;
      setIsToggleFlowPending(true);
      pendingToggleDraftSnapshotRef.current = currentConfigSnapshot;
      try {
        if (organizationId) {
          await orgSaveMutation.mutateAsync({
            organizationId,
            ...patch,
            isEnabled: true,
            ...(isGitLab ? { allowPartialEnable: true } : {}),
          });
        } else {
          await personalSaveMutation.mutateAsync({
            ...patch,
            isEnabled: true,
            ...(isGitLab ? { allowPartialEnable: true } : {}),
          });
        }
      } catch {
        // The mutation onError handler shows the failure toast and the draft
        // stays in place.
        clearToggleFlowRefetchHydration();
      } finally {
        pendingToggleDraftSnapshotRef.current = null;
        setIsToggleFlowPending(false);
      }
      return;
    }

    if (organizationId) {
      orgToggleMutation.mutate({
        organizationId,
        platform,
        isEnabled: checked,
        ...(isGitLab && checked ? { allowPartialEnable: true } : {}),
      });
    } else {
      personalToggleMutation.mutate({
        platform,
        isEnabled: checked,
        ...(isGitLab && checked ? { allowPartialEnable: true } : {}),
      });
    }
  };

  const handleSave = () => {
    if (!canManage || isMutationPending) return;
    setMutationError(null);
    const patch = buildSavePatch();
    if (!patch) return;

    if (organizationId) {
      orgSaveMutation.mutate({ organizationId, ...patch });
    } else {
      personalSaveMutation.mutate(patch);
    }
  };

  // Webhook setup reconciles the server's stored repository selection. The
  // request carries no selection, so a stale browser copy cannot write an old
  // scope back, and it works after a reload or a save with auto-setup off.
  const handleSetupWebhooks = () => {
    if (!canManage || isMutationPending) return;
    setMutationError(null);
    if (organizationId) {
      orgReconcileMutation.mutate({ organizationId });
    } else {
      personalReconcileMutation.mutate();
    }
  };

  const handleFocusAreaToggle = (areaId: string) => {
    setFocusAreas(prev =>
      prev.includes(areaId) ? prev.filter(id => id !== areaId) : [...prev, areaId]
    );
  };

  const savedRepositorySelectionMode: 'all' | 'selected' = capabilities.selectionModePicker
    ? (configData?.repositorySelectionMode ?? 'all')
    : 'selected';
  const hasUnsavedScopeChanges =
    isDraftHydrated &&
    Boolean(configData) &&
    ((capabilities.selectionModePicker &&
      repositorySelectionMode !== savedRepositorySelectionMode) ||
      repositorySelectionChanged(selectedRepositoryIds, savedCoverageSelectedRepositoryIds));
  // Draft coverage follows the selection the picker will save. GitLab manual
  // projects are part of the hydrated draft selection, so deselecting them drops
  // them from coverage just as buildSavePatch drops them from the saved payload.
  const draftCoverageSelectedRepositoryIds = useMemo(
    () =>
      isDraftHydrated && hasUnsavedScopeChanges
        ? selectedRepositoryIds
        : savedCoverageSelectedRepositoryIds,
    [
      hasUnsavedScopeChanges,
      isDraftHydrated,
      savedCoverageSelectedRepositoryIds,
      selectedRepositoryIds,
    ]
  );

  if (isLoading) {
    return (
      <Card>
        <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-2">
          <CardTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5" aria-hidden="true" />
            Review Configuration
          </CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          <div role="status" aria-live="polite" className="space-y-4">
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <Loader2
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              Loading review configuration...
            </p>
            <div aria-hidden="true" className="animate-pulse space-y-4 motion-reduce:animate-none">
              <div className="bg-muted h-20 rounded" />
              <div className="bg-muted h-32 rounded" />
              <div className="bg-muted h-20 rounded" />
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (hasConfigError) {
    const retryable = isRetryableQueryError(configError);
    return (
      <Card>
        <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-2">
          <CardTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5" aria-hidden="true" />
            Review Configuration
          </CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" aria-hidden="true" />
            <AlertTitle className="line-clamp-none">
              Could not load Code Reviewer configuration
            </AlertTitle>
            <AlertDescription className="space-y-3">
              <p>
                {retryable
                  ? 'The request did not finish. Check your connection and try again.'
                  : nonRetryableQueryErrorMessage(
                      configError,
                      'You do not have access to these settings. Check your permissions or contact an organization administrator.'
                    )}
              </p>
              {configError instanceof Error && configError.message ? (
                <p className="text-muted-foreground text-sm">{configError.message}</p>
              ) : null}
              {retryable ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                  onClick={() => void refetch()}
                  disabled={isFetchingConfig}
                  aria-busy={isFetchingConfig || undefined}
                >
                  <RefreshCw
                    className={cn(
                      'h-4 w-4',
                      isFetchingConfig && 'animate-spin motion-reduce:animate-none'
                    )}
                    aria-hidden="true"
                  />
                  {isFetchingConfig ? 'Retrying...' : 'Try again'}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        </CardContent>
      </Card>
    );
  }

  const effectiveIsEnabled = isDraftHydrated ? isEnabled : (configData?.isEnabled ?? false);
  const effectiveRepositorySelectionMode: 'all' | 'selected' = isDraftHydrated
    ? repositorySelectionMode
    : savedRepositorySelectionMode;
  const effectiveSelectedRepositoryIds = isDraftHydrated
    ? selectedRepositoryIds
    : savedCoverageSelectedRepositoryIds;
  const repositoriesPartial = Boolean(
    repositoriesData && 'partial' in repositoriesData && repositoriesData.partial
  );
  const retryableRepositoriesError = isRetryableQueryError(repositoriesError);
  const coverageState = resolveReviewCoverageState({
    isEnabled: effectiveIsEnabled,
    integrationConnected,
    repositoriesIntegrationInstalled: repositoriesData?.integrationInstalled,
    repositoriesPartial,
    repositoriesLoading: isLoadingRepositories,
    repositoriesError: Boolean(repositoriesError),
    localCodeReviewDevelopmentEnabled,
    selectionMode: savedRepositorySelectionMode,
    selectedRepositoryIds: savedCoverageSelectedRepositoryIds,
    accessibleRepositoryIds,
  });
  const accessibleRepositoryIdSet = new Set(accessibleRepositoryIds);
  const savedSelectedAccessibleCount = savedCoverageSelectedRepositoryIds.filter(id =>
    accessibleRepositoryIdSet.has(id)
  ).length;
  const draftSelectedAccessibleCount = draftCoverageSelectedRepositoryIds.filter(id =>
    accessibleRepositoryIdSet.has(id)
  ).length;
  const showEmptySelectionWarning =
    coverageState !== 'disconnected' &&
    coverageState !== 'loading' &&
    coverageState !== 'error' &&
    coverageState !== 'partial' &&
    effectiveRepositorySelectionMode === 'selected' &&
    draftSelectedAccessibleCount === 0;
  const coverageCopy: {
    badgeVariant: 'secondary' | 'warning' | 'destructive' | 'new';
    badgeLabel: string;
    badgeDetail: string;
    enableDescription: string;
    scopeDescription: string;
    repositoriesDescription: string;
  } = (() => {
    switch (coverageState) {
      case 'disconnected':
        return {
          badgeVariant: 'warning',
          badgeLabel: 'Connection required',
          badgeDetail: `Connect ${platformLabel} before automatic reviews can run.`,
          enableDescription: `Code Reviewer cannot review ${prLabel} automatically until ${platformLabel} is connected. You can still update and save these settings.`,
          scopeDescription: `Connect ${platformLabel} to enable automatic reviews for the repositories you choose below.`,
          repositoriesDescription: `${platformLabel} is not connected, so no ${prLabel} are reviewed automatically.`,
        };
      case 'loading':
        return {
          badgeVariant: 'secondary',
          badgeLabel: 'Checking coverage',
          badgeDetail: `Loading ${platformLabel} repositories to confirm which ${prLabel} are reviewed automatically.`,
          enableDescription: `Checking ${platformLabel} repositories. Automatic review coverage will appear when loading finishes.`,
          scopeDescription: `Repository scope is still loading. Automatic review coverage will be confirmed when the list finishes loading.`,
          repositoriesDescription: `Checking which repositories ${platformLabel} can access before confirming automatic review coverage.`,
        };
      case 'error':
        return {
          badgeVariant: 'destructive',
          badgeLabel: 'Coverage unavailable',
          badgeDetail: retryableRepositoriesError
            ? `Could not load ${platformLabel} repositories. Retry to confirm review coverage.`
            : `Could not load ${platformLabel} repositories, so review coverage cannot be confirmed.`,
          enableDescription: `Could not check ${platformLabel} repositories, so automatic review coverage cannot be confirmed yet.`,
          scopeDescription: retryableRepositoriesError
            ? `Retry loading repositories to confirm which repositories are reviewed automatically.`
            : `Repository coverage cannot be confirmed until ${platformLabel} repositories can be listed.`,
          repositoriesDescription: `Automatic review coverage is unavailable until the repository list loads.`,
        };
      case 'partial':
        return {
          badgeVariant: 'warning',
          badgeLabel: 'Coverage incomplete',
          badgeDetail: `Some ${platformLabel} repositories could not be loaded. Refresh to confirm which ${prLabel} are reviewed automatically.`,
          enableDescription: `Some ${platformLabel} repositories could not be loaded, so automatic review coverage cannot be confirmed yet.`,
          scopeDescription: `Some ${platformLabel} repositories could not be loaded. Saved scope is shown, but review coverage is incomplete until the full list loads.`,
          repositoriesDescription: `Some repositories could not be loaded. Available repositories are shown below; refresh to confirm full review coverage.`,
        };
      case 'off':
        return {
          badgeVariant: 'secondary',
          badgeLabel: 'Reviews are off',
          badgeDetail: `Code Reviewer is off. No ${prLabel} are reviewed automatically.`,
          enableDescription: `Automatically review ${prLabel} when they are opened or updated. Code Reviewer is off; you can still update and save these settings before enabling it.`,
          scopeDescription: `Code Reviewer is off. Your saved scope takes effect when you enable it.`,
          repositoriesDescription:
            savedRepositorySelectionMode === 'selected'
              ? 'Code Reviewer is off, so no repositories are reviewed automatically. When enabled, only the selected repositories will be reviewed.'
              : `Code Reviewer is off, so no repositories are reviewed automatically. When enabled, every repository the ${platformLabel} integration can access will be reviewed.`,
        };
      case 'empty-selection':
        return {
          badgeVariant: 'warning',
          badgeLabel: 'No repositories selected',
          badgeDetail: `No ${prLabel} will be reviewed automatically until at least one accessible repository is selected.`,
          enableDescription: `Code Reviewer is on, but no accessible repositories are selected. No ${prLabel} will be reviewed automatically until you select at least one.`,
          scopeDescription: capabilities.selectionModePicker
            ? `Only selected repositories is configured, but none are selected. No ${prLabel} will be reviewed automatically until at least one repository is selected and saved.`
            : `No repositories are selected in the saved scope. No ${prLabel} will be reviewed automatically until at least one accessible repository is selected and saved.`,
          repositoriesDescription:
            effectiveRepositorySelectionMode === 'all'
              ? `No repositories are selected in the saved scope. Save the All repositories scope to start reviewing ${prLabel}.`
              : selectableRepositories.length > 0
                ? `No repositories are selected for automatic reviews. Select at least one accessible repository below to start reviewing ${prLabel}.`
                : `No repositories are selected for automatic reviews. No accessible repositories are available yet; check the ${platformLabel} integration's access.`,
        };
      case 'active':
      default:
        return {
          badgeVariant: 'new',
          badgeLabel: 'Reviews active',
          badgeDetail:
            savedRepositorySelectionMode === 'selected'
              ? `Automatic reviews are active for ${savedSelectedAccessibleCount} selected ${savedSelectedAccessibleCount === 1 ? 'repository' : 'repositories'}.`
              : `Every repository ${platformLabel} can access is reviewed automatically, including repositories added later.`,
          enableDescription:
            savedRepositorySelectionMode === 'selected'
              ? `Automatically review ${prLabel} when they are opened or updated. Reviews are active for ${savedSelectedAccessibleCount} selected ${savedSelectedAccessibleCount === 1 ? 'repository' : 'repositories'}.`
              : `Automatically review ${prLabel} when they are opened or updated. Reviews are active for every repository ${platformLabel} can access.`,
          scopeDescription: `Choose which repositories get automatic reviews. A repository that leaves the scope keeps its per-repository settings below, and those settings apply again when it returns.`,
          repositoriesDescription:
            savedRepositorySelectionMode === 'selected'
              ? 'Turn off a repository to stop automatic reviews for it. Its per-repository settings stay below.'
              : `Every repository the ${platformLabel} integration can access is reviewed automatically, including repositories added later.`,
        };
    }
  })();
  const showGitLabWebhookConfiguration =
    isGitLab && Boolean(repositoriesData?.integrationInstalled) && coverageState !== 'disconnected';

  return (
    <Card>
      <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-2">
        <CardTitle className="flex items-center gap-2">
          <Settings className="h-5 w-5" aria-hidden="true" />
          Review Configuration
        </CardTitle>
        <CardDescription className="max-w-3xl">
          Customize how Code Reviewer analyzes your {prLabel} and the AI model
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
        <div className="max-w-3xl space-y-8">
          <CodeReviewComputeNotice
            organizationId={organizationId}
            repositoryType={platform}
            allocation={sandboxAllocation}
          />
          {configData?.actionRequired && (
            <CodeReviewActionRequiredAlert
              actionRequired={configData.actionRequired}
              organizationId={organizationId}
              compact
            />
          )}

          {!canManage && (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertTitle className="line-clamp-none">Read-only configuration</AlertTitle>
              <AlertDescription>
                Only organization owners, admins, and billing managers can change Code Reviewer
                settings.
              </AlertDescription>
            </Alert>
          )}

          {mutationError && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle className="line-clamp-none">
                Could not update Code Reviewer configuration
              </AlertTitle>
              <AlertDescription>{mutationError}</AlertDescription>
            </Alert>
          )}

          {/* Enable/Disable Toggle */}
          <div className="space-y-2">
            <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
              <label
                htmlFor="enable-agent"
                className="flex min-h-11 min-w-0 cursor-pointer items-center text-base font-semibold sm:min-h-9"
              >
                Enable AI Code Review
              </label>
              <Switch
                id="enable-agent"
                checked={effectiveIsEnabled}
                onCheckedChange={handleToggle}
                disabled={isMutationPending || !canManage}
                aria-describedby="enable-agent-description"
                className="shrink-0"
              />
            </div>
            <p id="enable-agent-description" className="text-muted-foreground text-sm font-normal">
              {coverageCopy.enableDescription}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                role="status"
                aria-live="polite"
                variant={coverageCopy.badgeVariant}
                data-testid="review-coverage-status"
              >
                {coverageCopy.badgeLabel}
              </Badge>
              <span className="text-muted-foreground text-sm font-normal">
                {coverageCopy.badgeDetail}
              </span>
            </div>
            {hasUnsavedScopeChanges && (
              <p
                className="text-muted-foreground text-sm font-normal"
                data-testid="unsaved-scope-note"
              >
                <span className="text-foreground font-medium">Unsaved scope changes:</span>{' '}
                automatic review coverage updates after you save.
              </p>
            )}
          </div>

          {skippedRepositoriesOnEnable.length > 0 && (
            <Alert variant="warning">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle className="line-clamp-none">
                {skippedRepositoriesOnEnable.length === 1
                  ? '1 repository was turned off while enabling Code Reviewer'
                  : `${skippedRepositoriesOnEnable.length} repositories were turned off while enabling Code Reviewer`}
              </AlertTitle>
              <AlertDescription>
                <p>
                  Code Reviewer is enabled for your other selected repositories. The{' '}
                  {skippedRepositoriesOnEnable.length === 1 ? 'repository' : 'repositories'} below
                  could not be set up and{' '}
                  {skippedRepositoriesOnEnable.length === 1 ? 'was' : 'were'} removed from your
                  selection:
                </p>
                <ul className="list-disc space-y-1 pl-4">
                  {skippedRepositoriesOnEnable.map(repo => (
                    <li key={repo.projectId}>
                      <span className="font-mono">{repo.repoFullName}</span>: {repo.reason}
                      {repo.webhookCleanupFailed
                        ? ' Managed webhook could not be removed automatically; delete it in GitLab or re-sync webhooks.'
                        : ''}
                    </li>
                  ))}
                </ul>
                <p>Fix access or project settings in GitLab, then select them again and save.</p>
              </AlertDescription>
            </Alert>
          )}

          {/* Configuration Fields */}
          <div className="space-y-6">
            {/* Organization compute choice. Personal settings never render it. */}
            {organizationId && (
              <CodeReviewComputeField
                organizationId={organizationId}
                repositoryType={platform}
                savedAllocation={configData?.sandboxAllocation ?? null}
                value={sandboxAllocation}
                onChange={setSandboxAllocation}
                disabled={!canManage}
                variant="divider"
              />
            )}
            {/* Review scope — which repositories get automatic reviews. Adding or removing
                a per-repository override below never changes this list. */}
            <section
              aria-labelledby="review-scope-heading"
              className="space-y-4 border-t border-border pt-6"
            >
              <div className="space-y-1">
                <h3 id="review-scope-heading" className="text-base font-semibold">
                  Review scope
                </h3>
                <p className="text-muted-foreground text-sm">{coverageCopy.scopeDescription}</p>
              </div>

              {capabilities.selectionModePicker && (
                <RadioGroup
                  value={effectiveRepositorySelectionMode}
                  onValueChange={value => setRepositorySelectionMode(value as 'all' | 'selected')}
                  disabled={!canManage}
                  className="gap-3"
                >
                  <div className="flex min-h-11 items-start gap-3 sm:min-h-9">
                    <RadioGroupItem
                      value="all"
                      id="review-scope-all"
                      className="mt-0.5 shrink-0"
                      aria-describedby="review-scope-all-description"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <label
                        htmlFor="review-scope-all"
                        className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm font-medium sm:min-h-9"
                      >
                        All repositories
                      </label>
                      <span
                        id="review-scope-all-description"
                        className="text-muted-foreground text-sm font-normal"
                      >
                        Review every repository the {platformLabel} integration can access,
                        including repositories added later.
                      </span>
                    </div>
                  </div>
                  <div className="flex min-h-11 items-start gap-3 sm:min-h-9">
                    <RadioGroupItem
                      value="selected"
                      id="review-scope-selected"
                      className="mt-0.5 shrink-0"
                      aria-describedby="review-scope-selected-description"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <label
                        htmlFor="review-scope-selected"
                        className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm font-medium sm:min-h-9"
                      >
                        Only selected repositories
                      </label>
                      <span
                        id="review-scope-selected-description"
                        className="text-muted-foreground text-sm font-normal"
                      >
                        Review only the repositories you choose below.
                      </span>
                    </div>
                  </div>
                </RadioGroup>
              )}

              {showEmptySelectionWarning && (
                <Alert variant="warning">
                  <AlertCircle className="h-4 w-4" aria-hidden="true" />
                  <AlertTitle className="line-clamp-none">No repositories selected</AlertTitle>
                  <AlertDescription>
                    {hasUnsavedScopeChanges
                      ? capabilities.selectionModePicker
                        ? `You chose Only selected repositories with no accessible repositories selected. After you save, no ${prLabel} will be reviewed automatically until at least one repository is selected.`
                        : `No accessible repositories are selected. After you save, no ${prLabel} will be reviewed automatically until at least one repository is selected.`
                      : capabilities.selectionModePicker
                        ? `No repositories are chosen under Only selected repositories, so no ${prLabel} will be reviewed automatically until at least one accessible repository is selected.`
                        : `No accessible repositories are selected, so no ${prLabel} will be reviewed automatically until at least one repository is selected.`}
                  </AlertDescription>
                </Alert>
              )}

              <div className="space-y-3">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0">
                    <Label>Repositories</Label>
                    <p className="text-muted-foreground text-sm">
                      {coverageCopy.repositoriesDescription}
                    </p>
                  </div>
                  {repositoriesData?.integrationInstalled && coverageState !== 'disconnected' && (
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground text-xs">
                        Last synced:{' '}
                        {repositoriesData.syncedAt
                          ? formatDistanceToNow(new Date(repositoriesData.syncedAt), {
                              addSuffix: true,
                            })
                          : 'Never'}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label="Refresh repositories"
                        onClick={refreshRepositories}
                        disabled={isRefreshingRepos || isLoadingRepositories || !canManage}
                        className="min-h-11 min-w-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9 sm:min-w-9"
                      >
                        <RefreshCw
                          className={cn(
                            'h-4 w-4',
                            isRefreshingRepos && 'animate-spin motion-reduce:animate-none'
                          )}
                          aria-hidden="true"
                        />
                      </Button>
                    </div>
                  )}
                </div>

                {coverageState === 'partial' && (
                  <Alert variant="warning">
                    <AlertCircle className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">
                      Some repositories could not be loaded
                    </AlertTitle>
                    <AlertDescription className="space-y-3">
                      <p>
                        Showing the repositories {platformLabel} could access. Refresh to confirm
                        the full list and review coverage.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                        disabled={isRefreshingRepos || isFetchingRepositories}
                        aria-busy={isRefreshingRepos || isFetchingRepositories || undefined}
                        onClick={() =>
                          void (canManage ? refreshRepositories() : refetchRepositories())
                        }
                      >
                        <RefreshCw
                          className={cn(
                            'h-4 w-4',
                            (isRefreshingRepos || isFetchingRepositories) &&
                              'animate-spin motion-reduce:animate-none'
                          )}
                          aria-hidden="true"
                        />
                        {isRefreshingRepos || isFetchingRepositories
                          ? 'Refreshing...'
                          : 'Try again'}
                      </Button>
                    </AlertDescription>
                  </Alert>
                )}

                {coverageState === 'disconnected' ? (
                  <Alert variant="warning">
                    <AlertCircle className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">
                      {platformLabel} integration is not connected
                    </AlertTitle>
                    <AlertDescription>
                      {`Please connect ${platformLabel} in the Integrations page to configure repository selection.`}
                    </AlertDescription>
                  </Alert>
                ) : coverageState === 'loading' ? (
                  <Alert role="status" aria-live="polite">
                    <Loader2
                      className="h-4 w-4 animate-spin motion-reduce:animate-none"
                      aria-hidden="true"
                    />
                    <AlertTitle className="line-clamp-none">Loading repositories</AlertTitle>
                    <AlertDescription>
                      Fetching the repositories {platformLabel} can access...
                    </AlertDescription>
                  </Alert>
                ) : coverageState === 'error' ? (
                  <Alert variant="destructive">
                    <AlertCircle className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">Could not load repositories</AlertTitle>
                    <AlertDescription className="space-y-3">
                      <p>
                        {retryableRepositoriesError
                          ? queryErrorMessage(
                              repositoriesError,
                              `Failed to load ${platformLabel} repositories.`
                            )
                          : nonRetryableQueryErrorMessage(
                              repositoriesError,
                              'You do not have access to this repository list. Check your permissions or ask an organization administrator.'
                            )}
                      </p>
                      {retryableRepositoriesError ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                          disabled={isRefreshingRepos || isFetchingRepositories}
                          aria-busy={isRefreshingRepos || isFetchingRepositories || undefined}
                          onClick={() =>
                            void (canManage ? refreshRepositories() : refetchRepositories())
                          }
                        >
                          <RefreshCw
                            className={cn(
                              'h-4 w-4',
                              (isRefreshingRepos || isFetchingRepositories) &&
                                'animate-spin motion-reduce:animate-none'
                            )}
                            aria-hidden="true"
                          />
                          {isRefreshingRepos || isFetchingRepositories
                            ? 'Refreshing...'
                            : 'Try again'}
                        </Button>
                      ) : null}
                    </AlertDescription>
                  </Alert>
                ) : selectableRepositories.length === 0 ? (
                  <Alert variant="warning">
                    <AlertCircle className="h-4 w-4" aria-hidden="true" />
                    <AlertTitle className="line-clamp-none">No repositories found</AlertTitle>
                    <AlertDescription>
                      Please ensure the {platformLabel} {isGitLab ? 'integration' : 'App'} has
                      access to your repositories.
                    </AlertDescription>
                  </Alert>
                ) : effectiveRepositorySelectionMode === 'selected' ? (
                  <RepositoryMultiSelect
                    repositories={selectableRepositories}
                    selectedIds={effectiveSelectedRepositoryIds}
                    onSelectionChange={setSelectedRepositoryIds}
                    disabled={!canManage}
                  />
                ) : null}
              </div>

              {/* GitLab Webhook Configuration */}
              {showGitLabWebhookConfiguration && (
                <div className="space-y-4 border-t border-border pt-6">
                  <div className="flex items-center gap-2">
                    <Webhook className="text-muted-foreground h-4 w-4" />
                    <Label>Webhook Configuration</Label>
                  </div>
                  <div className="flex min-h-11 items-start gap-3 sm:min-h-9">
                    <Checkbox
                      id="auto-configure-webhooks"
                      checked={autoConfigureWebhooks}
                      onCheckedChange={checked => setAutoConfigureWebhooks(checked === true)}
                      disabled={!canManage}
                      aria-describedby="auto-configure-webhooks-description"
                      className="mt-0.5 shrink-0"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <label
                        htmlFor="auto-configure-webhooks"
                        className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm leading-none font-medium sm:min-h-9"
                      >
                        Automatically configure webhooks
                      </label>
                      <span
                        id="auto-configure-webhooks-description"
                        className="text-muted-foreground text-sm font-normal"
                      >
                        Webhooks will be created when repositories are added and removed when they
                        are deselected.
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleSetupWebhooks}
                      disabled={isMutationPending || !canManage}
                      className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                    >
                      {isReconcilePending ? 'Setting up webhooks...' : 'Set up webhooks'}
                    </Button>
                    <p className="text-muted-foreground text-sm">
                      Uses the saved repository selection and does not change which repositories are
                      reviewed. With no repositories selected it removes the tracked webhooks.
                    </p>
                  </div>

                  {/* Webhook Sync Result */}
                  {webhookSyncResult && (
                    <div className="mt-3">
                      {webhookSyncResult.errors.length > 0 ? (
                        <Alert variant="destructive">
                          <AlertCircle className="h-4 w-4" />
                          <AlertTitle className="line-clamp-none">
                            Webhook Configuration Errors
                          </AlertTitle>
                          <AlertDescription>
                            <p className="mb-2">
                              Some webhooks could not be configured. Use Set up webhooks to try
                              again, or configure them manually.
                            </p>
                            <ul className="list-disc pl-4 text-sm">
                              {webhookSyncResult.errors.map((err, idx) => (
                                <li key={idx}>
                                  Project {err.projectId}: {err.error}
                                </li>
                              ))}
                            </ul>
                          </AlertDescription>
                        </Alert>
                      ) : (
                        (webhookSyncResult.created > 0 ||
                          webhookSyncResult.updated > 0 ||
                          webhookSyncResult.deleted > 0) && (
                          <Alert>
                            <CheckCircle2 className="h-4 w-4" />
                            <AlertTitle className="line-clamp-none">Webhooks Configured</AlertTitle>
                            <AlertDescription>
                              {webhookSyncResult.created > 0 && (
                                <span className="mr-3">{webhookSyncResult.created} created</span>
                              )}
                              {webhookSyncResult.updated > 0 && (
                                <span className="mr-3">{webhookSyncResult.updated} updated</span>
                              )}
                              {webhookSyncResult.deleted > 0 && (
                                <span>{webhookSyncResult.deleted} removed</span>
                              )}
                            </AlertDescription>
                          </Alert>
                        )
                      )}
                    </div>
                  )}

                  {/* Manual Webhook Setup - Expandable Section */}
                  <div className="mt-4">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setShowManualWebhookSetup(!showManualWebhookSetup)}
                      className="text-muted-foreground hover:text-foreground flex h-auto min-h-11 items-center gap-2 p-0 text-sm focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                    >
                      <ChevronDown
                        className={cn(
                          'h-4 w-4 transition-transform motion-reduce:transition-none',
                          showManualWebhookSetup && 'rotate-180'
                        )}
                        aria-hidden="true"
                      />
                      {showManualWebhookSetup ? 'Hide' : 'Show'} manual webhook setup instructions
                    </Button>

                    {showManualWebhookSetup && (
                      <div className="bg-surface-inset mt-4 space-y-4 rounded-lg p-4">
                        <p className="text-muted-foreground text-sm">
                          If automatic webhook configuration fails or you prefer to configure
                          webhooks manually, use the following details:
                        </p>

                        {/* Webhook URL */}
                        <div className="space-y-2">
                          <span className="text-sm font-medium">Webhook URL</span>
                          <div className="flex items-center gap-2">
                            <code className="bg-muted flex-1 rounded px-3 py-2 font-mono text-sm break-all">
                              {webhookUrl}
                            </code>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={handleCopyWebhookUrl}
                              aria-label="Copy webhook URL"
                              className="min-h-11 min-w-11 shrink-0 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9 sm:min-w-9"
                            >
                              {copiedWebhookUrl ? (
                                <Check className="text-status-success h-4 w-4" aria-hidden="true" />
                              ) : (
                                <Copy className="h-4 w-4" aria-hidden="true" />
                              )}
                            </Button>
                          </div>
                        </div>

                        {/* Secret Token */}
                        <div className="space-y-2">
                          <span className="text-sm font-medium">Secret Token</span>
                          {regeneratedSecret ? (
                            <>
                              <div className="flex items-center gap-2">
                                <code className="bg-muted flex-1 rounded px-3 py-2 font-mono text-sm break-all">
                                  {regeneratedSecret}
                                </code>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={handleCopyRegeneratedSecret}
                                  aria-label="Copy regenerated webhook secret"
                                  className="min-h-11 min-w-11 shrink-0 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9 sm:min-w-9"
                                >
                                  {copiedWebhookSecret ? (
                                    <Check
                                      className="text-status-success h-4 w-4"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Copy className="h-4 w-4" aria-hidden="true" />
                                  )}
                                </Button>
                              </div>
                              <div className="border-status-warning-border bg-status-warning-surface rounded-md border p-2">
                                <p className="text-status-warning text-xs">
                                  <strong>Important:</strong> Copy this secret now! It won't be
                                  shown again. Update your GitLab webhook settings with this new
                                  secret.
                                </p>
                              </div>
                            </>
                          ) : (
                            <p className="text-muted-foreground text-sm">
                              No webhook secret configured. Click regenerate to create one.
                            </p>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={handleRegenerateSecret}
                            disabled={regenerateSecretMutation.isPending || !canManage}
                            className="mt-2 min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                          >
                            <RefreshCw
                              className={cn(
                                'mr-2 h-4 w-4',
                                regenerateSecretMutation.isPending &&
                                  'animate-spin motion-reduce:animate-none'
                              )}
                              aria-hidden="true"
                            />
                            {regenerateSecretMutation.isPending
                              ? 'Regenerating...'
                              : 'Regenerate Secret'}
                          </Button>
                        </div>

                        {/* Setup Instructions */}
                        <div className="bg-surface-background rounded-md p-3">
                          <p className="text-foreground text-sm">
                            <strong>Setup Instructions:</strong>
                          </p>
                          <ol className="text-muted-foreground mt-2 list-inside list-decimal space-y-1 text-sm">
                            <li>Go to your GitLab project → Settings → Webhooks</li>
                            <li>Paste the Webhook URL above</li>
                            <li>Add the Secret Token for security</li>
                            <li>Select &quot;Merge request events&quot; as the trigger</li>
                            <li>Click &quot;Add webhook&quot;</li>
                          </ol>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </section>

            {/* Global defaults — inherited by every repository without an override below. */}
            <div className="space-y-1 border-t border-border pt-6">
              <h3 className="text-base font-semibold">Global defaults</h3>
              <p className="text-muted-foreground text-sm">
                Applied to every repository unless a repository overrides them below.
              </p>
            </div>

            {/* Default AI Model Selection */}
            <ModelCombobox
              label="Default AI Model"
              models={modelOptions}
              value={selectedModel}
              onValueChange={setSelectedModel}
              isLoading={isLoadingModels}
              disabled={!canManage}
              helperText="Applies to all repositories unless overridden below"
              className="min-h-11 sm:min-h-9"
            />

            {/* Thinking Effort — only shown when the model supports variants */}
            {availableVariants.length > 0 && (
              <div className="space-y-2">
                <Label>Thinking Effort</Label>
                <Select
                  value={thinkingEffort ?? '__default__'}
                  onValueChange={v => setThinkingEffort(v === '__default__' ? null : v)}
                  disabled={!canManage}
                >
                  <SelectTrigger className="min-h-11 w-full sm:min-h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">Default</SelectItem>
                    {availableVariants.map(variant => (
                      <SelectItem key={variant} value={variant}>
                        {thinkingEffortLabel(variant)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-sm">
                  Configure the model&apos;s reasoning intensity
                </p>
              </div>
            )}

            <div className="space-y-2">
              <Label>PR Gate Threshold</Label>
              <Select
                value={gateThreshold}
                onValueChange={v => {
                  const option = GATE_THRESHOLD_OPTIONS.find(option => option.value === v);
                  if (option) setGateThreshold(option.value);
                }}
                disabled={!canManage}
              >
                <SelectTrigger className="min-h-11 w-full sm:min-h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {GATE_THRESHOLD_OPTIONS.map(option => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-sm">
                Controls when the PR status check reports a failure based on review findings
              </p>
            </div>

            {/* Review Style */}
            <div className="space-y-3 border-t border-border pt-6">
              <Label>Review Style</Label>
              <RadioGroup
                value={reviewStyle}
                onValueChange={value => setReviewStyle(value as ReviewStyle)}
                disabled={!canManage}
              >
                {REVIEW_STYLES.map(style => (
                  <div key={style.value} className="flex min-h-11 items-start gap-3 sm:min-h-9">
                    <RadioGroupItem
                      value={style.value}
                      id={style.value}
                      className="mt-0.5 shrink-0"
                      aria-describedby={`review-style-${style.value}-description`}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <label
                        htmlFor={style.value}
                        className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm font-medium sm:min-h-9"
                      >
                        {style.label}
                      </label>
                      <span
                        id={`review-style-${style.value}-description`}
                        className="text-muted-foreground text-sm font-normal"
                      >
                        {style.description}
                      </span>
                    </div>
                  </div>
                ))}
              </RadioGroup>
            </div>

            <div className="space-y-2 border-t border-border pt-6">
              <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
                <label
                  htmlFor="use-review-md"
                  className="flex min-h-11 min-w-0 cursor-pointer items-center text-base font-semibold sm:min-h-9"
                >
                  Use REVIEW.md
                </label>
                <Switch
                  id="use-review-md"
                  checked={useReviewMd}
                  onCheckedChange={setUseReviewMd}
                  disabled={isMutationPending || !canManage}
                  aria-describedby="use-review-md-description"
                  className="shrink-0"
                />
              </div>
              <p
                id="use-review-md-description"
                className="text-muted-foreground text-sm font-normal"
              >
                Load REVIEW.md from the base branch when present and use it for repository-specific
                review guidance.
              </p>
              <Link
                href={reviewMdGuideHref}
                className="text-link hover:text-link-hover inline-flex min-h-11 items-center rounded-sm text-sm transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none sm:min-h-9"
              >
                Learn about REVIEW.md
              </Link>
            </div>

            {!isGitLab && (
              <div className="space-y-2 border-t border-border pt-6">
                <Label htmlFor="review-guideline-sources">
                  Allowed guideline source repositories
                </Label>
                <Textarea
                  id="review-guideline-sources"
                  value={guidelineSourcesInput}
                  onChange={event => setGuidelineSourcesInput(event.target.value)}
                  onBlur={() => {
                    const sources = parseGuidelineSourceRepositories(guidelineSourcesInput);
                    setGuidelineSourcesError(sources.success ? '' : sources.error);
                  }}
                  placeholder="acme/review-guidelines"
                  rows={3}
                  disabled={isMutationPending || !canManage}
                  aria-invalid={!!guidelineSourcesError}
                  aria-describedby="review-guideline-sources-help review-guideline-sources-error"
                />
                <p id="review-guideline-sources-help" className="text-muted-foreground text-sm">
                  Allow REVIEW.md extends imports from these GitHub repositories. Enter one
                  owner/repo per line. Each source must belong to the same GitHub account as the
                  reviewed repository, and the GitHub App installation must have access to it. An
                  empty list blocks all imports.
                </p>
                <p
                  id="review-guideline-sources-error"
                  className="text-destructive text-sm"
                  role="alert"
                >
                  {guidelineSourcesError}
                </p>
              </div>
            )}

            {/* GitHub only: bot detection relies on the GitHub-authoritative user.type, which
                GitLab/Bitbucket webhooks do not provide, so the toggle is hidden there. */}
            {capabilities.skipBotPullRequests && (
              <div className="space-y-2 border-t border-border pt-6">
                <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
                  <label
                    htmlFor="skip-bot-prs"
                    className="flex min-h-11 min-w-0 cursor-pointer items-center text-base font-semibold sm:min-h-9"
                  >
                    Skip pull requests from bots
                  </label>
                  <Switch
                    id="skip-bot-prs"
                    checked={skipBotPullRequests}
                    onCheckedChange={setSkipBotPullRequests}
                    disabled={isMutationPending || !canManage}
                    aria-describedby="skip-bot-prs-description"
                    className="shrink-0"
                  />
                </div>
                <p
                  id="skip-bot-prs-description"
                  className="text-muted-foreground text-sm font-normal"
                >
                  Do not run automated reviews on {prLabel} opened by bot accounts (for example
                  Dependabot or Renovate). Turn this off to review bot {prLabel} too.
                </p>
              </div>
            )}

            {/* Offered only where the review adapter can resolve its own threads with
                the integration credential. Bitbucket workspace tokens carry no
                immutable user identity, so it is not shown there. */}
            {supportsAutoResolveFixedThreads(platform) && (
              <div className="space-y-2 border-t border-border pt-6">
                <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
                  <label
                    htmlFor="auto-resolve-fixed-threads"
                    className="flex min-h-11 min-w-0 cursor-pointer items-center text-base font-semibold sm:min-h-9"
                  >
                    Resolve fixed review threads
                  </label>
                  <Switch
                    id="auto-resolve-fixed-threads"
                    checked={autoResolveFixedThreads}
                    onCheckedChange={setAutoResolveFixedThreads}
                    disabled={isMutationPending || !canManage}
                    aria-describedby="auto-resolve-fixed-threads-description"
                    className="shrink-0"
                  />
                </div>
                <p
                  id="auto-resolve-fixed-threads-description"
                  className="text-muted-foreground text-sm font-normal"
                >
                  When a later review confirms an earlier Kilo finding is fixed, resolve that review
                  thread.{' '}
                  {isGitLab
                    ? 'Only automatic reviews resolve threads; a manual review leaves them open.'
                    : 'This includes a manual review that publishes to the pull request.'}{' '}
                  Threads with replies, threads from other authors, and findings without certain
                  evidence stay open.
                </p>
              </div>
            )}

            {/* Focus Areas (global) */}
            <div className="space-y-3 border-t border-border pt-6">
              <Label>Focus Areas</Label>
              <p className="text-muted-foreground text-sm">
                Select specific areas for the agent to pay special attention to
              </p>
              <div className="space-y-3">
                {FOCUS_AREAS.map(area => (
                  <div key={area.id} className="flex min-h-11 items-start gap-3 sm:min-h-9">
                    <Checkbox
                      id={area.id}
                      checked={focusAreas.includes(area.id)}
                      onCheckedChange={() => handleFocusAreaToggle(area.id)}
                      disabled={!canManage}
                      aria-describedby={`focus-area-${area.id}-description`}
                      className="mt-0.5 shrink-0"
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <label
                        htmlFor={area.id}
                        className="flex min-h-11 min-w-0 cursor-pointer items-center text-sm leading-none font-medium sm:min-h-9"
                      >
                        {area.label}
                      </label>
                      <span
                        id={`focus-area-${area.id}-description`}
                        className="text-muted-foreground text-sm font-normal"
                      >
                        {area.description}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Custom Instructions (global) — deprecated, only shown to configs that already use it */}
            {showCustomInstructions && (
              <div className="space-y-3 border-t border-border pt-6">
                <Label htmlFor="custom-instructions">Custom Instructions (Optional)</Label>
                <Textarea
                  id="custom-instructions"
                  placeholder="e.g., 'Always check for TypeScript strict mode compliance' or 'Focus on React best practices'"
                  value={customInstructions}
                  onChange={e => setCustomInstructions(e.target.value)}
                  rows={4}
                  disabled={!canManage}
                  className="resize-none"
                />
                <p className="text-muted-foreground text-sm">
                  Custom Instructions is planned for deprecation. Move these guidelines into a
                  REVIEW.md file in your repository instead.{' '}
                  <Link
                    href={reviewMdGuideHref}
                    className="text-link hover:text-link-hover inline-flex min-h-11 items-center underline-offset-2 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none sm:min-h-9"
                  >
                    Learn about REVIEW.md
                  </Link>
                </p>
                {conversionUiEnabled && (
                  <div className="space-y-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setConversionDialogOpen(true)}
                      disabled={
                        !canManage ||
                        !hasSavedCustomInstructions ||
                        hasUnsavedCustomInstructionEdits
                      }
                      className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
                    >
                      <Sparkles className="mr-2 h-4 w-4" aria-hidden="true" />
                      Help me automate the conversion
                    </Button>
                    {hasUnsavedCustomInstructionEdits ? (
                      <p className="text-muted-foreground text-sm">
                        Save your changes first. The conversion uses your saved Custom Instructions.
                      </p>
                    ) : !hasSavedCustomInstructions ? (
                      <p className="text-muted-foreground text-sm">
                        Add and save Custom Instructions above to convert them.
                      </p>
                    ) : null}
                  </div>
                )}
              </div>
            )}

            <div className="border-t border-border pt-6">
              <GlobalSkipBranchesEditor
                excludedBaseBranches={excludedBaseBranches}
                onExcludedBaseBranchesChange={setExcludedBaseBranches}
                repositoryEntryCount={
                  repositoryExcludedBaseBranches.filter(entry => entry.branches.length > 0).length
                }
                disabled={isMutationPending || !canManage}
              />
            </div>

            {/* Shared council settings — one place for every council-enabled repository. */}
            {councilAvailableForOwner && councilCardEnabled && (
              <div className="space-y-4 border-t border-border pt-6">
                <div className="space-y-0.5">
                  <h3 className="text-base font-semibold">Council review settings</h3>
                  <p className="text-muted-foreground text-sm">
                    Shared by every repository with council review enabled. Turn council review on
                    for a repository below.
                  </p>
                </div>
                <CouncilSpecialistPicker
                  selections={councilSelections}
                  onChange={setCouncilSelections}
                  modelOptions={modelOptions}
                  isLoadingModels={isLoadingModels}
                  isCatalogLoaded={isCatalogLoaded}
                  disabled={isMutationPending || !canManage}
                  defaultModelSlug={selectedModel}
                />
                <div className="space-y-2">
                  <Label htmlFor="council-aggregation">Governance decision</Label>
                  <Select
                    value={councilAggregation}
                    onValueChange={value =>
                      setCouncilAggregation(value as CouncilAggregationStrategy)
                    }
                    disabled={isMutationPending || !canManage}
                  >
                    <SelectTrigger id="council-aggregation" className="min-h-11 w-full sm:min-h-9">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {COUNCIL_AGGREGATION_STRATEGIES.map(strategy => (
                        <SelectItem key={strategy} value={strategy}>
                          {formatAggregationStrategy(strategy)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p
                    className={
                      councilBelowMin ? 'text-destructive text-sm' : 'text-muted-foreground text-sm'
                    }
                  >
                    Select {COUNCIL_MIN_SPECIALISTS}–4 specialists. {councilEnabledCount} selected.
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="council-required-labels">
                    Labels that trigger a council review (optional)
                  </Label>
                  <Input
                    id="council-required-labels"
                    value={councilRequiredLabelsInput}
                    onChange={event => setCouncilRequiredLabelsInput(event.target.value)}
                    placeholder="e.g. council, deep review"
                    disabled={isMutationPending || !canManage}
                    aria-describedby="council-required-labels-help"
                  />
                  <p id="council-required-labels-help" className="text-muted-foreground text-sm">
                    Separate labels with commas. When set, a repository with council enabled runs
                    council only for pull requests carrying at least one of these labels (matched
                    regardless of case). Other pull requests get a standard review. Leave blank to
                    run council on every eligible pull request.
                  </p>
                </div>
              </div>
            )}

            <RepositoryOverrideSection
              cards={overrideCards}
              repositories={selectableRepositories}
              inheritedModelSlug={selectedModel}
              inheritedThinkingEffort={thinkingEffort}
              models={modelOptions}
              isLoadingModels={isLoadingModels}
              councilAvailable={councilAvailableForOwner}
              disabled={isMutationPending || !canManage}
              onAddRepository={handleAddOverrideRepository}
              onRemoveRepository={handleRemoveOverrideRepository}
              onOverrideChange={handleOverrideChange}
              onBranchesChange={handleRepositoryBranchesChange}
              onCouncilChange={handleCouncilRepoToggle}
            />

            {/* Save Button */}
            <div className="flex justify-end border-t border-border pt-6">
              <Button
                variant={isIntegrationConnected ? 'default' : 'secondary'}
                onClick={handleSave}
                disabled={isMutationPending || !canManage}
                className="min-h-11 focus-visible:ring-[3px] focus-visible:ring-ring/50 sm:min-h-9"
              >
                <Save className="mr-2 h-4 w-4" aria-hidden="true" />
                {isSavePending ? 'Saving...' : 'Save Configuration'}
              </Button>
            </div>

            {conversionUiEnabled && (
              <ReviewMdConversionDialog
                open={conversionDialogOpen}
                onOpenChange={setConversionDialogOpen}
                organizationId={organizationId}
                platform={platform}
                repositories={conversionRepositories}
              />
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
