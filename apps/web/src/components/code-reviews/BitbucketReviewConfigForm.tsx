'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { formatDistanceToNow } from 'date-fns';
import { AlertCircle, Play, RefreshCw, Save, Settings2, ShieldCheck } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useOrganizationModels } from '@/components/cloud-agent/hooks/useOrganizationModels';
import { ModelCombobox } from '@/components/shared/ModelCombobox';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { createCodeReviewConfigDefaults, type ReviewStyle } from '@kilocode/app-shared/code-review';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { getModelVariants, thinkingEffortLabel } from '@/lib/code-reviews/core/model-variants';
import { useTRPC } from '@/lib/trpc/utils';
import type { ReviewConfigWire } from '@/routers/code-review-config-mapping';
import { RepositoryMultiSelect } from './RepositoryMultiSelect';
import { FOCUS_AREAS, REVIEW_STYLES } from './ReviewConfigForm';
import { CodeReviewComputeNotice } from './CodeReviewComputeNotice';
import { CodeReviewComputeField } from './CodeReviewComputeField';
import { GlobalSkipBranchesEditor } from './BranchExclusions';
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
import { repositoryIdKey, type RepositoryId } from '@/lib/code-reviews/core/repository-id';

type BitbucketReviewConfig = Pick<
  ReviewConfigWire<'organization'>,
  | 'reviewStyle'
  | 'focusAreas'
  | 'modelSlug'
  | 'thinkingEffort'
  | 'excludedBaseBranches'
  | 'repositoryExcludedBaseBranches'
  | 'sandboxAllocation'
> & {
  customInstructions: NonNullable<ReviewConfigWire<'organization'>['customInstructions']>;
  selectedRepositoryIds: Array<
    Extract<ReviewConfigWire<'organization'>['selectedRepositoryIds'][number], string>
  >;
  repositoryModelOverrides: Array<
    ReviewConfigWire<'organization'>['repositoryModelOverrides'][number] & { repositoryId: string }
  >;
};

type BitbucketReviewConfigFormProps = {
  organizationId: string;
};

function createDefaultConfig(): BitbucketReviewConfig {
  const defaults = createCodeReviewConfigDefaults<string>(PRIMARY_DEFAULT_MODEL);
  return {
    reviewStyle: defaults.reviewStyle,
    focusAreas: defaults.focusAreas,
    customInstructions: '',
    modelSlug: defaults.modelSlug,
    thinkingEffort: defaults.thinkingEffort,
    selectedRepositoryIds: defaults.selectedRepositoryIds,
    repositoryModelOverrides: defaults.repositoryModelOverrides,
    excludedBaseBranches: defaults.excludedBaseBranches,
    repositoryExcludedBaseBranches: defaults.repositoryExcludedBaseBranches,
    sandboxAllocation: defaults.sandboxAllocation,
  };
}

const noopCouncilChange = () => undefined;

function configFingerprint(config: BitbucketReviewConfig): string {
  return JSON.stringify({
    ...config,
    focusAreas: config.focusAreas.toSorted(),
    selectedRepositoryIds: config.selectedRepositoryIds.toSorted(),
    excludedBaseBranches: config.excludedBaseBranches.toSorted(),
    repositoryExcludedBaseBranches: config.repositoryExcludedBaseBranches
      .map(entry => ({ ...entry, branches: entry.branches.toSorted() }))
      .toSorted((left, right) =>
        String(left.repositoryId).localeCompare(String(right.repositoryId))
      ),
  });
}

export function BitbucketReviewConfigForm({ organizationId }: BitbucketReviewConfigFormProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const configQuery = useQuery(
    trpc.organizations.reviewAgent.getReviewConfig.queryOptions({
      organizationId,
      platform: 'bitbucket',
    })
  );
  const readinessQuery = useQuery(
    trpc.organizations.reviewAgent.getBitbucketReadiness.queryOptions({ organizationId })
  );
  const { modelOptions, isLoadingModels, isCatalogLoaded } = useOrganizationModels(
    organizationId,
    'shared_services'
  );
  const [draft, setDraft] = useState<BitbucketReviewConfig>(createDefaultConfig);
  const [baseline, setBaseline] = useState<BitbucketReviewConfig>(createDefaultConfig);
  // Repositories added under "Per-repository overrides" in this session. They are
  // not saved until they carry an override or a skip branch.
  const [draftRepositories, setDraftRepositories] = useState<
    Map<string, { id: string; full_name: string }>
  >(new Map());
  const [validationError, setValidationError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [manualReviewUrl, setManualReviewUrl] = useState('');
  const [manualReviewError, setManualReviewError] = useState<string | null>(null);
  // Custom instructions is deprecated in favour of REVIEW.md. The field is only
  // surfaced to configs that already have something stored in it, and stays
  // visible for the rest of the session even if the user clears it.
  const [showCustomInstructions, setShowCustomInstructions] = useState(false);
  // Fingerprint of the last server configuration applied to draft/baseline.
  // Refetches that leave every configuration field unchanged (such as toggling
  // isEnabled) return a fresh object identity but must not discard draft edits.
  const syncedConfigFingerprint = useRef<string | null>(null);
  // The organization whose configuration is currently in draft/baseline. The
  // fingerprint alone cannot distinguish two organizations whose saved configs
  // happen to match, so a change resets staged state before applying the new
  // organization's config.
  const syncedOrganizationId = useRef(organizationId);

  const toFormConfig = useCallback(
    (data: NonNullable<typeof configQuery.data>): BitbucketReviewConfig => ({
      reviewStyle: data.reviewStyle,
      focusAreas: data.focusAreas,
      customInstructions: data.customInstructions ?? '',
      modelSlug: data.modelSlug,
      thinkingEffort: data.thinkingEffort,
      selectedRepositoryIds: data.selectedRepositoryIds.filter(
        (repositoryId): repositoryId is string => typeof repositoryId === 'string'
      ),
      repositoryModelOverrides: (data.repositoryModelOverrides ?? []).flatMap(override =>
        typeof override.repositoryId === 'string'
          ? [
              {
                repositoryId: override.repositoryId,
                repoFullName: override.repoFullName,
                modelSlug: override.modelSlug,
                thinkingEffort: override.thinkingEffort ?? null,
              },
            ]
          : []
      ),
      excludedBaseBranches: data.excludedBaseBranches ?? [],
      repositoryExcludedBaseBranches: data.repositoryExcludedBaseBranches ?? [],
      sandboxAllocation: data.sandboxAllocation ?? null,
    }),
    []
  );

  const serverConfig = useMemo(
    () => (configQuery.data ? toFormConfig(configQuery.data) : null),
    [configQuery.data, toFormConfig]
  );
  const serverConfigFingerprint = useMemo(
    () => (serverConfig ? configFingerprint(serverConfig) : null),
    [serverConfig]
  );
  const draftFingerprint = useMemo(() => configFingerprint(draft), [draft]);
  const baselineFingerprint = useMemo(() => configFingerprint(baseline), [baseline]);

  const applyServerConfig = useCallback(
    (data: NonNullable<typeof configQuery.data>) => {
      if (data.customInstructions?.trim()) {
        setShowCustomInstructions(true);
      }
      const nextConfig = toFormConfig(data);
      syncedConfigFingerprint.current = configFingerprint(nextConfig);
      setDraft(nextConfig);
      setBaseline(nextConfig);
      setDraftRepositories(new Map());
    },
    [toFormConfig]
  );

  useEffect(() => {
    if (syncedOrganizationId.current !== organizationId) {
      syncedOrganizationId.current = organizationId;
      syncedConfigFingerprint.current = null;
      setDraft(createDefaultConfig());
      setBaseline(createDefaultConfig());
      setDraftRepositories(new Map());
      setShowCustomInstructions(false);
      setValidationError(null);
      setMutationError(null);
      setManualReviewUrl('');
      setManualReviewError(null);
    }
    if (!configQuery.data || !serverConfig || serverConfigFingerprint === null) return;
    if (syncedConfigFingerprint.current === serverConfigFingerprint) return;
    applyServerConfig(configQuery.data);
  }, [applyServerConfig, configQuery.data, organizationId, serverConfig, serverConfigFingerprint]);

  // A stored repository selection or reasoning level that the current cache or
  // model does not offer is surfaced as a notice. The draft keeps the stored
  // value, so the form reports saved state until the user applies the change.
  const listedRepositoryIds = useMemo(() => {
    const repositoryCache = readinessQuery.data?.repositoryCache;
    return new Set(repositoryCache?.repositories.map(repository => repository.id) ?? []);
  }, [readinessQuery.data]);
  const repositoryCacheStatus = readinessQuery.data?.repositoryCache.status;
  const unavailableRepositoryIds = useMemo(
    () =>
      repositoryCacheStatus === 'available'
        ? draft.selectedRepositoryIds.filter(repositoryId => !listedRepositoryIds.has(repositoryId))
        : [],
    [draft.selectedRepositoryIds, listedRepositoryIds, repositoryCacheStatus]
  );
  const listedSelectedRepositoryIds = useMemo(
    () => draft.selectedRepositoryIds.filter(repositoryId => listedRepositoryIds.has(repositoryId)),
    [draft.selectedRepositoryIds, listedRepositoryIds]
  );
  const selectedModelKnown = useMemo(
    () => modelOptions.some(model => model.id === draft.modelSlug),
    [draft.modelSlug, modelOptions]
  );
  const availableThinkingEfforts = useMemo(
    () => getModelVariants(modelOptions, draft.modelSlug),
    [draft.modelSlug, modelOptions]
  );
  const unavailableThinkingEffort =
    draft.thinkingEffort !== null &&
    isCatalogLoaded &&
    selectedModelKnown &&
    !availableThinkingEfforts.includes(draft.thinkingEffort)
      ? draft.thinkingEffort
      : null;

  const repositoryOptions = useMemo(
    () =>
      (readinessQuery.data?.repositoryCache.repositories ?? []).map(repository => ({
        id: repository.id,
        full_name: repository.fullName,
      })),
    [readinessQuery.data?.repositoryCache.repositories]
  );

  const repositories = useMemo(
    () =>
      (readinessQuery.data?.repositoryCache.repositories ?? []).map(repository => ({
        id: repository.id,
        name: repository.name,
        full_name: repository.fullName,
        private: repository.private,
      })),
    [readinessQuery.data?.repositoryCache.repositories]
  );

  const handleRepositorySelectionChange = useCallback(
    (selectedRepositoryIds: string[]) => {
      setValidationError(null);
      setDraft(current => ({
        ...current,
        selectedRepositoryIds: [
          ...selectedRepositoryIds,
          ...current.selectedRepositoryIds.filter(
            repositoryId => !listedRepositoryIds.has(repositoryId)
          ),
        ],
      }));
    },
    [listedRepositoryIds]
  );

  const mergedRepositoryBranchEntries = useMemo(
    () => mergeRepositoryBranchEntries(draft.repositoryExcludedBaseBranches),
    [draft.repositoryExcludedBaseBranches]
  );
  const branchEntriesById = useMemo(
    () =>
      new Map(
        mergedRepositoryBranchEntries.map(entry => [
          repositoryIdKey(entry.repositoryId),
          entry.branches,
        ])
      ),
    [mergedRepositoryBranchEntries]
  );
  const modelOverridesByRepositoryId = useMemo(() => {
    const overrides = new Map<string, BitbucketReviewConfig['repositoryModelOverrides'][number]>();
    for (const override of draft.repositoryModelOverrides) {
      const key = repositoryIdKey(override.repositoryId);
      if (!overrides.has(key)) overrides.set(key, override);
    }
    return overrides;
  }, [draft.repositoryModelOverrides]);

  // Cards come from the saved per-repository settings plus the repositories added in
  // this session. The review scope is not an input, so a scope edit can never add
  // or drop a saved override.
  const overrideCards = useMemo<RepositoryOverrideCardState[]>(() => {
    const cards: RepositoryOverrideCard[] = buildRepositoryOverrideCards(
      {
        modelOverrides: draft.repositoryModelOverrides.map(override => ({
          repositoryId: override.repositoryId,
          repoFullName: override.repoFullName,
        })),
        branchEntries: draft.repositoryExcludedBaseBranches,
        councilRepositoryIds: [],
        drafts: Array.from(draftRepositories.values()).map(repository => ({
          repositoryId: repository.id,
          repoFullName: repository.full_name,
        })),
      },
      {
        repositories: repositoryOptions,
        reviewAllRepositories: false,
        selectedRepositoryIds: draft.selectedRepositoryIds,
        repositoriesLoaded: readinessQuery.data?.repositoryCache.status === 'available',
      }
    );

    return cards.map((card): RepositoryOverrideCardState => {
      const override = modelOverridesByRepositoryId.get(repositoryIdKey(card.repositoryId));
      return {
        ...card,
        override: override ?? null,
        branches: branchEntriesById.get(repositoryIdKey(card.repositoryId)) ?? [],
        councilEnabled: false,
      };
    });
  }, [
    branchEntriesById,
    draft.repositoryExcludedBaseBranches,
    draft.repositoryModelOverrides,
    draft.selectedRepositoryIds,
    draftRepositories,
    modelOverridesByRepositoryId,
    readinessQuery.data?.repositoryCache.status,
    repositoryOptions,
  ]);

  const repositoryBranchEntryCount = useMemo(
    () => mergedRepositoryBranchEntries.filter(entry => entry.branches.length > 0).length,
    [mergedRepositoryBranchEntries]
  );

  const handleAddOverrideRepository = useCallback(
    (repository: { id: RepositoryId; full_name: string }) => {
      const repositoryId = repository.id;
      if (typeof repositoryId !== 'string') return;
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
    if (typeof repositoryId !== 'string') return;
    setDraft(current => ({
      ...current,
      repositoryModelOverrides: current.repositoryModelOverrides.filter(
        override => repositoryIdKey(override.repositoryId) !== repositoryIdKey(repositoryId)
      ),
      repositoryExcludedBaseBranches: current.repositoryExcludedBaseBranches.filter(
        entry => repositoryIdKey(entry.repositoryId) !== repositoryIdKey(repositoryId)
      ),
    }));
    setDraftRepositories(prev => {
      const next = new Map(prev);
      next.delete(repositoryIdKey(repositoryId));
      return next;
    });
  }, []);

  const handleOverrideChange = useCallback(
    (repositoryId: RepositoryId, value: RepositoryModelOverrideValue | null) => {
      if (typeof repositoryId !== 'string') return;
      setDraft(current => {
        const rest = current.repositoryModelOverrides.filter(
          override => repositoryIdKey(override.repositoryId) !== repositoryIdKey(repositoryId)
        );
        return {
          ...current,
          repositoryModelOverrides: value ? [...rest, { repositoryId, ...value }] : rest,
        };
      });
    },
    []
  );

  const handleRepositoryBranchesChange = useCallback(
    (repositoryId: RepositoryId, repoFullName: string, branches: string[]) => {
      setDraft(current => {
        const rest = current.repositoryExcludedBaseBranches.filter(
          entry => repositoryIdKey(entry.repositoryId) !== repositoryIdKey(repositoryId)
        );
        return {
          ...current,
          repositoryExcludedBaseBranches:
            branches.length === 0 ? rest : [...rest, { repositoryId, repoFullName, branches }],
        };
      });
    },
    []
  );

  // A save can normalize the submitted values (for example trimming custom
  // instructions) back to the stored config. Apply the refetched config instead
  // of relying on the fingerprint guard, which would keep the unnormalized draft
  // dirty when the server value matches the previous baseline.
  const syncConfigAfterSave = async () => {
    const result = await configQuery.refetch();
    if (result.isError || !result.data) return;
    applyServerConfig(result.data);
  };

  const invalidateBitbucketQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.reviewAgent.getBitbucketReadiness.queryKey({
          organizationId,
        }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.bitbucket.getStatus.queryKey({
          organizationId,
          includeRepositoriesPreview: false,
        }),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.bitbucket.listCachedRepositories.pathKey(),
      }),
      queryClient.invalidateQueries({
        queryKey: trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
          organizationId,
        }),
      }),
    ]);
  };

  const saveMutation = useMutation(
    trpc.organizations.reviewAgent.saveReviewConfig.mutationOptions({
      onSuccess: async () => {
        setMutationError(null);
        setValidationError(null);
        toast.success('Bitbucket Code Reviewer settings saved');
        await syncConfigAfterSave();
      },
      onError: error => {
        setMutationError(error.message);
      },
    })
  );

  // Settings-only saves use the field-merge patch, so they never resend the review
  // scope (an authorization input) or clear settings this form does not show.
  const patchMutation = useMutation(
    trpc.organizations.reviewAgent.patchReviewConfig.mutationOptions({
      onSuccess: async () => {
        setMutationError(null);
        setValidationError(null);
        toast.success('Bitbucket Code Reviewer settings saved');
        await syncConfigAfterSave();
      },
      onError: error => {
        setMutationError(error.message);
      },
    })
  );

  const toggleMutation = useMutation(
    trpc.organizations.reviewAgent.toggleReviewAgent.mutationOptions({
      onSuccess: async data => {
        setMutationError(null);
        toast.success(
          data.isEnabled ? 'Bitbucket Code Reviewer enabled' : 'Bitbucket Code Reviewer disabled'
        );
        await Promise.all([configQuery.refetch(), invalidateBitbucketQueries()]);
      },
      onError: error => {
        setMutationError(error.message);
      },
    })
  );

  const refreshRepositoriesMutation = useMutation(
    trpc.organizations.bitbucket.refreshRepositories.mutationOptions({
      onSuccess: async result => {
        if (result.status !== 'available') {
          setMutationError(
            'Bitbucket repositories could not be refreshed. Verify the token and try again.'
          );
          return;
        }
        setMutationError(null);
        toast.success('Bitbucket repositories refreshed');
        await invalidateBitbucketQueries();
      },
      onError: error => {
        setMutationError(error.message);
      },
    })
  );

  const manualReviewMutation = useMutation(
    trpc.organizations.reviewAgent.triggerBitbucketCodeReview.mutationOptions({
      onSuccess: async result => {
        setManualReviewError(null);
        setManualReviewUrl('');
        toast.success(
          result.status === 'queued'
            ? 'Bitbucket code review queued'
            : 'Bitbucket code review already exists',
          {
            description:
              result.status === 'queued'
                ? 'The review will appear in Jobs.'
                : 'A review for that pull request head already exists.',
          }
        );
        await queryClient.invalidateQueries(trpc.codeReviews.listForOrganization.pathFilter());
      },
      onError: error => {
        setManualReviewError(error.message);
        toast.error('Failed to start Bitbucket code review', {
          description: error.message,
        });
      },
    })
  );

  if (configQuery.isLoading || readinessQuery.isLoading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Review configuration</CardTitle>
          <CardDescription>Loading Bitbucket Code Reviewer settings...</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (configQuery.error || readinessQuery.error || !readinessQuery.data) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Code Reviewer settings are unavailable</AlertTitle>
        <AlertDescription>
          {configQuery.error?.message ??
            readinessQuery.error?.message ??
            'Refresh the page and try again.'}
        </AlertDescription>
      </Alert>
    );
  }

  const readiness = readinessQuery.data;
  const isEnabled = configQuery.data?.isEnabled ?? false;
  const isDirty = draftFingerprint !== baselineFingerprint;
  const hasRepositories = draft.selectedRepositoryIds.length > 0;
  const hasUnavailableRepositories = unavailableRepositoryIds.length > 0;
  const canEnable =
    readiness.canManage &&
    readiness.ready &&
    hasRepositories &&
    !hasUnavailableRepositories &&
    !isDirty;
  const repositoryCache = readiness.repositoryCache;

  let enableHint = 'Code Reviewer is ready to enable.';
  if (!readiness.canManage) {
    enableHint = 'An organization owner or billing manager can change this setting.';
  } else if (!readiness.ready) {
    enableHint = 'Replace the Workspace Access Token with the required Code Reviewer permissions.';
  } else if (hasUnavailableRepositories) {
    enableHint =
      'Remove the selected repositories that are no longer available before enabling Code Reviewer.';
  } else if (!hasRepositories) {
    enableHint = 'Select at least one repository and save changes before enabling.';
  } else if (isDirty) {
    enableHint = 'Save changes before enabling Code Reviewer.';
  }

  const handleSave = () => {
    setMutationError(null);
    if (hasUnavailableRepositories) {
      setValidationError(
        'Remove the selected repositories that are no longer available before saving changes.'
      );
      return;
    }
    // A scope change is an authorization input: it uses the full save, which also
    // re-ensures the workspace webhook. A settings-only save uses the field-merge
    // patch and never resends the review scope.
    const selectionChanged = repositorySelectionChanged(
      draft.selectedRepositoryIds,
      baseline.selectedRepositoryIds
    );
    if (selectionChanged && !hasRepositories) {
      setValidationError('Select at least one repository before saving changes.');
      return;
    }
    setValidationError(null);

    const overridePayload = buildRepositoryOverridePayload({
      modelOverrides: withCurrentRepositoryNames(draft.repositoryModelOverrides, repositoryOptions),
      branchEntries: withCurrentRepositoryNames(
        draft.repositoryExcludedBaseBranches,
        repositoryOptions
      ),
      councilEnabledRepositoryIds: [],
      includeCouncil: false,
    });
    const settings = {
      organizationId,
      platform: 'bitbucket' as const,
      reviewStyle: draft.reviewStyle,
      focusAreas: draft.focusAreas,
      ...(showCustomInstructions ? { customInstructions: draft.customInstructions.trim() } : {}),
      modelSlug: draft.modelSlug,
      thinkingEffort: draft.thinkingEffort,
      gateThreshold: 'off' as const,
      excludedBaseBranches: draft.excludedBaseBranches,
      repositoryModelOverrides: overridePayload.repositoryModelOverrides,
      repositoryExcludedBaseBranches: overridePayload.repositoryExcludedBaseBranches,
      disableReviewMd: true,
      ...(draft.sandboxAllocation !== baseline.sandboxAllocation
        ? { sandboxAllocation: draft.sandboxAllocation }
        : {}),
    };

    if (selectionChanged) {
      saveMutation.mutate({
        ...settings,
        repositorySelectionMode: 'selected',
        selectedRepositoryIds: draft.selectedRepositoryIds,
      });
      return;
    }
    patchMutation.mutate(settings);
  };

  const handleToggle = (checked: boolean) => {
    setMutationError(null);
    toggleMutation.mutate({
      organizationId,
      platform: 'bitbucket',
      isEnabled: checked,
    });
  };

  const handleRefreshRepositories = () => {
    if (!readiness.integrationId) return;
    refreshRepositoriesMutation.mutate({
      organizationId,
      integrationId: readiness.integrationId,
    });
  };

  const handleManualReview = () => {
    const pullRequestUrl = manualReviewUrl.trim();
    if (!pullRequestUrl) {
      setManualReviewError('Enter a Bitbucket pull request URL.');
      return;
    }
    setManualReviewError(null);
    manualReviewMutation.mutate({
      organizationId,
      pullRequestUrl,
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Settings2 className="size-5" />
          Review configuration
        </CardTitle>
        <CardDescription>
          Configure reviews for selected Bitbucket repositories. Settings can be saved while Code
          Reviewer is disabled.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-6"
          onSubmit={event => {
            event.preventDefault();
            handleSave();
          }}
        >
          <CodeReviewComputeNotice
            organizationId={organizationId}
            repositoryType="bitbucket"
            allocation={draft.sandboxAllocation}
          />
          <CodeReviewComputeField
            organizationId={organizationId}
            repositoryType="bitbucket"
            savedAllocation={configQuery.data?.sandboxAllocation ?? null}
            value={draft.sandboxAllocation}
            onChange={allocation =>
              setDraft(current => ({ ...current, sandboxAllocation: allocation }))
            }
          />
          <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <Label htmlFor="bitbucket-code-reviewer-enabled" className="type-body-lg font-medium">
                Enable Code Reviewer
              </Label>
              <p className="text-muted-foreground text-sm">
                {isEnabled ? 'New Bitbucket pull requests are reviewed automatically.' : enableHint}
              </p>
            </div>
            <Switch
              id="bitbucket-code-reviewer-enabled"
              checked={isEnabled}
              onCheckedChange={handleToggle}
              disabled={
                toggleMutation.isPending || !readiness.canManage || (!isEnabled && !canEnable)
              }
              aria-describedby="bitbucket-code-reviewer-enable-hint"
            />
            <span id="bitbucket-code-reviewer-enable-hint" className="sr-only">
              {enableHint}
            </span>
          </div>

          {mutationError && (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>Bitbucket Code Reviewer could not be updated</AlertTitle>
              <AlertDescription>{mutationError}</AlertDescription>
            </Alert>
          )}

          {/* Review scope — which repositories get automatic reviews. */}
          <section
            aria-labelledby="bitbucket-review-scope-heading"
            className="space-y-4 rounded-lg border border-border p-4"
          >
            <div className="space-y-1">
              <h3 id="bitbucket-review-scope-heading" className="type-body-lg font-medium">
                Review scope
              </h3>
              <p className="text-muted-foreground text-sm">
                Choose which repositories get automatic reviews. A repository that leaves the scope
                keeps its per-repository settings below, and those settings apply again when it
                returns.
              </p>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-1">
                <Label>Repositories</Label>
                <p className="text-muted-foreground text-sm">
                  Select the repositories that should trigger automatic reviews.
                </p>
                {repositoryCache.syncedAt && (
                  <p className="text-muted-foreground text-xs">
                    Last synced{' '}
                    {formatDistanceToNow(new Date(repositoryCache.syncedAt), { addSuffix: true })}
                  </p>
                )}
              </div>
              {readiness.integrationId && (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={refreshRepositoriesMutation.isPending || !readiness.canManage}
                  onClick={handleRefreshRepositories}
                >
                  <RefreshCw
                    className={refreshRepositoriesMutation.isPending ? 'animate-spin' : undefined}
                  />
                  {refreshRepositoriesMutation.isPending ? 'Refreshing...' : 'Refresh repositories'}
                </Button>
              )}
            </div>

            {hasUnavailableRepositories && (
              <Alert variant="warning">
                <AlertCircle />
                <AlertTitle>
                  {unavailableRepositoryIds.length === 1
                    ? '1 selected repository is no longer available'
                    : `${unavailableRepositoryIds.length} selected repositories are no longer available`}
                </AlertTitle>
                <AlertDescription>
                  <p>
                    {unavailableRepositoryIds.length === 1
                      ? 'The Workspace Access Token can no longer see this repository, so it cannot be reviewed. Remove it from the selection to save your changes.'
                      : 'The Workspace Access Token can no longer see these repositories, so they cannot be reviewed. Remove them from the selection to save your changes.'}
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    className="min-h-11"
                    disabled={saveMutation.isPending || patchMutation.isPending}
                    onClick={() => {
                      setValidationError(null);
                      setDraft(current => ({
                        ...current,
                        selectedRepositoryIds: current.selectedRepositoryIds.filter(repositoryId =>
                          listedRepositoryIds.has(repositoryId)
                        ),
                      }));
                    }}
                  >
                    Remove unavailable repositories
                  </Button>
                </AlertDescription>
              </Alert>
            )}

            {repositoryCache.status === 'available' && repositories.length > 0 ? (
              <RepositoryMultiSelect<string>
                repositories={repositories}
                selectedIds={listedSelectedRepositoryIds}
                onSelectionChange={handleRepositorySelectionChange}
              />
            ) : (
              <Alert>
                <AlertCircle />
                <AlertTitle>No cached repositories</AlertTitle>
                <AlertDescription>
                  Refresh repositories after confirming the Workspace Access Token can read this
                  workspace.
                </AlertDescription>
              </Alert>
            )}
            {validationError && (
              <p className="text-destructive text-sm" role="alert">
                {validationError}
              </p>
            )}
          </section>

          {/* Global defaults — inherited by every repository without an override below. */}
          <section aria-labelledby="bitbucket-global-defaults-heading" className="space-y-6">
            <div className="space-y-1 border-t border-border pt-6">
              <h3 id="bitbucket-global-defaults-heading" className="type-body-lg font-medium">
                Global defaults
              </h3>
              <p className="text-muted-foreground text-sm">
                Applied to every repository unless a repository overrides them below.
              </p>
            </div>

            <ModelCombobox
              label="AI model"
              models={modelOptions}
              value={draft.modelSlug}
              onValueChange={modelSlug =>
                setDraft(current => {
                  // Picking the model that is already selected is not a change:
                  // a stored reasoning level the model does not list stays until
                  // the user resets it. Switching model can drop it, and that
                  // normalization rides the user's own edit so Save never posts
                  // a pair the model does not offer.
                  if (modelSlug === current.modelSlug) return current;
                  const variants = getModelVariants(modelOptions, modelSlug);
                  return {
                    ...current,
                    modelSlug,
                    thinkingEffort:
                      current.thinkingEffort === null || variants.includes(current.thinkingEffort)
                        ? current.thinkingEffort
                        : null,
                  };
                })
              }
              isLoading={isLoadingModels}
              helperText="Choose the model used for Bitbucket pull request reviews."
            />

            {(availableThinkingEfforts.length > 0 || unavailableThinkingEffort !== null) && (
              <div className="space-y-2">
                <Label htmlFor="bitbucket-thinking-effort">Thinking effort</Label>
                <Select
                  value={draft.thinkingEffort ?? '__default__'}
                  onValueChange={value =>
                    setDraft(current => ({
                      ...current,
                      thinkingEffort: value === '__default__' ? null : value,
                    }))
                  }
                >
                  <SelectTrigger id="bitbucket-thinking-effort" className="h-11 w-full sm:h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default__">Default</SelectItem>
                    {availableThinkingEfforts.map(effort => (
                      <SelectItem key={effort} value={effort}>
                        {thinkingEffortLabel(effort)}
                      </SelectItem>
                    ))}
                    {unavailableThinkingEffort !== null && (
                      <SelectItem value={unavailableThinkingEffort} disabled>
                        {thinkingEffortLabel(unavailableThinkingEffort)} (unavailable)
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
                <p className="text-muted-foreground text-sm">
                  Configure the model&apos;s reasoning intensity.
                </p>
              </div>
            )}

            <div className="space-y-3 border-t border-border pt-6">
              <Label>Review style</Label>
              <RadioGroup
                value={draft.reviewStyle}
                onValueChange={reviewStyle =>
                  setDraft(current => ({ ...current, reviewStyle: reviewStyle as ReviewStyle }))
                }
                className="gap-3"
              >
                {REVIEW_STYLES.map(style => {
                  const id = `bitbucket-review-style-${style.value}`;
                  return (
                    <div key={style.value} className="flex items-start gap-3">
                      <RadioGroupItem value={style.value} id={id} />
                      <div className="space-y-1">
                        <Label htmlFor={id}>{style.label}</Label>
                        <p className="text-muted-foreground text-sm">{style.description}</p>
                      </div>
                    </div>
                  );
                })}
              </RadioGroup>
            </div>

            <div className="space-y-3 border-t border-border pt-6">
              <div className="space-y-1">
                <Label>Focus areas</Label>
                <p className="text-muted-foreground text-sm">
                  Select areas that need extra attention.
                </p>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {FOCUS_AREAS.map(area => {
                  const id = `bitbucket-focus-area-${area.id}`;
                  return (
                    <div key={area.id} className="flex items-start gap-3">
                      <Checkbox
                        id={id}
                        checked={draft.focusAreas.includes(area.id)}
                        onCheckedChange={() =>
                          setDraft(current => ({
                            ...current,
                            focusAreas: current.focusAreas.includes(area.id)
                              ? current.focusAreas.filter(focusArea => focusArea !== area.id)
                              : [...current.focusAreas, area.id],
                          }))
                        }
                      />
                      <div className="space-y-1">
                        <Label htmlFor={id}>{area.label}</Label>
                        <p className="text-muted-foreground text-sm">{area.description}</p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Deprecated — only shown to configs that already have custom instructions stored. */}
            {showCustomInstructions && (
              <div className="space-y-2 border-t border-border pt-6">
                <Label htmlFor="bitbucket-custom-instructions">
                  Custom instructions (optional)
                </Label>
                <Textarea
                  id="bitbucket-custom-instructions"
                  value={draft.customInstructions}
                  onChange={event =>
                    setDraft(current => ({ ...current, customInstructions: event.target.value }))
                  }
                  placeholder="Add repository-specific review guidance for your team."
                  rows={4}
                  className="resize-none"
                />
                <p className="text-muted-foreground text-sm">
                  Custom Instructions is planned for deprecation. Move these guidelines into a
                  REVIEW.md file in your repository instead.{' '}
                  <Link
                    href={`/organizations/${organizationId}/code-reviews/review-md`}
                    className="text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline"
                  >
                    Learn about REVIEW.md
                  </Link>
                </p>
              </div>
            )}

            <div className="border-t border-border pt-6">
              <GlobalSkipBranchesEditor
                excludedBaseBranches={draft.excludedBaseBranches}
                onExcludedBaseBranchesChange={excludedBaseBranches =>
                  setDraft(current => ({ ...current, excludedBaseBranches }))
                }
                repositoryEntryCount={repositoryBranchEntryCount}
                disabled={!readiness.canManage}
              />
            </div>
          </section>

          <RepositoryOverrideSection
            cards={overrideCards}
            repositories={repositoryOptions}
            inheritedModelSlug={draft.modelSlug}
            inheritedThinkingEffort={draft.thinkingEffort}
            models={modelOptions}
            isLoadingModels={isLoadingModels}
            councilAvailable={false}
            disabled={!readiness.canManage}
            onAddRepository={handleAddOverrideRepository}
            onRemoveRepository={handleRemoveOverrideRepository}
            onOverrideChange={handleOverrideChange}
            onBranchesChange={handleRepositoryBranchesChange}
            onCouncilChange={noopCouncilChange}
          />

          <div className="flex flex-col gap-3 border-t border-border pt-6 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-muted-foreground text-sm" aria-live="polite">
              {saveMutation.isPending || patchMutation.isPending
                ? 'Saving changes...'
                : isDirty
                  ? 'Unsaved changes'
                  : 'All changes saved'}
            </span>
            <Button
              type="submit"
              className="min-h-11 w-full sm:min-h-9 sm:w-auto"
              disabled={
                !isDirty ||
                saveMutation.isPending ||
                patchMutation.isPending ||
                !readiness.canManage ||
                hasUnavailableRepositories
              }
            >
              <Save />
              {saveMutation.isPending || patchMutation.isPending
                ? 'Saving changes...'
                : 'Save changes'}
            </Button>
          </div>
        </form>

        {readiness.canTriggerManualReview && (
          <form
            className="mt-6 space-y-4 rounded-lg border border-status-warning-border bg-status-warning-surface p-4 sm:p-5"
            onSubmit={event => {
              event.preventDefault();
              handleManualReview();
            }}
          >
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-status-warning-border bg-surface-raised text-status-warning-icon">
                  <ShieldCheck className="size-4" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Label
                      htmlFor="bitbucket-manual-review-url"
                      className="type-body-lg font-medium"
                    >
                      Admin area: manual review trigger
                    </Label>
                    <Badge
                      variant="secondary"
                      className="border-status-warning-border bg-status-warning-surface text-status-warning"
                    >
                      Kilo admin only
                    </Badge>
                  </div>
                  <p
                    id="bitbucket-manual-review-description"
                    className="text-muted-foreground text-sm"
                  >
                    Paste a Bitbucket Cloud pull request URL to queue a review immediately, without
                    waiting for webhook delivery.
                  </p>
                </div>
              </div>

              <div className="flex flex-col gap-3 sm:flex-row">
                <Input
                  id="bitbucket-manual-review-url"
                  type="url"
                  value={manualReviewUrl}
                  onChange={event => {
                    setManualReviewUrl(event.target.value);
                    if (manualReviewError) setManualReviewError(null);
                  }}
                  placeholder="https://bitbucket.org/workspace/repo/pull-requests/123"
                  disabled={manualReviewMutation.isPending || !isEnabled}
                  aria-describedby="bitbucket-manual-review-description bitbucket-manual-review-error"
                  className="min-h-11 sm:min-h-9"
                />
                <Button
                  type="submit"
                  variant="outline"
                  className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                  disabled={
                    manualReviewMutation.isPending || !isEnabled || manualReviewUrl.trim() === ''
                  }
                >
                  <Play />
                  {manualReviewMutation.isPending ? 'Starting review...' : 'Start review'}
                </Button>
              </div>
            </div>
            {!isEnabled && (
              <p className="text-muted-foreground text-sm">
                Enable Bitbucket Code Reviewer before starting a manual review.
              </p>
            )}
            {manualReviewError && (
              <p
                id="bitbucket-manual-review-error"
                className="text-destructive text-sm"
                role="alert"
              >
                {manualReviewError}
              </p>
            )}
          </form>
        )}
      </CardContent>
    </Card>
  );
}
