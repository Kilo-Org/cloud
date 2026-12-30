'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Arrow as PopoverArrow } from '@radix-ui/react-popover';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useAtom, useSetAtom } from 'jotai';
import { toast } from 'sonner';
import { v4 as uuidv4 } from 'uuid';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import {
  AlertCircle,
  Brain,
  ChevronDown,
  FolderGit2,
  Lock,
  RefreshCw,
  Send,
  Unlock,
  Check,
  Paperclip,
  Upload,
} from 'lucide-react';
import { startOfDay, subDays } from 'date-fns';
import { useTRPC } from '@/lib/trpc/utils';
import { sidebarUserQueryKey } from './hooks/sidebar-queries';
import { useStackedWorkspaceSource } from './hooks/useStackedWorkspaceSource';
import { SetPageTitle } from '@/components/SetPageTitle';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MobileSidebarToggle } from './MobileSidebarToggle';
import { MobileToolbarPopover } from './MobileToolbarPopover';
import { BrowseCommandsDialog } from './BrowseCommandsDialog';

import {
  useProfileAgents,
  useProfileKiloCommands,
  type ProfileAgent,
  type ProfileKiloCommand,
} from '@/hooks/useCloudAgentProfiles';
import { useSessionProfileLayers } from '@/hooks/useSessionProfileLayers';
import { useRefreshRepositories } from '@/hooks/useRefreshRepositories';
import { useSlashCommandAutocomplete } from '@/hooks/useSlashCommandAutocomplete';
import { commandsOrDefault } from '@cloud-agent-shared';
import {
  isProfileAgentVisibleInPicker,
  resolvePinnedAgentModel,
} from '@kilocode/app-shared/agent-profile';
import { useOrganizationDefaults } from '@/app/api/organizations/hooks';
import { useModelSelectorList } from '@/lib/hooks/use-openrouter-models';
import {
  selectedProfileIdAtom,
  resetSessionFormAtom,
} from '@/components/cloud-agent/store/session-form-atoms';
import {
  type RepositoryOption,
  type RepositoryPlatform,
} from '@/components/shared/RepositoryCombobox';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { catalogModelToOption } from '@/components/shared/model-option';
import { formatShortModelDisplayName } from '@/lib/format-model-name';
import type { ModeOption } from '@/components/shared/ModeCombobox';
import { CloudAgentModeCombobox } from './CloudAgentModeCombobox';
import { VariantCombobox } from '@/components/shared/VariantCombobox';
import { thinkingEffortLabel } from '@/lib/code-reviews/core/model-variants';
import { InsufficientBalanceBanner } from '@/components/shared/InsufficientBalanceBanner';
import { ProfilePickerPopover } from '@/components/cloud-agent/ProfilePickerPopover';
import { RepositoryEnvironmentChip } from '@/components/cloud-agent-next/RepositoryEnvironmentChip';
import {
  environmentBlocksStart,
  requiresEnvironmentChoice,
} from '@/components/cloud-agent-next/environment-selection';
import { useSessionEnvironment } from '@/hooks/useSessionEnvironment';
import type { EnvironmentRepository } from '@/hooks/useCloudAgentEnvironments';
import { StackedOnSegment } from '@/components/cloud-agent-next/StackedOnSegment';
import { NewSessionComputePrice } from '@/components/cloud-agent-next/NewSessionComputePrice';
import {
  contextGroupClassName,
  contextSegmentClassName,
  interactiveContextSegmentClassName,
  SegmentText,
} from '@/components/cloud-agent-next/session-context-segments';
import { Popover, PopoverContent, PopoverTrigger, PopoverAnchor } from '@/components/ui/popover';
import {
  Command as UICommand,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Button as UIButton } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  isPublicRepoUrlEnabled,
  isValidPublicGitUrl,
} from '@/lib/cloud-agent-next/public-repo-url';
import { useModelPreferences } from '@/lib/hooks/use-model-preferences';
import type { SlashCommand } from '@/lib/cloud-agent/slash-commands';
import {
  getGitHubRepositoryNotices,
  githubIntegrationSettingsHref,
} from './github-repository-status';
import { extractRepoFromGitUrl } from '@/components/cloud-agent-next/utils/git-utils';
import type { AgentMode } from './types';
import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import { createFirstChatCreationGuard, type FirstChatCreationGuard } from './first-chat-creation';
import { useLocalSessions } from './local-sessions/LocalSessionsProvider';
import type { LocalSessionRequest } from './local-sessions/local-session-request';
import {
  buildCloudAgentAttachments,
  useCloudAgentAttachmentUpload,
} from '@/hooks/useCloudAgentAttachmentUpload';
import { AttachmentPreviewStrip } from './AttachmentPreviewStrip';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_METADATA_STALE_TIME,
  CLOUD_AGENT_PROMPT_MAX_LENGTH,
} from '@/lib/cloud-agent/constants';
import {
  getLastUsedRepo,
  getPreferredInitialModel,
  getPreferredInitialRepo,
  getPreferredInitialVariant,
  setLastUsedRepo,
} from '@/components/cloud-agent-next/model-preferences';
import { safeLocalStorage } from '@/lib/localStorage';
import {
  GITHUB_IDENTITY_HINT_DISMISSED_STORAGE_KEY,
  getGitHubIdentityHint,
  getGitHubIdentityHintDismissed,
  markGitHubIdentityHintDismissed,
} from '@/components/cloud-agent-next/github-identity-hint';
import {
  getBitbucketRepositoryRefreshFailureMessage,
  refreshSessionRepositories,
  resolveRepositoryStatus,
  shouldCacheBitbucketRepositoryRefreshResult,
  shouldIncludeBitbucketRepositoryRefresh,
} from '@/components/cloud-agent-next/repository-refresh';
import { RepositoryProviderOnboardingPanel } from './RepositoryProviderOnboardingPanel';
import { stackedWorkspaceTargetAtom } from './store/stacked-workspace-atoms';
import { repositoryProviderOnboardingActiveAtom } from './store/new-session-availability-atom';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/github-app-type';
import { computeVirtualWindowRange } from '@/components/shared/model-combobox-options';
import {
  buildRepositoryLookup,
  buildRepositoryPickerGroups,
  buildRepositoryPickerLayout,
  partitionRepositories,
  REPOSITORY_PICKER_OVERSCAN,
  REPOSITORY_PICKER_VIEWPORT_HEIGHT,
  resolvePromptRepositoryMatch,
  type PromptRepositoryMatch,
} from './repository-partitions';

type Repository = {
  id: string | number;
  name: string;
  fullName: string;
  private: boolean;
  workspaceUuid?: string;
  platformIntegrationId?: string;
  platformAccountLogin?: string;
  githubAppType?: GitHubAppType;
};

const EMPTY_REPOSITORIES: Repository[] = [];

type NewSessionPanelProps = {
  organizationId?: string;
  userId?: string;
};

type ContextualTipProps = {
  body: string;
  linkLabel: string;
  href: string;
  onDismiss: () => void;
};

export function NewSessionPanel({ organizationId, userId }: NewSessionPanelProps) {
  const router = useRouter();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialComposerFocusedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const commandListRef = useRef<HTMLDivElement>(null);
  const commandListId = useId();
  const repositoryPickerListRef = useRef<HTMLDivElement>(null);
  const repositoryPickerInputRef = useRef<HTMLInputElement>(null);
  const repositoryPickerListId = useId();
  const promptRepositoryMatchRef = useRef<PromptRepositoryMatch | undefined>(undefined);
  const [repositorySearch, setRepositorySearch] = useState('');
  const [repositoryScrollTop, setRepositoryScrollTop] = useState(0);
  const [repositoryActiveIndex, setRepositoryActiveIndex] = useState(0);
  const creationGuardRef = useRef<FirstChatCreationGuard | null>(null);
  if (creationGuardRef.current === null) {
    creationGuardRef.current = createFirstChatCreationGuard();
  }
  const { createLocalSession, discardedPrompt, clearDiscardedPrompt } = useLocalSessions();
  const [isGitHubIdentityHintDismissed, setIsGitHubIdentityHintDismissed] = useState<
    boolean | null
  >(null);
  const { mutateAsync: personalUploadUrl } = useMutation(
    trpc.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );
  const { mutateAsync: orgUploadUrl } = useMutation(
    trpc.organizations.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );

  const personalEligibilityQuery = useQuery({
    ...trpc.cloudAgentNext.checkEligibility.queryOptions(),
    enabled: !organizationId,
  });
  const orgEligibilityQuery = useQuery({
    ...trpc.organizations.cloudAgentNext.checkEligibility.queryOptions({
      organizationId: organizationId || '',
    }),
    enabled: !!organizationId,
  });
  const eligibilityData = organizationId ? orgEligibilityQuery.data : personalEligibilityQuery.data;
  const isEligibilityLoading = organizationId
    ? orgEligibilityQuery.isPending
    : personalEligibilityQuery.isPending;
  const hasInsufficientBalance =
    !isEligibilityLoading && eligibilityData && !eligibilityData.isEligible;
  const hasLimitedAccess = !isEligibilityLoading && eligibilityData?.accessLevel === 'limited';

  const { data: modelsData, error: modelsError } = useModelSelectorList(
    organizationId,
    true,
    'member',
    {
      staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
      gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
    }
  );
  const {
    lastSelected: serverLastSelected,
    isLoading: isLoadingModelPreferences,
    setLastSelected: persistServerLastSelected,
  } = useModelPreferences(organizationId);
  const { data: defaultsData } = useOrganizationDefaults(organizationId);

  const allModels = modelsData?.data || [];

  const allModelOptions = useMemo<ModelOption[]>(
    () => allModels.map(catalogModelToOption),
    [allModels]
  );

  const modelOptions = useMemo<ModelOption[]>(() => {
    if (!hasLimitedAccess) return allModelOptions;
    return allModelOptions.filter(option => option.isFree || option.hasUserByokAvailable);
  }, [allModelOptions, hasLimitedAccess]);

  const [prompt, setPrompt] = useState(() => discardedPrompt ?? '');
  useEffect(() => {
    if (discardedPrompt !== null) clearDiscardedPrompt();
  }, [clearDiscardedPrompt, discardedPrompt]);
  useEffect(() => {
    if (initialComposerFocusedRef.current) return;
    initialComposerFocusedRef.current = true;
    if (!window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, []);
  const [pickedRepo, setPickedRepo] = useState('');
  const [pickedGitHubIntegrationId, setPickedGitHubIntegrationId] = useState<string | undefined>();
  const [pickedPlatform, setPickedPlatform] = useState<RepositoryPlatform>('github');
  const [stackedWorkspaceTarget, setStackedWorkspaceTarget] = useAtom(stackedWorkspaceTargetAtom);
  const stackedTarget =
    stackedWorkspaceTarget &&
    (stackedWorkspaceTarget.organizationId ?? null) === (organizationId ?? null)
      ? stackedWorkspaceTarget
      : null;
  const parsedStackedWorktreeId = stackedTarget
    ? cloudAgentWorktreeIdSchema.safeParse(stackedTarget.worktreeId)
    : null;
  const stackedSourceQuery = useStackedWorkspaceSource({
    worktreeId: stackedTarget?.worktreeId,
    organizationId,
    enabled: Boolean(stackedTarget),
  });
  const stackedSource = stackedSourceQuery.data;
  const stackIpAllowListMessage = stackedTarget ? stackedSourceQuery.ipAllowListMessage : null;
  // A failed refetch keeps the last source, so a refusal shows even while one is still held.
  const stackRefusalMessage = stackedTarget ? stackedSourceQuery.refusalMessage : null;
  // Dev-only: clone a public repository by URL when no source-control
  // integration is configured. See `public-repo-url`.
  const [pickedPublicRepoUrl, setPickedPublicRepoUrl] = useState('');
  const stackedSelection = useMemo(() => {
    if (!stackedTarget || !stackedSource) return undefined;
    const provider = stackedSource.providerInput;
    if (stackedSource.platform === 'git') {
      return {
        repo: stackedSource.repository,
        platform: pickedPlatform,
        githubIntegrationId: undefined,
        publicRepoUrl: provider.publicRepoUrl ?? stackedSource.gitUrl,
      };
    }
    if (stackedSource.platform === 'bitbucket') {
      return {
        repo: provider.bitbucketRepo?.fullName ?? stackedSource.repository,
        platform: 'bitbucket' as const,
        githubIntegrationId: undefined,
        publicRepoUrl: '',
      };
    }
    if (stackedSource.platform === 'gitlab') {
      return {
        repo: provider.gitlabProject ?? stackedSource.repository,
        platform: 'gitlab' as const,
        githubIntegrationId: undefined,
        publicRepoUrl: '',
      };
    }
    return {
      repo: provider.githubRepo ?? stackedSource.repository,
      platform: 'github' as const,
      githubIntegrationId:
        stackedSource.githubIntegrationId ?? provider.githubIntegrationId ?? undefined,
      publicRepoUrl: '',
    };
  }, [pickedPlatform, stackedSource, stackedTarget]);
  const selectedRepo = stackedSelection?.repo ?? pickedRepo;
  const selectedPlatform = stackedSelection?.platform ?? pickedPlatform;
  const selectedGitHubIntegrationId = stackedSelection
    ? stackedSelection.githubIntegrationId
    : pickedGitHubIntegrationId;
  const publicRepoUrl = stackedSelection?.publicRepoUrl ?? pickedPublicRepoUrl;
  const [mode, setMode] = useState<AgentMode>('code');
  const [model, setModel] = useState<string>('');
  const [variant, setVariant] = useState<string | undefined>(undefined);
  const [isModelUserSelected, setIsModelUserSelected] = useState(false);
  const [isRepoUserSelected, setIsRepoUserSelected] = useState(false);
  const [startValidation, setStartValidation] = useState<{
    field: 'repository' | 'environment';
  } | null>(null);
  const repositorySelectionSnapshotRef = useRef({
    pickedRepo,
    pickedGitHubIntegrationId,
    pickedPlatform,
    pickedPublicRepoUrl,
    startValidation,
    isRepoUserSelected,
  });
  repositorySelectionSnapshotRef.current = {
    pickedRepo,
    pickedGitHubIntegrationId,
    pickedPlatform,
    pickedPublicRepoUrl,
    startValidation,
    isRepoUserSelected,
  };
  useEffect(() => {
    if (!startValidation) return;
    const timeout = setTimeout(() => setStartValidation(null), 5000);
    return () => clearTimeout(timeout);
  }, [startValidation]);
  const isPublicRepoDevEnabled = isPublicRepoUrlEnabled();
  const trimmedPublicRepoUrl = publicRepoUrl.trim();
  const publicRepoUrlError =
    trimmedPublicRepoUrl.length > 0 && !isValidPublicGitUrl(trimmedPublicRepoUrl)
      ? 'Enter an https git URL'
      : null;
  const hasPublicRepo = trimmedPublicRepoUrl.length > 0 && publicRepoUrlError === null;
  const [attachmentMessageUuid] = useState(() => uuidv4());
  // Repo profile bindings are only keyed by GitHub/GitLab today.
  const profileBindingPlatform: Exclude<RepositoryPlatform, 'bitbucket'> | undefined =
    selectedPlatform === 'bitbucket' ? undefined : selectedPlatform;

  const {
    data: githubUserAuthorization,
    isLoading: isGitHubUserAuthorizationLoading,
    isError: isGitHubUserAuthorizationError,
  } = useQuery({
    ...trpc.githubApps.getUserAuthorization.queryOptions(),
    enabled:
      isGitHubIdentityHintDismissed === false &&
      selectedRepo.length > 0 &&
      selectedPlatform === 'github',
  });

  const attachmentUpload = useCloudAgentAttachmentUpload({
    messageUuid: attachmentMessageUuid,
    organizationId,
    getUploadUrl: {
      personal: personalUploadUrl,
      organization: orgUploadUrl,
    },
  });
  const isAttachmentLimitReached =
    attachmentUpload.attachments.length >= CLOUD_AGENT_ATTACHMENT_MAX_COUNT;

  const [selectedProfileId, setSelectedProfileId] = useAtom(selectedProfileIdAtom);
  const resetSessionForm = useSetAtom(resetSessionFormAtom);

  useEffect(() => {
    safeLocalStorage.removeItem('cloud-agent:devcontainer-enabled');
    resetSessionForm();
  }, [resetSessionForm]);

  useEffect(() => {
    setIsGitHubIdentityHintDismissed(getGitHubIdentityHintDismissed());

    const handleGitHubIdentityHintStorage = (event: StorageEvent) => {
      if (event.key === GITHUB_IDENTITY_HINT_DISMISSED_STORAGE_KEY && event.newValue === 'true') {
        setIsGitHubIdentityHintDismissed(true);
      }
    };
    window.addEventListener('storage', handleGitHubIdentityHintStorage);
    return () => window.removeEventListener('storage', handleGitHubIdentityHintStorage);
  }, []);

  const availableVariants = modelOptions.find(m => m.id === model)?.variants ?? [];

  useEffect(() => {
    if (modelOptions.length === 0) {
      if (model) {
        setModel('');
        setIsModelUserSelected(false);
      }
      return;
    }

    if (isLoadingModelPreferences) return;

    const isCurrentModelAvailable = modelOptions.some(m => m.id === model);
    if (!isCurrentModelAvailable || !model || !isModelUserSelected) {
      const newModel = getPreferredInitialModel({
        modelOptions,
        lastUsedModel: serverLastSelected?.model ?? null,
        defaultModel: defaultsData?.defaultModel,
      });

      if (newModel && newModel !== model) {
        setModel(newModel);
        setIsModelUserSelected(false);
        // Restore the server-synced variant when seeding the server's model,
        // otherwise fall back to the first available variant (typically "none").
        const serverVariant =
          newModel === serverLastSelected?.model ? serverLastSelected.variant : undefined;
        const newVariants = modelOptions.find(m => m.id === newModel)?.variants ?? [];
        setVariant(
          getPreferredInitialVariant({
            availableVariants: newVariants,
            lastUsedVariant: serverVariant ?? null,
          })
        );
      }
    }
  }, [
    defaultsData?.defaultModel,
    modelOptions,
    model,
    isModelUserSelected,
    isLoadingModelPreferences,
    serverLastSelected,
  ]);

  const handleModelChange = useCallback(
    (newModel: string) => {
      setModel(newModel);
      setIsModelUserSelected(true);
      const serverVariant =
        newModel === serverLastSelected?.model ? serverLastSelected.variant : undefined;
      const newVariants = modelOptions.find(m => m.id === newModel)?.variants ?? [];
      const newVariant = getPreferredInitialVariant({
        availableVariants: newVariants,
        lastUsedVariant: serverVariant ?? null,
        currentVariant: variant,
      });
      setVariant(newVariant);
      persistServerLastSelected({
        model: newModel,
        ...(newVariant ? { variant: newVariant } : {}),
      });
    },
    [modelOptions, variant, persistServerLastSelected, serverLastSelected]
  );

  const handleVariantChange = useCallback(
    (newVariant: string) => {
      setVariant(newVariant);
      if (model) {
        persistServerLastSelected({
          model,
          ...(newVariant ? { variant: newVariant } : {}),
        });
      }
    },
    [model, persistServerLastSelected]
  );

  const {
    data: githubRepoData,
    isLoading: isLoadingGitHubRepos,
    isPending: isPendingGitHubRepos,
    error: githubRepoError,
    refetch: refetchGitHubRepositories,
  } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({
          forceRefresh: false,
        })),
    staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
    gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
  });

  const {
    data: gitlabRepoData,
    isLoading: isLoadingGitLabRepos,
    isPending: isPendingGitLabRepos,
    error: gitlabRepoError,
    refetch: refetchGitLabRepositories,
  } = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
          organizationId,
          forceRefresh: false,
        })
      : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({
          forceRefresh: false,
        })),
    staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
    gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
  });

  const {
    data: bitbucketRepoData,
    isLoading: isLoadingBitbucketRepos,
    isPending: isPendingBitbucketRepos,
    error: bitbucketRepoError,
    isRefetching: isRefetchingBitbucketRepos,
  } = useQuery({
    ...trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions({
      organizationId: organizationId ?? '',
      forceRefresh: false,
    }),
    enabled: Boolean(organizationId),
    staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
    gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
  });
  const { data: bitbucketStatusData, refetch: refetchBitbucketStatus } = useQuery({
    ...trpc.organizations.bitbucket.getStatus.queryOptions({
      organizationId: organizationId ?? '',
    }),
    enabled: Boolean(organizationId),
    staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
    gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
  });

  const repoUpdatedSince = useMemo(() => startOfDay(subDays(new Date(), 5)).toISOString(), []);
  const recentRepositoriesOptions = trpc.cliSessionsV2.recentRepositories.queryOptions({
    organizationId: organizationId ?? null,
    updatedSince: repoUpdatedSince,
  });
  const {
    data: recentRepoData,
    isLoading: isLoadingRecentRepositories,
    isPending: isPendingRecentRepositories,
  } = useQuery({
    ...recentRepositoriesOptions,
    queryKey: sidebarUserQueryKey(recentRepositoriesOptions.queryKey, userId),
  });

  const isLoadingRepos =
    isLoadingGitHubRepos && isLoadingGitLabRepos && (!organizationId || isLoadingBitbucketRepos);

  const githubRepositories = (githubRepoData?.repositories || EMPTY_REPOSITORIES) as Repository[];
  const gitlabRepositories = (gitlabRepoData?.repositories || EMPTY_REPOSITORIES) as Repository[];
  const bitbucketRepositories =
    organizationId && bitbucketRepoData?.status === 'available'
      ? bitbucketRepoData.repositories
      : EMPTY_REPOSITORIES;

  const unifiedRepositories = useMemo<RepositoryOption[]>(() => {
    const github = githubRepositories.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'github' as const,
      platformIntegrationId: repo.platformIntegrationId,
      platformAccountLogin: repo.platformAccountLogin,
      githubAppType: repo.githubAppType,
    }));
    const gitlab = gitlabRepositories.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'gitlab' as const,
    }));
    const bitbucket = bitbucketRepositories.map(repo => ({
      id: repo.id,
      fullName: repo.fullName,
      private: repo.private,
      platform: 'bitbucket' as const,
      workspaceUuid: repo.workspaceUuid,
    }));
    return [...github, ...gitlab, ...bitbucket];
  }, [githubRepositories, gitlabRepositories, bitbucketRepositories]);

  const bitbucketRepo = useMemo(() => {
    if (!organizationId || selectedPlatform !== 'bitbucket') return undefined;
    if (stackedSource?.platform === 'bitbucket') {
      return stackedSource.providerInput.bitbucketRepo ?? undefined;
    }
    const repository = unifiedRepositories.find(
      repository => repository.fullName === selectedRepo && repository.platform === 'bitbucket'
    );
    if (!repository || typeof repository.id !== 'string' || !repository.workspaceUuid) {
      return undefined;
    }
    return {
      fullName: selectedRepo,
      workspaceUuid: repository.workspaceUuid,
      repositoryUuid: repository.id,
    };
  }, [organizationId, selectedPlatform, selectedRepo, stackedSource, unifiedRepositories]);

  const environmentRepository = useMemo<EnvironmentRepository | undefined>(() => {
    if (hasPublicRepo || !selectedRepo) return undefined;
    if (selectedPlatform === 'bitbucket') {
      if (!bitbucketRepo) return undefined;
      return {
        platform: 'bitbucket',
        fullName: bitbucketRepo.fullName,
        workspaceUuid: bitbucketRepo.workspaceUuid,
        repositoryUuid: bitbucketRepo.repositoryUuid,
      };
    }
    if (selectedPlatform === 'gitlab') {
      return { platform: 'gitlab', projectPath: selectedRepo };
    }
    return { platform: 'github', fullName: selectedRepo };
  }, [hasPublicRepo, selectedRepo, selectedPlatform, bitbucketRepo]);
  const sessionEnvironment = useSessionEnvironment({
    organizationId,
    repository: environmentRepository,
  });
  const repositoryEnvironment = sessionEnvironment.environment;
  const { requestedEnvironment } = sessionEnvironment;
  const startValidationMessage =
    startValidation?.field === 'repository'
      ? !selectedRepo && !hasPublicRepo
        ? 'Select a repository to start the session.'
        : null
      : startValidation?.field === 'environment' && sessionEnvironment.selection.status === 'choose'
        ? 'Select an environment to start the session.'
        : null;

  const { allProfiles, baseProfile, topProfile } = useSessionProfileLayers({
    organizationId,
    selectedOverrideProfileId: selectedProfileId,
    repoFullName: selectedRepo || undefined,
    platform: profileBindingPlatform,
    environment: repositoryEnvironment,
  });

  useEffect(() => {
    if (!selectedProfileId || allProfiles.length === 0) return;
    if (!allProfiles.some(p => p.id === selectedProfileId)) {
      setSelectedProfileId(null);
    }
  }, [allProfiles, selectedProfileId, setSelectedProfileId]);

  // Resolve the profile layers (repo-binding base and explicit/default top)
  // with the same rules as the server-side merge in mergeProfileConfiguration.
  const layerOrganizationId = (profile: typeof baseProfile) => {
    if (!organizationId || !profile) return undefined;
    const summary = allProfiles.find(p => p.id === profile.id);
    return summary?.ownerType === 'organization' ? organizationId : undefined;
  };
  const baseProfileOrganizationId = layerOrganizationId(baseProfile);
  const topProfileOrganizationId = layerOrganizationId(topProfile);
  const { data: baseProfileAgents } = useProfileAgents(baseProfile?.id ?? '', {
    organizationId: baseProfileOrganizationId,
    enabled: !!baseProfile,
  });
  const { data: topProfileAgents } = useProfileAgents(topProfile?.id ?? '', {
    organizationId: topProfileOrganizationId,
    enabled: !!topProfile,
  });
  const { data: baseProfileKiloCommands } = useProfileKiloCommands(baseProfile?.id ?? '', {
    organizationId: baseProfileOrganizationId,
    enabled: !!baseProfile,
  });
  const { data: topProfileKiloCommands } = useProfileKiloCommands(topProfile?.id ?? '', {
    organizationId: topProfileOrganizationId,
    enabled: !!topProfile,
  });

  const visibleCustomAgents = useMemo(() => {
    const agentsBySlug = new Map<string, ProfileAgent>();
    for (const agent of baseProfileAgents ?? []) {
      agentsBySlug.set(agent.slug, agent);
    }
    for (const agent of topProfileAgents ?? []) {
      agentsBySlug.set(agent.slug, agent);
    }
    // Expose only agents that would actually surface in the chat picker.
    return Array.from(agentsBySlug.values()).filter(agent => isProfileAgentVisibleInPicker(agent));
  }, [baseProfileAgents, topProfileAgents]);

  const profileKiloCommands = useMemo(() => {
    const commandsByName = new Map<string, ProfileKiloCommand>();
    // Match getKiloCommandsForSession: each layer loads only enabled commands
    // before merging, so a disabled command never shadows a lower-layer entry.
    for (const command of baseProfileKiloCommands ?? []) {
      if (command.enabled) commandsByName.set(command.name, command);
    }
    for (const command of topProfileKiloCommands ?? []) {
      if (command.enabled) commandsByName.set(command.name, command);
    }
    return Array.from(commandsByName.values());
  }, [baseProfileKiloCommands, topProfileKiloCommands]);
  const customModeOptions: ModeOption<AgentMode>[] = visibleCustomAgents.map(a => ({
    value: a.slug as AgentMode,
    label: a.name,
    description: a.config.description ?? '',
  }));

  // When a custom agent pins a `model`, the override wins over the user's
  // model combobox selection. The agent's `variant` is only meaningful when
  // it also pins a model (variants are model-specific, validated at write
  // time in AgentConfigSchema), so it travels with the locked model.
  const pinnedAgent = resolvePinnedAgentModel({ slug: mode, profileAgents: visibleCustomAgents });
  const agentModelOverride = pinnedAgent.model;
  const hasAgentModelOverride = !!agentModelOverride;
  const agentVariantOverride = pinnedAgent.variant;
  const displayModel = agentModelOverride ?? model;
  // The submitted model drives the label and the start-readiness check, so it
  // resolves in the full catalog.
  const displayModelOption = allModelOptions.find(m => m.id === displayModel);
  const displayModelLabel = displayModelOption
    ? formatShortModelDisplayName(displayModelOption.name)
    : displayModel;
  const displayVariant = hasAgentModelOverride ? agentVariantOverride : variant;
  const displayVariants = hasAgentModelOverride ? [] : availableVariants;

  const recentRepos = useMemo<RepositoryOption[]>(() => {
    const recentList = recentRepoData?.repositories;
    if (!recentList?.length || unifiedRepositories.length === 0) return [];

    const byFullName = new Map<string, RepositoryOption | null>();
    for (const repository of unifiedRepositories) {
      if (byFullName.has(repository.fullName)) {
        byFullName.set(repository.fullName, null);
      } else {
        byFullName.set(repository.fullName, repository);
      }
    }

    const seen = new Set<string>();
    const result: RepositoryOption[] = [];

    for (const recent of recentList) {
      const fullName = extractRepoFromGitUrl(recent.gitUrl);
      if (!fullName || seen.has(fullName)) continue;
      seen.add(fullName);

      const match = byFullName.get(fullName);
      if (match) result.push(match);
    }

    return result;
  }, [recentRepoData?.repositories, unifiedRepositories]);

  const hasMultiplePlatforms =
    [githubRepositories, gitlabRepositories, bitbucketRepositories].filter(
      repositories => repositories.length > 0
    ).length > 1;

  const repositoryLookup = useMemo(
    () => buildRepositoryLookup(unifiedRepositories),
    [organizationId, unifiedRepositories]
  );

  const handleRepoSelect = useCallback(
    (repo: RepositoryOption, userInitiated = true) => {
      const snapshot = repositorySelectionSnapshotRef.current;
      const nextGitHubIntegrationId =
        repo.platform === 'github' ? repo.platformIntegrationId : undefined;
      const nextPlatform = repo.platform ?? snapshot.pickedPlatform;
      if (
        snapshot.pickedRepo === repo.fullName &&
        snapshot.pickedGitHubIntegrationId === nextGitHubIntegrationId &&
        snapshot.pickedPlatform === nextPlatform &&
        snapshot.pickedPublicRepoUrl === '' &&
        snapshot.startValidation === null &&
        (!userInitiated || snapshot.isRepoUserSelected)
      ) {
        return;
      }

      repositorySelectionSnapshotRef.current = {
        pickedRepo: repo.fullName,
        pickedGitHubIntegrationId: nextGitHubIntegrationId,
        pickedPlatform: nextPlatform,
        pickedPublicRepoUrl: '',
        startValidation: null,
        isRepoUserSelected: userInitiated ? true : snapshot.isRepoUserSelected,
      };
      setPickedRepo(repo.fullName);
      setPickedGitHubIntegrationId(nextGitHubIntegrationId);
      setPickedPublicRepoUrl('');
      setStartValidation(null);
      if (userInitiated) setIsRepoUserSelected(true);
      if (repo.platform) {
        setPickedPlatform(repo.platform);
        if (userInitiated) {
          setLastUsedRepo(repo.fullName, repo.platform, organizationId, repo.platformIntegrationId);
        }
      }
    },
    [organizationId]
  );

  const commitStackedSelection = useCallback(() => {
    if (!stackedTarget || !stackedSource) return;
    setPickedRepo(selectedRepo);
    setPickedPlatform(selectedPlatform);
    setPickedGitHubIntegrationId(selectedGitHubIntegrationId);
    setPickedPublicRepoUrl(publicRepoUrl);
  }, [
    publicRepoUrl,
    selectedGitHubIntegrationId,
    selectedPlatform,
    selectedRepo,
    stackedSource,
    stackedTarget,
  ]);

  useEffect(() => {
    if (!stackedWorkspaceTarget) return;
    if ((stackedWorkspaceTarget.organizationId ?? null) !== (organizationId ?? null)) {
      setStackedWorkspaceTarget(null);
    }
  }, [organizationId, setStackedWorkspaceTarget, stackedWorkspaceTarget]);

  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) setStackedWorkspaceTarget(null);
      });
    };
  }, [setStackedWorkspaceTarget]);

  // Auto-select repo from saved preference, recent session, or the only
  // available repository, in that priority order.
  const preferredInitialRepo = useMemo(() => {
    if (selectedRepo || isRepoUserSelected || unifiedRepositories.length === 0) return undefined;

    const onlyAvailableRepo =
      !isLoadingGitHubRepos &&
      !isLoadingGitLabRepos &&
      (!organizationId || !isLoadingBitbucketRepos) &&
      !githubRepoError &&
      !gitlabRepoError &&
      (!organizationId || !bitbucketRepoError) &&
      unifiedRepositories.length === 1
        ? unifiedRepositories[0]
        : undefined;
    return getPreferredInitialRepo({
      availableRepos: unifiedRepositories,
      recentRepos,
      onlyAvailableRepo,
      lastUsedRepo: getLastUsedRepo(organizationId),
      isLoadingByPlatform: {
        github: isLoadingGitHubRepos,
        gitlab: isLoadingGitLabRepos,
        bitbucket: isLoadingBitbucketRepos,
      },
    });
  }, [
    recentRepos,
    selectedRepo,
    isRepoUserSelected,
    unifiedRepositories,
    organizationId,
    isLoadingGitHubRepos,
    isLoadingGitLabRepos,
    isLoadingBitbucketRepos,
    githubRepoError,
    gitlabRepoError,
    bitbucketRepoError,
  ]);

  useEffect(() => {
    if (!preferredInitialRepo) return;
    handleRepoSelect(preferredInitialRepo, false);
  }, [preferredInitialRepo, handleRepoSelect]);

  useEffect(() => {
    if (isRepoUserSelected) {
      promptRepositoryMatchRef.current = undefined;
      return;
    }
    const match = resolvePromptRepositoryMatch(
      repositoryLookup,
      prompt,
      promptRepositoryMatchRef.current
    );
    promptRepositoryMatchRef.current = match;
    if (match) handleRepoSelect(match.repository, false);
  }, [prompt, isRepoUserSelected, repositoryLookup, handleRepoSelect]);

  const repositorySelectionSettled = Boolean(selectedRepo || hasPublicRepo || isRepoUserSelected);
  const stackedSourcePending =
    Boolean(stackedTarget) &&
    !stackedSource &&
    !stackedSourceQuery.isError &&
    (parsedStackedWorktreeId?.success ?? true) &&
    (stackedSourceQuery.isLoading || stackedSourceQuery.isPending);
  const repositoryAutoSelectionPending =
    !repositorySelectionSettled &&
    (isLoadingGitHubRepos ||
      isPendingGitHubRepos ||
      isLoadingGitLabRepos ||
      isPendingGitLabRepos ||
      (Boolean(organizationId) && (isLoadingBitbucketRepos || isPendingBitbucketRepos)) ||
      isLoadingRecentRepositories ||
      isPendingRecentRepositories ||
      stackedSourcePending ||
      preferredInitialRepo !== undefined);

  const repoError =
    githubRepoError || gitlabRepoError || (organizationId ? bitbucketRepoError : null);

  const { refresh: refreshGitHubRepositories, isRefreshing: isRefreshingGitHubRepos } =
    useRefreshRepositories({
      silent: true,
      getRefreshQueryOptions: useCallback(
        () =>
          organizationId
            ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryOptions({
                organizationId,
                forceRefresh: true,
              })
            : trpc.cloudAgentNext.listGitHubRepositories.queryOptions({
                forceRefresh: true,
              }),
        [organizationId, trpc]
      ),
      getCacheQueryKey: useCallback(
        () =>
          organizationId
            ? trpc.organizations.cloudAgentNext.listGitHubRepositories.queryKey({
                organizationId,
                forceRefresh: false,
              })
            : trpc.cloudAgentNext.listGitHubRepositories.queryKey({
                forceRefresh: false,
              }),
        [organizationId, trpc]
      ),
    });

  const { refresh: refreshGitLabRepositories, isRefreshing: isRefreshingGitLabRepos } =
    useRefreshRepositories({
      silent: true,
      getRefreshQueryOptions: useCallback(
        () =>
          organizationId
            ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryOptions({
                organizationId,
                forceRefresh: true,
              })
            : trpc.cloudAgentNext.listGitLabRepositories.queryOptions({
                forceRefresh: true,
              }),
        [organizationId, trpc]
      ),
      getCacheQueryKey: useCallback(
        () =>
          organizationId
            ? trpc.organizations.cloudAgentNext.listGitLabRepositories.queryKey({
                organizationId,
                forceRefresh: false,
              })
            : trpc.cloudAgentNext.listGitLabRepositories.queryKey({
                forceRefresh: false,
              }),
        [organizationId, trpc]
      ),
    });

  const {
    mutateAsync: refreshBitbucketRepositoriesFromProvider,
    isPending: isRefreshingBitbucketRepos,
  } = useMutation(
    trpc.organizations.bitbucket.refreshRepositories.mutationOptions({
      onSuccess: result => {
        if (!organizationId) return;

        const repositoryQueryKey =
          trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
            organizationId,
            forceRefresh: false,
          });
        if (shouldCacheBitbucketRepositoryRefreshResult(result.status)) {
          queryClient.setQueryData(repositoryQueryKey, result);
        }

        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.bitbucket.getStatus.queryKey({
            organizationId,
          }),
        });
      },
    })
  );

  const refreshBitbucketRepositories = useCallback(
    async (statusOverride?: typeof bitbucketStatusData) => {
      if (!organizationId) return;

      const bitbucketStatus = await resolveRepositoryStatus({
        override: statusOverride,
        cached: bitbucketStatusData,
        // The tRPC option type widens the result to include undefined; `query`
        // resolves with the fetched data or rejects.
        load: () =>
          queryClient.query(
            trpc.organizations.bitbucket.getStatus.queryOptions({ organizationId })
          ) as Promise<NonNullable<typeof bitbucketStatusData>>,
      });

      if (bitbucketStatus.integrationId && bitbucketStatus.canManage) {
        const result = await refreshBitbucketRepositoriesFromProvider({
          organizationId,
          integrationId: bitbucketStatus.integrationId,
        });
        if (result.status !== 'available') {
          throw new Error(getBitbucketRepositoryRefreshFailureMessage(result.status));
        }
        return;
      }

      const result = await queryClient.query({
        ...trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryOptions({
          organizationId,
          forceRefresh: true,
        }),
        staleTime: 0,
      });
      if (shouldCacheBitbucketRepositoryRefreshResult(result.status)) {
        queryClient.setQueryData(
          trpc.organizations.cloudAgentNext.listBitbucketRepositories.queryKey({
            organizationId,
            forceRefresh: false,
          }),
          result
        );
      }
      void queryClient.invalidateQueries({
        queryKey: trpc.organizations.bitbucket.getStatus.queryKey({
          organizationId,
        }),
      });
      if (result.status !== 'available') {
        throw new Error(getBitbucketRepositoryRefreshFailureMessage(result.status));
      }
    },
    [
      bitbucketStatusData?.canManage,
      bitbucketStatusData?.integrationId,
      organizationId,
      queryClient,
      refreshBitbucketRepositoriesFromProvider,
      trpc.organizations.bitbucket.getStatus,
      trpc.organizations.cloudAgentNext.listBitbucketRepositories,
    ]
  );

  const shouldRefreshBitbucketRepositories =
    organizationId && shouldIncludeBitbucketRepositoryRefresh(bitbucketRepoData?.status);

  const refreshRepositories = useCallback(async () => {
    try {
      await refreshSessionRepositories({
        refreshGitHubRepositories,
        refreshGitLabRepositories,
        refreshBitbucketRepositories: shouldRefreshBitbucketRepositories
          ? refreshBitbucketRepositories
          : undefined,
      });
      toast.success('Repositories refreshed');
    } catch (error) {
      toast.error('Failed to refresh repositories', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  }, [
    refreshBitbucketRepositories,
    refreshGitHubRepositories,
    refreshGitLabRepositories,
    shouldRefreshBitbucketRepositories,
  ]);

  const isRefreshingRepos =
    isRefreshingGitHubRepos ||
    isRefreshingGitLabRepos ||
    isRefreshingBitbucketRepos ||
    isRefetchingBitbucketRepos;

  const [isCheckingConnection, setIsCheckingConnection] = useState(false);
  const checkSourceControlConnection = useCallback(async () => {
    setIsCheckingConnection(true);

    try {
      const [githubResult, gitlabResult, bitbucketStatusResult] = await Promise.allSettled([
        refetchGitHubRepositories(),
        refetchGitLabRepositories(),
        organizationId ? refetchBitbucketStatus() : Promise.resolve(null),
      ]);
      const connectionAvailable =
        (githubResult.status === 'fulfilled' && githubResult.value.data?.integrationInstalled) ||
        (gitlabResult.status === 'fulfilled' && gitlabResult.value.data?.integrationInstalled);

      if (connectionAvailable) return;

      if (
        bitbucketStatusResult.status === 'fulfilled' &&
        bitbucketStatusResult.value?.data?.status === 'connected'
      ) {
        await refreshBitbucketRepositories(bitbucketStatusResult.value.data);
        return;
      }

      const connectionError = [githubResult, gitlabResult, bitbucketStatusResult]
        .map(result => (result.status === 'rejected' ? result.reason : result.value?.error))
        .find(Boolean);
      if (connectionError) throw connectionError;

      toast.info('No repository provider connected yet');
    } catch (error) {
      toast.error('Could not check source control connections', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
    } finally {
      setIsCheckingConnection(false);
    }
  }, [
    organizationId,
    refetchBitbucketStatus,
    refetchGitHubRepositories,
    refetchGitLabRepositories,
    refreshBitbucketRepositories,
  ]);

  // An installation that exists but cannot list repositories is not a missing
  // provider: the takeover screen would ask the user to connect one more time.
  // That state keeps the composer and explains itself through the notices below.
  const githubIntegrationMissing =
    !isLoadingGitHubRepos &&
    githubRepoData?.integrationInstalled === false &&
    githubRepoData.unavailableReason === undefined;
  const githubSettingsHref = githubIntegrationSettingsHref(organizationId);
  const githubNotices = getGitHubRepositoryNotices(githubRepoData, githubSettingsHref);
  const gitlabIntegrationMissing =
    !isLoadingGitLabRepos && gitlabRepoData?.integrationInstalled === false;
  const bitbucketIntegrationMissing = organizationId
    ? !isLoadingBitbucketRepos && bitbucketRepoData?.status !== 'available'
    : true;
  const isIntegrationMissing =
    githubIntegrationMissing && gitlabIntegrationMissing && bitbucketIntegrationMissing;
  const isRepositoryProviderOnboardingActive = isIntegrationMissing && !isPublicRepoDevEnabled;
  const setRepositoryProviderOnboardingActive = useSetAtom(repositoryProviderOnboardingActiveAtom);
  useEffect(() => {
    setRepositoryProviderOnboardingActive(isRepositoryProviderOnboardingActive);
  }, [isRepositoryProviderOnboardingActive, setRepositoryProviderOnboardingActive]);
  useEffect(
    () => () => setRepositoryProviderOnboardingActive(false),
    [setRepositoryProviderOnboardingActive]
  );
  const bitbucketIntegrationHref = organizationId
    ? `/organizations/${organizationId}/integrations/bitbucket`
    : null;

  // Repo popover state (must be declared before early returns to satisfy Rules of Hooks)
  const [repoPopoverOpen, setRepoPopoverOpen] = useState(false);

  const isSelectedRepository = (repo: RepositoryOption) =>
    repo.fullName === selectedRepo &&
    repo.platform === selectedPlatform &&
    (repo.platform !== 'github' || repo.platformIntegrationId === selectedGitHubIntegrationId);
  const repositoryPartitions = useMemo(
    () => partitionRepositories(unifiedRepositories, recentRepos),
    [unifiedRepositories, recentRepos]
  );

  const repositoryPickerGroups = useMemo(
    () =>
      buildRepositoryPickerGroups(
        repositoryPartitions,
        recentRepos,
        hasMultiplePlatforms || repositoryPartitions.hasMultipleGitHubAccounts
      ),
    [hasMultiplePlatforms, recentRepos, repositoryPartitions]
  );

  const repositoryPickerLayout = useMemo(
    () => buildRepositoryPickerLayout(repositoryPickerGroups, repositorySearch),
    [repositoryPickerGroups, repositorySearch]
  );
  const repositoryPickerOptionCount = repositoryPickerLayout.options.length;
  const effectiveRepositoryActiveIndex =
    repositoryPickerOptionCount === 0
      ? -1
      : Math.min(repositoryActiveIndex, repositoryPickerOptionCount - 1);
  const activeRepositoryOptionId =
    effectiveRepositoryActiveIndex >= 0
      ? `${repositoryPickerListId}-option-${effectiveRepositoryActiveIndex}`
      : undefined;
  const visibleRepositoryRange = computeVirtualWindowRange(
    repositoryPickerLayout.entries,
    repositoryScrollTop,
    REPOSITORY_PICKER_VIEWPORT_HEIGHT,
    REPOSITORY_PICKER_OVERSCAN
  );
  const visibleRepositoryEntries = repositoryPickerLayout.entries.slice(
    visibleRepositoryRange.start,
    visibleRepositoryRange.end
  );

  const handleRepoPillSelect = useCallback(
    (repo: RepositoryOption) => {
      handleRepoSelect(repo);
      setRepoPopoverOpen(false);
    },
    [handleRepoSelect]
  );

  const handleRepositorySearchChange = useCallback((value: string) => {
    setRepositorySearch(value);
    setRepositoryScrollTop(0);
    setRepositoryActiveIndex(0);
    const list = repositoryPickerListRef.current;
    if (list) list.scrollTop = 0;
  }, []);

  const handleRepositoryPickerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const options = repositoryPickerLayout.options;
      if (options.length === 0) return;
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      const target = event.target as {
        tagName?: string;
        closest?: (selector: string) => unknown;
      } | null;
      if (target?.tagName === 'BUTTON' || target?.tagName === 'A') return;
      if (target?.closest?.('a,button')) return;

      if (event.key === 'ArrowDown') {
        event.preventDefault();
        event.stopPropagation();
        setRepositoryActiveIndex(current => {
          const active = Math.min(Math.max(current, 0), options.length - 1);
          return (active + 1) % options.length;
        });
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        setRepositoryActiveIndex(current => {
          const active = Math.min(Math.max(current, 0), options.length - 1);
          return (active - 1 + options.length) % options.length;
        });
      } else if (event.key === 'Home') {
        event.preventDefault();
        event.stopPropagation();
        setRepositoryActiveIndex(0);
      } else if (event.key === 'End') {
        event.preventDefault();
        event.stopPropagation();
        setRepositoryActiveIndex(options.length - 1);
      } else if (event.key === 'Enter') {
        const option = options[effectiveRepositoryActiveIndex];
        if (!option) return;
        event.preventDefault();
        event.stopPropagation();
        handleRepoPillSelect(option.repo);
      }
    },
    [effectiveRepositoryActiveIndex, handleRepoPillSelect, repositoryPickerLayout.options]
  );

  useEffect(() => {
    if (!repoPopoverOpen) {
      setRepositorySearch('');
      setRepositoryScrollTop(0);
      setRepositoryActiveIndex(0);
      return;
    }
    const list = repositoryPickerListRef.current;
    if (!list) return;
    const handleScroll = () => setRepositoryScrollTop(list.scrollTop);
    list.addEventListener('scroll', handleScroll, { passive: true });
    return () => list.removeEventListener('scroll', handleScroll);
  }, [repoPopoverOpen]);

  useEffect(() => {
    const input = repositoryPickerInputRef.current;
    if (!input) return;
    if (activeRepositoryOptionId) {
      input.setAttribute('aria-activedescendant', activeRepositoryOptionId);
      input.setAttribute('aria-controls', repositoryPickerListId);
    } else {
      input.removeAttribute('aria-activedescendant');
      input.removeAttribute('aria-controls');
    }
  }, [activeRepositoryOptionId, repoPopoverOpen, repositoryPickerListId]);

  useEffect(() => {
    if (!repoPopoverOpen) return;
    const option = repositoryPickerLayout.options[effectiveRepositoryActiveIndex];
    const list = repositoryPickerListRef.current;
    if (!option || !list) return;
    const viewportHeight = list.clientHeight || REPOSITORY_PICKER_VIEWPORT_HEIGHT;
    const currentTop = list.scrollTop ?? 0;
    let nextTop = currentTop;
    if (option.top < currentTop) {
      nextTop = option.top;
    } else if (option.top + option.height > currentTop + viewportHeight) {
      nextTop = option.top + option.height - viewportHeight;
    }
    nextTop = Math.max(0, nextTop);
    if (Math.abs(nextTop - currentTop) > 0.5) {
      list.scrollTop = nextTop;
      setRepositoryScrollTop(nextTop);
    }
  }, [effectiveRepositoryActiveIndex, repoPopoverOpen, repositoryPickerLayout]);

  const slashCommands = useMemo<SlashCommand[]>(() => {
    const defaults = commandsOrDefault(undefined).map(cmd => ({
      trigger: cmd.name,
      label: cmd.name,
      description: cmd.description ?? '',
      expansion: '',
    }));
    const profileCommands = profileKiloCommands.map(cmd => ({
      trigger: cmd.name,
      label: cmd.name,
      description: cmd.description ?? '',
      expansion: '',
    }));
    return [...defaults, ...profileCommands];
  }, [profileKiloCommands]);

  const handleSelectCommand = useCallback((command: SlashCommand, autoSend = false) => {
    if (autoSend) {
      setPrompt(`/${command.trigger}`);
    } else {
      const inserted = `/${command.trigger} `;
      setPrompt(inserted);
      if (textareaRef.current) {
        textareaRef.current.style.height = 'auto';
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, window.innerHeight * 0.5)}px`;
        const end = inserted.length;
        textareaRef.current.setSelectionRange(end, end);
      }
    }
    textareaRef.current?.focus();
  }, []);

  const {
    showAutocomplete,
    selectedIndex,
    setSelectedIndex,
    filteredCommands,
    handleKeyDown: handleAutocompleteKeyDown,
    setShowAutocomplete,
  } = useSlashCommandAutocomplete({
    value: prompt,
    slashCommands,
    onSelect: handleSelectCommand,
    listRef: commandListRef,
  });

  const isPromptTooLong = prompt.length > CLOUD_AGENT_PROMPT_MAX_LENGTH;
  const activeCommand = showAutocomplete ? filteredCommands[selectedIndex] : undefined;
  const activeCommandId = activeCommand ? `${commandListId}-option-${selectedIndex}` : undefined;

  // Submit readiness follows the submitted model and the composer's catalog
  // rules, matching what the session creation request sends.
  const limitedAccessModelIsAllowed =
    hasLimitedAccess &&
    !!displayModelOption &&
    (displayModelOption.isFree || displayModelOption.hasUserByokAvailable);
  const isModelCatalogLoaded = modelsData !== undefined;
  // Both notes require the catalog: it decides what a model costs, and the
  // failed case has its own note.
  const submittedModelNeedsCredits =
    hasLimitedAccess &&
    isModelCatalogLoaded &&
    displayModel.length > 0 &&
    !limitedAccessModelIsAllowed;
  const modelCatalogUnavailable = hasLimitedAccess && !isModelCatalogLoaded && !!modelsError;

  const creationInput = useMemo(() => {
    const trimmed = prompt.trim();
    const slashMatch = /^\s*\/([\w.-]+)(?:\s+([\s\S]*))?\s*$/.exec(trimmed);
    const slashCommand =
      slashMatch && slashCommands.some(command => command.trigger === slashMatch[1])
        ? { command: slashMatch[1], args: slashMatch[2]?.trim() ?? '' }
        : null;
    return {
      prompt: trimmed,
      mode,
      model: displayModel,
      variant: displayVariant,
      profileId: selectedProfileId ?? undefined,
      ...(requiresEnvironmentChoice(sessionEnvironment.selection)
        ? { requireEnvironmentChoice: true as const }
        : {}),
      ...(requestedEnvironment ? { requestedEnvironment } : {}),
      autoInitiate: true,
      attachments: buildCloudAgentAttachments(attachmentMessageUuid, attachmentUpload.attachments),
      ...(slashCommand
        ? {
            initialPayload: {
              type: 'command' as const,
              command: slashCommand.command,
              arguments: slashCommand.args,
            },
          }
        : {}),
    };
  }, [
    prompt,
    slashCommands,
    mode,
    displayModel,
    displayVariant,
    selectedProfileId,
    sessionEnvironment.selection.status,
    requestedEnvironment,
    attachmentMessageUuid,
    attachmentUpload.attachments,
  ]);
  const isFormValid =
    prompt.trim().length > 0 &&
    sessionEnvironment.selection.status !== 'loading' &&
    !isPromptTooLong &&
    !publicRepoUrlError &&
    displayModel.length > 0 &&
    !stackIpAllowListMessage &&
    (!stackedTarget ||
      (Boolean(stackedSource) &&
        (stackedSource?.platform === 'git' ? hasPublicRepo : selectedRepo.length > 0))) &&
    (!hasInsufficientBalance || limitedAccessModelIsAllowed) &&
    !attachmentUpload.hasUploadingAttachments;

  const handleStartSession = useCallback(() => {
    const guard = creationGuardRef.current;
    if (!guard || !guard.tryBegin()) return;

    if (stackIpAllowListMessage) {
      toast.error(stackIpAllowListMessage);
      guard.end();
      return;
    }

    if (
      !prompt.trim() ||
      attachmentUpload.hasUploadingAttachments ||
      (creationInput.initialPayload && attachmentUpload.attachments.length > 0)
    ) {
      if (creationInput.initialPayload && attachmentUpload.attachments.length > 0) {
        toast.error('Files cannot be attached to slash commands', {
          description: 'Remove the files or type a plain prompt instead.',
        });
      }
      guard.end();
      return;
    }
    if (!selectedRepo && !hasPublicRepo) {
      setStartValidation({ field: 'repository' });
      guard.end();
      return;
    }
    if (environmentBlocksStart(sessionEnvironment.selection)) {
      setStartValidation({ field: 'environment' });
      guard.end();
      return;
    }
    if (stackedTarget && !stackedSource) {
      toast.error('Cannot load the repository of the workspace you are stacking on.', {
        description: 'Open that workspace again, or start a normal session instead.',
      });
      guard.end();
      return;
    }
    if (stackedTarget && stackedSourceQuery.isError) {
      commitStackedSelection();
      toast.error(stackRefusalMessage ?? 'That workspace is no longer available to stack on.');
      setStackedWorkspaceTarget(null);
      guard.end();
      return;
    }
    if (parsedStackedWorktreeId && !parsedStackedWorktreeId.success) {
      commitStackedSelection();
      toast.error('That workspace is no longer available to stack on.');
      setStackedWorkspaceTarget(null);
      guard.end();
      return;
    }
    if (
      !hasPublicRepo &&
      organizationId &&
      selectedPlatform === 'github' &&
      !selectedGitHubIntegrationId
    ) {
      toast.error('Select the GitHub repository again.');
      guard.end();
      return;
    }
    if (!hasPublicRepo && selectedPlatform === 'bitbucket' && !bitbucketRepo) {
      toast.error('Select the Bitbucket repository again.');
      guard.end();
      return;
    }

    const submittedPrompt = prompt.trim();
    const basePath = organizationId ? `/organizations/${organizationId}/cloud` : '/cloud';
    const initialMessageId = generateMessageId();
    const stackedInput =
      stackedTarget && parsedStackedWorktreeId?.success
        ? {
            baseBranch: stackedSource?.branch ?? stackedTarget.branch,
            stackOnWorktreeId: parsedStackedWorktreeId.data,
          }
        : {};
    const sessionInput = { ...creationInput, initialMessageId, ...stackedInput };
    const request: LocalSessionRequest = organizationId
      ? {
          kind: 'new-organization-session',
          input: {
            ...sessionInput,
            organizationId,
            ...(hasPublicRepo
              ? { publicRepoUrl: trimmedPublicRepoUrl }
              : selectedPlatform === 'gitlab'
                ? { gitlabProject: selectedRepo }
                : selectedPlatform === 'bitbucket' && bitbucketRepo
                  ? { bitbucketRepo }
                  : { githubRepo: selectedRepo, githubIntegrationId: selectedGitHubIntegrationId }),
          },
        }
      : {
          kind: 'new-session',
          input: {
            ...sessionInput,
            ...(hasPublicRepo
              ? { publicRepoUrl: trimmedPublicRepoUrl }
              : selectedPlatform === 'gitlab'
                ? { gitlabProject: selectedRepo }
                : { githubRepo: selectedRepo }),
          },
        };
    if (!hasAgentModelOverride) {
      persistServerLastSelected({
        model,
        ...(variant ? { variant } : {}),
      });
    }

    // The chat opens at once from local data; the store owns the request, so it
    // continues after this panel unmounts and the chat page shows its outcome.
    const kiloSessionId = createLocalSession({
      organizationId: organizationId ?? null,
      worktreeId: null,
      request,
      repository: hasPublicRepo ? trimmedPublicRepoUrl : selectedRepo,
      branch: null,
      composer: {
        mode: creationInput.mode,
        model: creationInput.model,
        variant: creationInput.variant ?? null,
      },
      firstMessage: {
        id: initialMessageId,
        prompt: submittedPrompt,
        attachmentNames: attachmentUpload.attachments.map(a => a.file.name),
      },
    });
    // The local session owns these uploads now; clearing would delete them before prepare links them.
    // The lock stays held: the panel unmounts with this navigation, and a second
    // submit before then would create a second session.
    router.push(`${basePath}/chat?sessionId=${kiloSessionId}`);
  }, [
    attachmentUpload,
    bitbucketRepo,
    commitStackedSelection,
    createLocalSession,
    creationInput,
    hasAgentModelOverride,
    hasPublicRepo,
    model,
    persistServerLastSelected,
    variant,
    organizationId,
    prompt,
    router,
    selectedPlatform,
    selectedRepo,
    selectedGitHubIntegrationId,
    sessionEnvironment.selection,
    stackIpAllowListMessage,
    stackRefusalMessage,
    stackedTarget,
    stackedSource,
    stackedSourceQuery.isError,
    trimmedPublicRepoUrl,
  ]);

  const resizeTextarea = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    // Cap at 50% of dynamic viewport height so the textarea never outgrows the
    // screen — `dvh` accounts for mobile virtual keyboards.
    const maxHeight = window.innerHeight * 0.5;
    ta.style.height = `${Math.min(ta.scrollHeight, maxHeight)}px`;
  }, []);

  const handlePromptChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      setPrompt(e.target.value);
      resizeTextarea();
    },
    [resizeTextarea]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const files = Array.from(e.clipboardData.items)
        .filter(item => item.kind === 'file' && item.type.startsWith('image/'))
        .map(item => item.getAsFile())
        .filter((file): file is File => file !== null);
      if (files.length > 0) {
        attachmentUpload.addFiles(files);
      }
    },
    [attachmentUpload]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;

      if (handleAutocompleteKeyDown(e)) return;

      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (isFormValid) {
          void handleStartSession();
        }
      }
    },
    [handleAutocompleteKeyDown, isFormValid, handleStartSession]
  );

  const githubIdentityHint = getGitHubIdentityHint({
    selectedRepo,
    selectedPlatform,
    authorization: githubUserAuthorization,
    isLoading: isGitHubUserAuthorizationLoading,
    isError: isGitHubUserAuthorizationError,
    isDismissed: isGitHubIdentityHintDismissed !== false,
  });

  const handleDismissGitHubIdentityHint = useCallback(() => {
    markGitHubIdentityHintDismissed();
    setIsGitHubIdentityHintDismissed(true);
  }, []);

  // Dev-only: with the public-repo path enabled, render the composer without an
  // integration so a public repository URL can be used instead.
  if (isIntegrationMissing && !isPublicRepoDevEnabled) {
    return (
      <div className="relative flex h-full flex-col items-center justify-start overflow-y-auto px-4 py-8">
        <SetPageTitle title="Cloud Agent">
          <Badge variant="new">new</Badge>
        </SetPageTitle>
        <MobileSidebarToggle />
        <div className="my-auto w-full max-w-2xl">
          <RepositoryProviderOnboardingPanel
            organizationId={organizationId}
            isCheckingConnection={isCheckingConnection}
            onCheckConnection={() => void checkSourceControlConnection()}
            returnTo={organizationId ? `/organizations/${organizationId}/cloud` : '/cloud'}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex h-full flex-col items-center px-4 pt-16">
      <SetPageTitle title="Cloud Agent">
        <Badge variant="new">new</Badge>
      </SetPageTitle>
      <MobileSidebarToggle />
      <div className="w-full max-w-2xl space-y-4">
        {/* Organization members intentionally see the shared balance: the existing eligibility API returns it to members. */}
        {hasInsufficientBalance && eligibilityData && !hasLimitedAccess && (
          <InsufficientBalanceBanner
            balance={eligibilityData.balance}
            organizationId={organizationId}
            content={{ type: 'productName', productName: 'Cloud Agent' }}
          />
        )}

        {/* Free-models-available banner when balance is low but free models are usable */}
        {hasLimitedAccess && eligibilityData && (
          <InsufficientBalanceBanner
            balance={eligibilityData.balance}
            organizationId={organizationId}
            colorScheme="info"
            content={{
              type: 'custom',
              title: 'Free Models Available',
              description:
                'You can use free models in Cloud Agent. Add credits to unlock all models.',
              compactActionText: 'Add credits to unlock all models',
            }}
          />
        )}

        {/* Textarea + model toolbar container */}
        <div
          className={cn(
            'relative overflow-hidden bg-muted/30 focus-within:ring-ring rounded-lg border focus-within:ring-2',
            attachmentUpload.isDragging && 'border-transparent focus-within:ring-0'
          )}
          {...attachmentUpload.dragHandlers}
        >
          {attachmentUpload.isDragging && (
            <div
              className={cn(
                'absolute inset-0 z-10 flex items-center justify-center rounded-lg border-2 border-dashed backdrop-blur-[2px]',
                isAttachmentLimitReached
                  ? 'border-amber-500/60 bg-amber-500/10'
                  : 'border-primary/60 bg-primary/5'
              )}
            >
              <div
                className={cn(
                  'flex items-center gap-2 text-sm font-medium',
                  isAttachmentLimitReached ? 'text-amber-400' : 'text-primary'
                )}
              >
                <Upload className="h-4 w-4" />
                {isAttachmentLimitReached
                  ? `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} files attached`
                  : 'Drop files here'}
              </div>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,.txt,.md,.csv"
            multiple
            className="hidden"
            onChange={e => {
              if (e.target.files) {
                attachmentUpload.addFiles(e.target.files);
                e.target.value = '';
              }
            }}
          />
          <Popover
            open={showAutocomplete}
            onOpenChange={open => {
              if (!open) setShowAutocomplete(false);
            }}
          >
            <PopoverAnchor asChild>
              <textarea
                ref={textareaRef}
                className="max-h-[50dvh] w-full resize-none overflow-y-auto border-0 bg-transparent p-4 pb-2 text-base focus:ring-0 focus:outline-none md:text-sm"
                placeholder="What would you like to do?"
                rows={5}
                value={prompt}
                onChange={handlePromptChange}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                maxLength={CLOUD_AGENT_PROMPT_MAX_LENGTH}
                role="combobox"
                aria-expanded={showAutocomplete}
                aria-autocomplete="list"
                aria-controls={showAutocomplete ? commandListId : undefined}
                aria-activedescendant={activeCommandId}
              />
            </PopoverAnchor>
            <PopoverContent
              className="w-[var(--radix-popover-trigger-width)] min-w-[min(300px,calc(100vw-2rem))] p-0"
              side="top"
              align="start"
              sideOffset={4}
              onOpenAutoFocus={e => e.preventDefault()}
            >
              <UICommand
                shouldFilter={false}
                value={filteredCommands[selectedIndex]?.trigger ?? ''}
              >
                <CommandList
                  ref={commandListRef}
                  id={commandListId}
                  role="listbox"
                  className="max-h-64 overflow-auto"
                >
                  <CommandEmpty>No matching commands</CommandEmpty>
                  {filteredCommands.map((cmd, index) => (
                    <CommandItem
                      key={cmd.trigger}
                      id={`${commandListId}-option-${index}`}
                      value={cmd.trigger}
                      aria-selected={index === selectedIndex}
                      onSelect={() => handleSelectCommand(cmd, false)}
                      className="flex cursor-pointer flex-col items-start gap-1 px-3 py-2"
                      onMouseEnter={() => setSelectedIndex(index)}
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-sm font-medium text-blue-400">
                          /{cmd.trigger}
                        </span>
                        <span className="text-muted-foreground text-sm">{cmd.label}</span>
                      </div>
                      <span className="text-muted-foreground text-xs">{cmd.description}</span>
                    </CommandItem>
                  ))}
                </CommandList>
              </UICommand>
            </PopoverContent>
          </Popover>
          {prompt.length >= CLOUD_AGENT_PROMPT_MAX_LENGTH * 0.9 && (
            <p
              className={cn(
                'px-4 pb-1 text-xs',
                isPromptTooLong ? 'text-red-400' : 'text-muted-foreground'
              )}
            >
              {prompt.length.toLocaleString()} / {CLOUD_AGENT_PROMPT_MAX_LENGTH.toLocaleString()}{' '}
              characters
            </p>
          )}
          {attachmentUpload.attachments.length > 0 && (
            <div className="px-4 pb-1">
              <AttachmentPreviewStrip
                attachments={attachmentUpload.attachments}
                onRemove={attachmentUpload.removeAttachment}
              />
            </div>
          )}
          <div className="flex min-w-0 items-center gap-2 px-3 py-1.5">
            {/* Mobile: single trigger that opens Mode + Model + Variant */}
            <MobileToolbarPopover
              mode={mode}
              onModeChange={setMode}
              model={displayModel}
              modelOptions={modelOptions}
              onModelChange={handleModelChange}
              isLoadingModels={!modelsData}
              variant={displayVariant}
              availableVariants={displayVariants}
              onVariantChange={handleVariantChange}
              modelPickerDisabled={hasAgentModelOverride}
              modelPickerTooltip={
                hasAgentModelOverride ? `Locked by agent "${pinnedAgent.agentName}"` : undefined
              }
              variantPickerDisabled={hasAgentModelOverride}
              variantPickerTooltip={
                hasAgentModelOverride ? `Locked by agent "${pinnedAgent.agentName}"` : undefined
              }
              className="md:hidden"
              customModeOptions={customModeOptions}
              favorites
            />
            {/* Desktop: individual pickers */}
            <div className="hidden md:contents">
              <CloudAgentModeCombobox
                value={mode}
                onValueChange={setMode}
                customOptions={customModeOptions}
                variant="compact"
                className="min-w-0"
              />
              {hasAgentModelOverride ? (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className="text-muted-foreground flex h-9 min-w-0 items-center rounded-md border border-dashed px-2 text-xs">
                      <span className={cn('truncate', !displayModelOption && 'font-mono')}>
                        {displayModelLabel}
                      </span>
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="text-xs">
                    Model is locked by agent &ldquo;{pinnedAgent.agentName}
                    &rdquo;
                  </TooltipContent>
                </Tooltip>
              ) : (
                <ModelCombobox
                  models={modelOptions}
                  value={model}
                  onValueChange={handleModelChange}
                  isLoading={!modelsData}
                  variant="compact"
                  className="min-w-0"
                  favorites
                />
              )}
              {hasAgentModelOverride
                ? displayVariant && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div className="text-muted-foreground flex h-9 min-w-0 items-center gap-1.5 rounded-md border border-dashed px-2 text-xs">
                          <Brain className="h-3.5 w-3.5 shrink-0 opacity-70" />
                          <span className="truncate">{thinkingEffortLabel(displayVariant)}</span>
                        </div>
                      </TooltipTrigger>
                      <TooltipContent side="top" className="text-xs">
                        Locked by agent &ldquo;{pinnedAgent.agentName}
                        &rdquo;
                      </TooltipContent>
                    </Tooltip>
                  )
                : availableVariants.length > 0 && (
                    <VariantCombobox
                      variants={availableVariants}
                      value={variant}
                      onValueChange={handleVariantChange}
                      className="min-w-0"
                    />
                  )}
            </div>

            {slashCommands.length > 0 && (
              <div className="hidden xl:block">
                <BrowseCommandsDialog commands={slashCommands} />
              </div>
            )}

            <div className="flex-1" />

            <UIButton
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => fileInputRef.current?.click()}
              className="relative h-8 w-8 rounded-lg before:absolute before:-inset-1.5"
              title="Attach files"
              aria-label="Attach files"
            >
              <Paperclip className="h-4 w-4" />
            </UIButton>
            <Popover
              open={Boolean(startValidationMessage)}
              onOpenChange={open => {
                if (!open) setStartValidation(null);
              }}
            >
              <PopoverAnchor asChild>
                <UIButton
                  type="button"
                  variant="primary"
                  size="icon"
                  onClick={() => void handleStartSession()}
                  disabled={!isFormValid || attachmentUpload.hasUploadingAttachments}
                  className="relative h-8 w-8 rounded-lg before:absolute before:-inset-1.5"
                  aria-describedby={
                    startValidationMessage ? 'new-session-start-validation' : undefined
                  }
                  aria-label="Start session"
                >
                  <Send className="h-4 w-4" />
                </UIButton>
              </PopoverAnchor>
              <PopoverContent
                id="new-session-start-validation"
                role="alert"
                side="left"
                sideOffset={8}
                className="flex w-auto max-w-[min(16rem,calc(100vw-2rem))] items-center gap-2 p-3 text-xs"
                onOpenAutoFocus={event => event.preventDefault()}
                onCloseAutoFocus={event => event.preventDefault()}
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-400" aria-hidden />
                {startValidationMessage}
                <PopoverArrow className="fill-popover" />
              </PopoverContent>
            </Popover>
          </div>
        </div>

        {submittedModelNeedsCredits && (
          <p className="text-muted-foreground px-1 text-xs" role="status">
            {hasAgentModelOverride
              ? `Agent "${pinnedAgent.agentName}" uses a model that needs credits. Pick another agent or add credits.`
              : 'This model needs credits. Pick a free model or add credits.'}
          </p>
        )}

        {modelCatalogUnavailable && (
          <p className="text-muted-foreground px-1 text-xs" role="status">
            The model list did not load, so start is unavailable. Reload the page to try again.
          </p>
        )}

        {/* Session context (outside prompt box): code source left, sandbox setup right */}
        <div className="@container/context flex flex-col gap-1.5">
          <div className="flex flex-col items-start gap-2 @xl/context:flex-row @xl/context:items-center">
            <div className={contextGroupClassName}>
              {stackedTarget ? (
                <span
                  className={cn(contextSegmentClassName, 'text-foreground')}
                  title={`${stackedSource?.repository ?? stackedTarget.repository}: set by the workspace you stack on`}
                >
                  <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
                  <SegmentText className="max-w-[min(16rem,50vw)]">
                    {stackedSource?.repository ?? stackedTarget.repository}
                  </SegmentText>
                </span>
              ) : (
                <Popover open={repoPopoverOpen} onOpenChange={setRepoPopoverOpen}>
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      className={cn(
                        contextSegmentClassName,
                        interactiveContextSegmentClassName,
                        selectedRepo && 'text-foreground'
                      )}
                    >
                      <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
                      <SegmentText className="max-w-[min(16rem,50vw)]">
                        {(hasPublicRepo ? trimmedPublicRepoUrl : '') ||
                          selectedRepo ||
                          'Repository'}
                      </SegmentText>
                      <ChevronDown className="size-3 shrink-0 opacity-50" aria-hidden="true" />
                    </button>
                  </PopoverTrigger>
                  <PopoverContent className="w-[min(20rem,calc(100vw-2rem))] p-0" align="start">
                    {isPublicRepoDevEnabled && (
                      <div className="space-y-2 border-b p-3">
                        <label
                          htmlFor="new-session-public-repo-url"
                          className="text-muted-foreground text-xs font-medium"
                        >
                          Public repository URL
                        </label>
                        <Input
                          id="new-session-public-repo-url"
                          type="url"
                          inputMode="url"
                          spellCheck={false}
                          autoComplete="off"
                          placeholder="https://github.com/owner/repo.git"
                          value={publicRepoUrl}
                          onChange={event => {
                            setPickedPublicRepoUrl(event.target.value);
                            setStartValidation(null);
                          }}
                          aria-invalid={publicRepoUrlError ? true : undefined}
                          aria-describedby={
                            publicRepoUrlError
                              ? 'new-session-public-repo-error'
                              : 'new-session-public-repo-help'
                          }
                        />
                        {publicRepoUrlError ? (
                          <p id="new-session-public-repo-error" className="text-xs text-red-400">
                            {publicRepoUrlError}
                          </p>
                        ) : (
                          <p
                            id="new-session-public-repo-help"
                            className="text-muted-foreground text-xs"
                          >
                            Local dev only. Clones a public repository without a source-control
                            integration.
                          </p>
                        )}
                      </div>
                    )}

                    {isLoadingRepos ? (
                      <div className="text-muted-foreground p-4 text-center text-sm">
                        Loading repositories...
                      </div>
                    ) : repoError ? (
                      <div className="p-4 text-center text-sm text-red-400">
                        Failed to load repositories
                      </div>
                    ) : unifiedRepositories.length === 0 ? (
                      <div className="text-muted-foreground space-y-2 p-4 text-center text-sm">
                        <p>No repositories found</p>
                        {organizationId &&
                          bitbucketRepoData?.status === 'temporarily_unavailable' && (
                            <p>The Bitbucket repository cache is temporarily unavailable.</p>
                          )}
                        {organizationId &&
                          bitbucketIntegrationHref &&
                          bitbucketRepoData?.status &&
                          bitbucketRepoData.status !== 'available' &&
                          bitbucketRepoData.status !== 'temporarily_unavailable' && (
                            <Link
                              href={bitbucketIntegrationHref}
                              className="text-link hover:text-link-hover underline underline-offset-4"
                            >
                              {bitbucketRepoData.status === 'reconnect_required' ||
                              bitbucketRepoData.status === 'insufficient_permissions'
                                ? 'Replace the Bitbucket token'
                                : bitbucketRepoData.status === 'invalid_request'
                                  ? 'Review the Bitbucket connection'
                                  : 'Connect Bitbucket'}
                            </Link>
                          )}
                        <UIButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => void refreshRepositories()}
                          disabled={isRefreshingRepos}
                          className="mx-auto"
                        >
                          <RefreshCw
                            className={cn('size-3.5', isRefreshingRepos && 'animate-spin')}
                          />
                          {isRefreshingRepos
                            ? 'Refreshing repositories...'
                            : 'Refresh repositories'}
                        </UIButton>
                      </div>
                    ) : (
                      <div onKeyDownCapture={handleRepositoryPickerKeyDown}>
                        <UICommand shouldFilter={false}>
                          <div className="flex items-center border-b pr-2 [&_[cmdk-input-wrapper]]:flex-1 [&_[cmdk-input-wrapper]]:border-b-0">
                            <CommandInput
                              ref={repositoryPickerInputRef}
                              value={repositorySearch}
                              onValueChange={handleRepositorySearchChange}
                              placeholder="Search repositories..."
                            />
                            <button
                              type="button"
                              onClick={() => void refreshRepositories()}
                              disabled={isRefreshingRepos}
                              className="text-muted-foreground hover:text-foreground shrink-0 rounded-sm p-1 disabled:opacity-50"
                              aria-label="Refresh repositories"
                              title="Refresh repositories"
                            >
                              <RefreshCw
                                className={cn('h-3.5 w-3.5', isRefreshingRepos && 'animate-spin')}
                              />
                            </button>
                          </div>
                          {(bitbucketRepoData?.status === 'reconnect_required' ||
                            bitbucketRepoData?.status === 'insufficient_permissions') &&
                            bitbucketIntegrationHref && (
                              <div className="border-b px-3 py-2 text-xs">
                                <Link
                                  href={bitbucketIntegrationHref}
                                  className="text-link hover:text-link-hover underline underline-offset-4"
                                >
                                  Replace the Bitbucket token to list repositories
                                </Link>
                              </div>
                            )}
                          {repositoryPickerLayout.options.length === 0 ? (
                            <CommandEmpty>No repositories match your search</CommandEmpty>
                          ) : (
                            <CommandList
                              ref={repositoryPickerListRef}
                              id={repositoryPickerListId}
                              role="listbox"
                              className="max-h-64 overflow-auto"
                            >
                              <div
                                style={{
                                  position: 'relative',
                                  height: repositoryPickerLayout.totalHeight,
                                }}
                              >
                                {visibleRepositoryEntries.map(entry =>
                                  entry.type === 'heading' ? (
                                    <div
                                      key={entry.key}
                                      role="presentation"
                                      className="text-muted-foreground px-2 text-xs font-medium"
                                      style={{
                                        position: 'absolute',
                                        top: entry.top,
                                        left: 0,
                                        right: 0,
                                        height: entry.height,
                                        display: 'flex',
                                        alignItems: 'center',
                                      }}
                                    >
                                      {entry.heading}
                                    </div>
                                  ) : (
                                    <RepoCommandItem
                                      key={entry.key}
                                      id={`${repositoryPickerListId}-option-${entry.optionIndex}`}
                                      repo={entry.repo}
                                      optionIndex={entry.optionIndex}
                                      isActive={
                                        entry.optionIndex === effectiveRepositoryActiveIndex
                                      }
                                      isSelected={isSelectedRepository(entry.repo)}
                                      onActive={setRepositoryActiveIndex}
                                      onSelect={handleRepoPillSelect}
                                      style={{
                                        position: 'absolute',
                                        top: entry.top,
                                        left: 0,
                                        right: 0,
                                        height: entry.height,
                                      }}
                                    />
                                  )
                                )}
                              </div>
                            </CommandList>
                          )}
                        </UICommand>
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
              )}
              {stackedTarget && (
                <StackedOnSegment
                  branch={stackedSource?.branch ?? stackedTarget.branch}
                  prNumber={stackedTarget.prNumber}
                  status={
                    stackedSource ? 'ready' : stackedSourceQuery.isError ? 'missing' : 'loading'
                  }
                  onRemove={() => {
                    commitStackedSelection();
                    setStackedWorkspaceTarget(null);
                  }}
                />
              )}
            </div>

            <div className={cn(contextGroupClassName, '@xl/context:ml-auto')}>
              <RepositoryEnvironmentChip
                organizationId={organizationId}
                repository={environmentRepository}
                repositoryLabel={selectedRepo}
                environments={sessionEnvironment.matches}
                environment={repositoryEnvironment}
                onChooseEnvironment={environmentId => {
                  setStartValidation(null);
                  sessionEnvironment.chooseEnvironment(environmentId);
                }}
                selectedProfileId={selectedProfileId}
              />
              <ProfilePickerPopover
                organizationId={organizationId}
                currentUserId={userId}
                selectedOverrideProfileId={selectedProfileId}
                onOverrideProfileSelect={setSelectedProfileId}
                repoFullName={selectedRepo || undefined}
                platform={profileBindingPlatform}
                environment={repositoryEnvironment}
              />
            </div>
          </div>
          {(stackIpAllowListMessage ||
            stackRefusalMessage ||
            (stackedTarget && !stackedSource && stackedSourceQuery.isError)) && (
            <p className="text-status-destructive text-xs" role="status">
              {stackIpAllowListMessage ??
                stackRefusalMessage ??
                'This workspace is being deleted or no longer exists. Remove the stack target and start a normal session.'}
            </p>
          )}
          {
            <NewSessionComputePrice
              organizationId={organizationId ?? undefined}
              repository={environmentRepository}
              environment={repositoryEnvironment}
              enabled={!repositoryAutoSelectionPending}
            />
          }
        </div>

        {githubNotices.length > 0 && (
          <div className="flex flex-col gap-1" role="status">
            {githubNotices.map(notice => (
              <p
                key={notice.kind}
                className="flex flex-wrap items-center gap-1 text-xs text-amber-400"
              >
                <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{notice.message}</span>
                {notice.kind === 'reconnect' ? (
                  <Link
                    href={notice.settingsHref}
                    className="text-link hover:text-link-hover underline underline-offset-4"
                  >
                    Review the GitHub connection
                  </Link>
                ) : (
                  <button
                    type="button"
                    onClick={() => void refreshGitHubRepositories()}
                    disabled={isRefreshingGitHubRepos}
                    className="underline underline-offset-4 hover:text-foreground disabled:opacity-50"
                  >
                    {isRefreshingGitHubRepos ? 'Refreshing...' : 'Refresh'}
                  </button>
                )}
              </p>
            ))}
          </div>
        )}

        {githubIdentityHint && (
          <ContextualTip {...githubIdentityHint} onDismiss={handleDismissGitHubIdentityHint} />
        )}
      </div>
    </div>
  );
}

function ContextualTip({ body, linkLabel, href, onDismiss }: ContextualTipProps) {
  return (
    <div className="group/tip flex max-w-full justify-center text-center" role="status">
      <div className="text-muted-foreground inline-flex max-w-full items-start justify-center gap-1 text-xs">
        <span aria-hidden="true" className="invisible mr-1 shrink-0 px-1">
          Dismiss
        </span>
        <span className="text-foreground font-medium">Tip:</span>
        <span aria-hidden="true" className="text-border">
          &middot;
        </span>
        <span className="min-w-0">
          {body}{' '}
          <Link
            href={href}
            className="text-blue-400 hover:text-blue-300 hover:underline focus-visible:underline"
          >
            {linkLabel}
          </Link>
        </span>
        <button
          type="button"
          className="text-muted-foreground/70 hover:text-foreground focus-visible:text-foreground focus-visible:ring-ring pointer-events-none -my-4 ml-1 shrink-0 cursor-pointer rounded-sm px-1 py-4 underline decoration-border underline-offset-4 opacity-0 transition-opacity group-focus-within/tip:pointer-events-auto group-focus-within/tip:opacity-100 group-hover/tip:pointer-events-auto group-hover/tip:opacity-100 focus-visible:ring-1 focus-visible:outline-none [@media(any-pointer:coarse)]:pointer-events-auto [@media(any-pointer:coarse)]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

// Internal sub-component for repo items in the Command list
function RepoCommandItem({
  id,
  repo,
  optionIndex,
  isActive,
  isSelected,
  onActive,
  onSelect,
  style,
}: {
  id?: string;
  repo: RepositoryOption;
  optionIndex?: number;
  isActive?: boolean;
  isSelected: boolean;
  onActive?: (index: number) => void;
  onSelect: (repo: RepositoryOption) => void;
  style?: React.CSSProperties;
}) {
  return (
    <div
      id={id}
      role="option"
      aria-selected={isActive === true}
      data-selected={isActive === true}
      data-value={`${repo.fullName} ${repo.platformAccountLogin ?? ''} ${repo.githubAppType ?? ''} ${repo.platformIntegrationId ?? ''}`}
      onClick={() => onSelect(repo)}
      onMouseEnter={() => {
        if (optionIndex !== undefined) onActive?.(optionIndex);
      }}
      onMouseMove={() => {
        if (optionIndex !== undefined) onActive?.(optionIndex);
      }}
      className={cn('flex items-center gap-2', isActive && 'bg-accent text-accent-foreground')}
      style={style}
    >
      {repo.private ? (
        <Lock className="size-3.5 text-yellow-500" />
      ) : (
        <Unlock className="size-3.5 text-gray-500" />
      )}
      <span className="truncate">{repo.fullName}</span>
      {repo.platform === 'github' && repo.githubAppType === 'lite' && (
        <span className="text-xs text-muted-foreground">Lite</span>
      )}
      <Check className={cn('ml-auto h-4 w-4', isSelected ? 'opacity-100' : 'opacity-0')} />
    </div>
  );
}
