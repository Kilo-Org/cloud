/* eslint-disable max-lines -- the mounted new-session screen mock harness needs one mock block per hook */
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { type InstancePickerInstance } from '@/lib/picker-bridge';

import { NewSessionScreenBody } from './new-session-screen-body';

type ModeOption = { value: string; label: string; description: string };
type FixtureModelOption = {
  id: string;
  name: string;
  variants: string[];
  isPreferred: boolean;
  isFree?: boolean;
  hasUserByokAvailable?: boolean;
};
type FixtureModelView = {
  selectedValue: string;
  selectedVariant: string;
  options: SessionModelOption[];
  isSelectionUnavailable: boolean;
  spawnSelection: null;
};
type CapturedFormProps = {
  mode: string;
  customOptions: ModeOption[];
  modelLocked: boolean;
  modelLockLabel?: string;
  model: string;
  selectedProfileId: string | null;
  eligibilityNotice: {
    balance: number;
    minimumBalance: number;
    onAddCredits: () => void;
  } | null;
  isStartDisabled: boolean;
  startBlockedReason: string | null;
  onSelectProfile: (id: string | null) => void;
  onModeChange: (mode: string) => void;
  onChangeRunOnInstance: (next: { connectionId: string } | null) => void;
  runOnInstance: InstancePickerInstance | null;
  instanceList: InstancePickerInstance[];
};

const routerPush = vi.hoisted(() => vi.fn());
const agentProfileReads = vi.hoisted(
  () => [] as { profileId: string | undefined; enabled: boolean }[]
);

const formProps = vi.hoisted(() => ({
  current: null as CapturedFormProps | null,
}));

const fixture = vi.hoisted(() => {
  const profile = (id: string, isDefault: boolean) => ({
    id,
    name: id,
    description: null,
    isDefault,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
  });
  const agentsByProfile: Record<
    string,
    { slug: string; name: string; config: Record<string, unknown> }[]
  > = {
    'profile-default': [{ slug: 'default-agent', name: 'Default Agent', config: {} }],
    'profile-override': [
      {
        slug: 'override-agent',
        name: 'Override Agent',
        config: { model: 'anthropic/claude-pinned', variant: 'high' },
      },
    ],
    'profile-other': [{ slug: 'other-agent', name: 'Other Agent', config: {} }],
  };
  const defaultModelView: FixtureModelView = {
    selectedValue: 'default/model',
    selectedVariant: '',
    options: [],
    isSelectionUnavailable: false,
    spawnSelection: null,
  };
  return {
    profiles: [
      profile('profile-default', true),
      profile('profile-override', false),
      profile('profile-other', false),
    ],
    agentsByProfile,
    initialMode: 'code' as string,
    profileListLoading: false as boolean,
    cliAgents: [] as { slug: string; name: string }[],
    listInstancesData: undefined as { instances: InstancePickerInstance[] } | undefined,
    balance: 1 as number | undefined,
    models: [] as FixtureModelOption[],
    defaultModelView,
    modelView: { ...defaultModelView },
  };
});

function idleQuery(data?: unknown) {
  return {
    data,
    isLoading: false,
    isPending: false,
    isFetching: false,
    isFetched: true,
    isSuccess: data !== undefined,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };
}

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[] }) => {
    const key = Array.isArray(options.queryKey) ? options.queryKey[0] : undefined;
    if (Array.isArray(key) && key[0] === 'user' && key[1] === 'getContextBalance') {
      return idleQuery(
        fixture.balance === undefined
          ? undefined
          : { balance: fixture.balance, isDepleted: fixture.balance <= 0 }
      );
    }
    if (key === 'agentProfiles.list') {
      return idleQuery(fixture.profiles);
    }
    if (key === 'agentProfiles.listCombined') {
      return idleQuery();
    }
    if (key === 'activeSessions.listInstances') {
      return idleQuery(fixture.listInstancesData);
    }
    return idleQuery();
  },
  useQueryClient: () => ({}),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentProfiles: {
      list: { queryOptions: () => ({ queryKey: ['agentProfiles.list'] }) },
      listCombined: {
        queryOptions: () => ({ queryKey: ['agentProfiles.listCombined'] }),
      },
    },
    activeSessions: {
      listInstances: {
        queryOptions: () => ({ queryKey: ['activeSessions.listInstances'] }),
      },
    },
    user: {
      getContextBalance: {
        queryOptions: ({ organizationId }: { organizationId?: string } = {}) => ({
          queryKey: [
            ['user', 'getContextBalance'],
            {
              input: organizationId === undefined ? {} : { organizationId },
              type: 'query',
            },
          ],
          queryFn: () =>
            Promise.resolve({
              balance: fixture.balance ?? 0,
              isDepleted: (fixture.balance ?? 0) <= 0,
            }),
        }),
      },
    },
  }),
  trpcClient: {},
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileList: (organizationId?: string) => ({
    orgProfiles: [],
    personalProfiles:
      organizationId === undefined && !fixture.profileListLoading ? fixture.profiles : [],
    effectiveDefaultId: fixture.profileListLoading
      ? null
      : (fixture.profiles.find(p => p.isDefault)?.id ?? null),
    isLoading: fixture.profileListLoading,
    isError: false,
    error: null,
    isRefetching: false,
    refetch: vi.fn(),
  }),
  useAgentProfileAgents: (
    profileId: string | undefined,
    _organizationId: string | undefined,
    options?: { enabled?: boolean }
  ) => {
    agentProfileReads.push({ profileId, enabled: options?.enabled ?? true });
    const targetProfileId =
      profileId ?? fixture.profiles.find(profile => profile.isDefault)?.id ?? '';
    return {
      data: fixture.agentsByProfile[targetProfileId] ?? [],
      isLoading: false,
      isSuccess: true,
    };
  },
}));

vi.mock('@/components/agents/new-session-configure-form', () => ({
  NewSessionConfigureForm: (props: CapturedFormProps) => {
    formProps.current = props;
    return null;
  },
}));

vi.mock('@/components/agents/new-session-github-identity-hint', () => ({
  NewSessionGitHubIdentityHint: 'NewSessionGitHubIdentityHint',
}));

vi.mock('@/components/agents/new-session-github-identity-hint-state', () => ({
  useNewSessionGitHubIdentityHint: () => ({
    isDismissed: false,
    hasDismissedLoaded: true,
    authorization: undefined,
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    ready: true,
  }),
}));

vi.mock('@/components/agents/new-session-model-provider', async () => {
  const { useState } = await import('react');
  return {
    useNewSessionModelState: () => {
      const [mode, setMode] = useState(fixture.initialMode);
      const [model, setModel] = useState('');
      const [variant, setVariant] = useState('');
      return {
        mode,
        setMode,
        model,
        setModel,
        variant,
        setVariant,
        modelSelectionFailure: null,
      };
    },
  };
});

vi.mock('@/components/agents/use-new-session-organization', () => ({
  useNewSessionOrganization: () => ({ organizationId: undefined, isCloneEntry: false }),
}));

vi.mock('@/components/agents/use-new-session-prefill', () => ({
  useNewSessionPrefill: () => ({
    prompt: undefined,
    todoId: undefined,
    todoTitle: undefined,
    repo: undefined,
  }),
  useNewSessionPrefillTargets: () => ({
    selectedRepo: '',
    setSelectedRepo: vi.fn(),
    repoSeedPending: false,
    isSeededRepoSelection: false,
    storedRepoSeedPending: false,
    routeRepoSeedApplied: false,
  }),
}));

vi.mock('@/components/agents/use-new-session-creator', () => ({
  useNewSessionCreator: () => ({
    createSessionFromDraft: vi.fn(),
    promptRef: { current: '' },
  }),
}));

vi.mock('@/components/agents/new-session-model-view', () => ({
  resolveNewSessionModelView: () => fixture.modelView,
}));

vi.mock('@/components/agents/new-session-prompt-seed', () => ({
  resolveNewSessionPromptSeedDecision: () => ({ type: 'settle' }),
}));

vi.mock('@/components/agents/new-session-repository-state', () => ({
  isStoredRepoSelectionGone: () => false,
  resetSelectedBranchOverrides: vi.fn(),
}));

vi.mock('@/components/agents/new-session-repository-settle', () => ({
  isRepositoryRegionSettled: () => true,
}));

vi.mock('@/components/agents/new-session-prefill', () => ({
  readCloneFromKiloSessionId: () => null,
  readCloneSourceTitle: () => null,
  readCloneUpToMessageId: () => '',
  readForkPrefillText: () => '',
  readForkSourceIsCloudAgent: () => false,
}));

vi.mock('@/components/agents/use-new-session-arrival-focus', () => ({
  useNewSessionArrivalFocus: () => false,
}));

vi.mock('@/components/agents/use-new-session-discard-guard', () => ({
  useNewSessionDiscardGuard: () => ({ discardConfirm: null }),
}));

vi.mock('@/components/agents/use-continue-cloud-create', () => ({
  useContinueCloudCreate: () => vi.fn(),
}));

vi.mock('@/lib/use-new-session-share-remote', () => ({
  useNewSessionShareRemote: (args: {
    setRunOnInstance: (next: { connectionId: string } | null) => void;
  }) => ({
    remoteSpawn: {
      isSpawningRemote: false,
      showInstanceDisconnectedNote: false,
      remoteSpawnFailure: null,
      onStart: vi.fn(),
    },
    handleRunOnInstanceChange: (next: { connectionId: string } | null) => {
      args.setRunOnInstance(next);
    },
  }),
}));

vi.mock('@/lib/use-new-session-repos', () => ({
  useNewSessionRepos: () => ({
    repositories: [],
    recents: [],
    groups: [],
    isRetrying: false,
    reposSettled: true,
    providerQueriesResolved: true,
    openIntegration: vi.fn(),
    connectingProvider: null,
    refreshReposForceFresh: vi.fn(),
  }),
}));

vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({
    models: fixture.models,
    isLoading: false,
    isError: false,
    isFetching: false,
    isFetched: true,
    refetch: vi.fn(),
  }),
}));

vi.mock('@/lib/hooks/use-instance-model-catalog', () => ({
  useInstanceModelCatalog: () => ({ catalog: [], isLoading: false }),
}));

vi.mock('@/lib/hooks/use-cli-agents', () => ({
  useCliAgents: (target: unknown) => ({
    agents: target ? fixture.cliAgents : [],
    settled: true,
  }),
}));

vi.mock('@/lib/hooks/use-collapsed-connect-ctas-preference', () => ({
  useCollapsedConnectCtas: () => ({ hasLoaded: true }),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));

vi.mock('@/lib/hooks/use-launch-folder', () => ({
  useLaunchFolder: () => ['', vi.fn()],
}));

vi.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => ({
    lastSelected: null,
    isLoading: false,
    isSuccess: true,
    setLastSelected: vi.fn(),
  }),
}));

vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({ data: [] }),
}));

vi.mock('@/lib/hooks/use-persisted-agent-model', () => ({
  getStoredModelPreference: () => undefined,
  usePersistedAgentModel: () => ({ stored: {}, hasLoaded: true, saveModel: vi.fn() }),
}));

vi.mock('@/lib/hooks/use-persisted-run-on-destination', () => ({
  usePersistedRunOnDestination: () => ({
    storedConnectionId: null,
    hasLoaded: true,
    saveRunOn: vi.fn(),
  }),
}));

vi.mock('@/lib/hooks/use-themed-action-sheet', () => ({
  useThemedActionSheetOptions: () => ({}),
}));

vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => vi.fn(),
}));

vi.mock('@kilocode/cloud-agent-sdk/session-model-options', () => ({
  buildSessionModelCatalogRows: () => [],
  createRemoteModelOverride: () => null,
}));

vi.mock('@/lib/hooks/todo-session-link', () => ({
  linkStartedTodoSession: vi.fn(),
}));

vi.mock('@/lib/hooks/remote-instance-spawn-classifier', () => ({
  FORK_CUT_NOT_SYNCED_KEY: 'fork-cut-not-synced',
  resolveCloneCapabilityRefusal: () => null,
}));

vi.mock('@/lib/agent-attachments/use-agent-attachment-upload', () => ({
  useAgentAttachmentUpload: () => ({
    attachments: [],
    hasUnclaimedAttachments: false,
    hasFailedAttachments: false,
    isUploading: false,
    addCandidates: vi.fn(() => Promise.resolve()),
    removeAttachment: vi.fn(),
    retryAttachment: vi.fn(),
    moveAttachment: vi.fn(),
    reorderAttachments: vi.fn(),
    releaseUnclaimedUploads: vi.fn(),
  }),
}));

vi.mock('@/lib/agent-attachments/constants', () => ({
  AGENT_ATTACHMENT_MAX_FILES: 5,
}));

vi.mock('@/lib/agent-attachments/use-android-pending-picker-recovery', () => ({
  useAndroidPendingPickerRecovery: vi.fn(),
}));

vi.mock('@/lib/agent-attachments/attachment-picker', () => ({
  pickAgentAttachments: vi.fn(),
}));

vi.mock('@/components/agents/attachment-picker', () => ({
  pickAgentAttachments: vi.fn(),
}));

vi.mock('@/lib/cloud-environments/use-session-environment', () => ({
  useSessionEnvironment: () => ({
    selection: { status: 'idle' },
    environment: null,
    matches: [],
    isError: false,
    buildStatusFor: () => undefined,
    buildStatusFailedFor: () => false,
    retryBuildStatus: vi.fn(),
    chooseEnvironment: vi.fn(),
    retryEnvironmentList: vi.fn(),
    retryEnvironmentCart: vi.fn(),
  }),
}));

vi.mock('@/lib/cloud-environments/environment-selection', () => ({
  environmentBlocksStart: () => false,
  requestedEnvironmentForSelection: () => undefined,
  requiresEnvironmentChoice: () => false,
}));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: vi.fn() }),
}));

vi.mock('@/lib/route-params', () => ({
  parseParam: (value: unknown) => (typeof value === 'string' ? value : undefined),
}));

vi.mock('@/lib/route-registry', () => ({
  profilePickerSlot: { set: vi.fn() },
  UNFENCED_ROUTE_KEY: 'unfenced',
}));

vi.mock('@/lib/share-payload', () => ({
  clearSharePayload: vi.fn(),
  peekSharePayload: () => null,
}));

vi.mock('@/lib/session-display-title', () => ({
  sessionDisplayTitle: (value: string | null) => value ?? 'Session',
}));

vi.mock('@/lib/remote-spawn-admission', () => ({
  startPlanRefusal: () => null,
}));

vi.mock('@/lib/refusal-toast', () => ({
  announceTrialRefusal: vi.fn(),
}));

vi.mock('@/lib/server-error-copy', () => ({
  isTrialExpiredRefusal: () => false,
}));

vi.mock('@/lib/voice-input/voice-input-submit', () => ({
  settleVoiceInputBeforeSubmit: ({ submit }: { submit: () => Promise<void> }) => submit(),
}));

vi.mock('@/components/agents/cloud-prepare-error-display', () => ({
  cloudPrepareFailureMessage: () => 'failed',
}));

vi.mock('@/components/agents/mobile-session-manager', () => ({
  isCloudPrepareRetryableError: () => false,
}));

vi.mock('@/lib/new-session-submit', () => ({
  resolveContinueStartDisabled: () => false,
  resolveGatewayModelsReadFailed: () => false,
  resolveNewSessionConnectProvider: () => null,
  resolveNewSessionProfileGate: () => ({ ready: true }),
  resolveNewSessionStartBlockedReason: () => null,
  resolveNewSessionStartDisabled: () => false,
  resolveRemoteStartMissingContent: () => false,
}));

vi.mock('@/lib/profile-agent-navigation', () => ({
  getRepoBindingsPath: () => '/',
}));

vi.mock('@/lib/persist/drafts', () => ({
  NEW_SESSION_DRAFT_KEY: 'new-session-draft',
  newSessionRepositoryDraftKey: () => 'repository-draft',
  resolvePrefillOverDraft: (share: string | null, draft: string | null) => share ?? draft ?? null,
  saveDraft: vi.fn(),
  clearDraft: vi.fn(() => Promise.resolve(true)),
  flushDraft: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: vi.fn(),
}));

vi.mock('@/lib/persist/use-draft-load', () => ({
  useFencedDraftLoad: () => ({ settled: true, value: null }),
  useRemoteSpawnDraftCleanup: () => ({
    markRemoteSpawnAttempted: vi.fn(),
    markRemoteSpawnFailed: vi.fn(),
  }),
}));

vi.mock('@/lib/trial-refusal', () => ({
  useBillingAction: () => null,
  useCanManageBilling: () => false,
  useTrialRefusalAction: () => null,
}));

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@/i18n/plain-copy', () => ({
  stripInlineCodeMarkers: (text: string) => text,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-native', () => ({
  Keyboard: { dismiss: vi.fn() },
  View: 'View',
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  usePreventRemove: vi.fn(),
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('@expo/react-native-action-sheet', () => ({
  useActionSheet: () => ({ showActionSheetWithOptions: vi.fn() }),
}));

vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/context-control', () => ({ ContextControl: 'ContextControl' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field-label', () => ({ FormFieldLabel: 'FormFieldLabel' }));
vi.mock('@/components/agents/environment-sheet', () => ({
  EnvironmentSheet: 'EnvironmentSheet',
}));
vi.mock('@/components/agents/new-session-cloud-environment-row', () => ({
  NewSessionCloudEnvironmentRow: 'NewSessionCloudEnvironmentRow',
}));
vi.mock('@/components/todos/save-draft-as-todo-sheet', () => ({
  SaveDraftAsTodoSheet: 'SaveDraftAsTodoSheet',
}));

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  formProps.current = null;
  agentProfileReads.length = 0;
  fixture.initialMode = 'code';
  fixture.profileListLoading = false;
  fixture.cliAgents = [];
  fixture.listInstancesData = undefined;
  fixture.balance = 1;
  fixture.models = [];
  fixture.modelView = { ...fixture.defaultModelView };
  routerPush.mockReset();
});

describe('NewSessionScreenBody profile override', () => {
  it('resolves custom modes and the model lock from the selected override profile', () => {
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    expect(formProps.current?.selectedProfileId).toBeNull();
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual(['default-agent']);
    expect(formProps.current?.modelLocked).toBe(false);
    // The resolved default is left to the server under the omitted-profileId
    // key, so the agents read does not switch keys once the profile list lands.
    expect(agentProfileReads.every(read => read.profileId === undefined)).toBe(true);

    act(() => {
      formProps.current?.onSelectProfile('profile-override');
    });

    expect(formProps.current?.selectedProfileId).toBe('profile-override');
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual([
      'override-agent',
    ]);
    expect(agentProfileReads.at(-1)).toEqual({ profileId: 'profile-override', enabled: true });

    act(() => {
      formProps.current?.onSelectProfile(null);
    });
    expect(agentProfileReads.at(-1)).toEqual({ profileId: undefined, enabled: true });
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual(['default-agent']);

    act(() => {
      formProps.current?.onSelectProfile('profile-override');
    });

    act(() => {
      formProps.current?.onModeChange('override-agent');
    });

    expect(formProps.current?.modelLocked).toBe(true);
    expect(formProps.current?.modelLockLabel).toBe('Override Agent');
    expect(formProps.current?.model).toBe('anthropic/claude-pinned');
  });

  it('reads the default agents immediately during the profile list load', () => {
    fixture.profileListLoading = true;
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    expect(agentProfileReads.length).toBeGreaterThan(0);
    expect(agentProfileReads.at(-1)).toEqual({ profileId: undefined, enabled: true });
  });

  it('gates a prefilled override only until the profile list resolves', () => {
    fixture.profileListLoading = true;
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    act(() => {
      formProps.current?.onSelectProfile('profile-override');
    });
    expect(agentProfileReads.at(-1)).toEqual({ profileId: undefined, enabled: false });

    fixture.profileListLoading = false;
    act(() => {
      renderer?.update(<NewSessionScreenBody />);
    });
    expect(agentProfileReads.at(-1)).toEqual({ profileId: 'profile-override', enabled: true });
  });

  it('reads the default agents immediately on a remote target even during the profile list load', () => {
    fixture.profileListLoading = true;
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    act(() => {
      formProps.current?.onSelectProfile('profile-override');
      formProps.current?.onChangeRunOnInstance({ connectionId: 'conn-1' });
    });
    expect(agentProfileReads.at(-1)).toEqual({ profileId: undefined, enabled: true });
  });

  it('revalidates a picked custom mode when the override profile changes or clears', () => {
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });
    act(() => {
      formProps.current?.onSelectProfile('profile-override');
      formProps.current?.onModeChange('override-agent');
    });
    expect(formProps.current?.mode).toBe('override-agent');

    act(() => {
      formProps.current?.onSelectProfile('profile-other');
    });
    expect(formProps.current?.selectedProfileId).toBe('profile-other');
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual(['other-agent']);
    expect(formProps.current?.mode).toBe('code');

    act(() => {
      formProps.current?.onModeChange('other-agent');
    });
    expect(formProps.current?.mode).toBe('other-agent');

    act(() => {
      formProps.current?.onSelectProfile(null);
    });
    expect(formProps.current?.selectedProfileId).toBeNull();
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual(['default-agent']);
    expect(formProps.current?.mode).toBe('code');
  });

  it('keeps an inherited custom slug when the override profile changes', () => {
    fixture.initialMode = 'inherited-agent';
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });
    expect(formProps.current?.mode).toBe('inherited-agent');

    act(() => {
      formProps.current?.onSelectProfile('profile-override');
    });
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual([
      'override-agent',
    ]);
    expect(formProps.current?.mode).toBe('inherited-agent');
  });

  it('shows the limited-access notice and blocks Start for a paid persisted selection', () => {
    fixture.balance = 0.25;
    fixture.models = [
      {
        id: 'default/model',
        name: 'Default',
        variants: [],
        isPreferred: false,
        isFree: false,
        hasUserByokAvailable: false,
      },
    ];
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    expect(formProps.current?.eligibilityNotice).toMatchObject({
      balance: 0.25,
      minimumBalance: 1,
    });
    expect(formProps.current?.isStartDisabled).toBe(true);
    expect(formProps.current?.startBlockedReason).toBe(
      'agentChat.newSession.limitedAccessModelBlocked'
    );

    act(() => {
      formProps.current?.eligibilityNotice?.onAddCredits();
    });
    expect(routerPush).toHaveBeenCalledWith('/(app)/credits');
  });

  it('keeps Start available when a free selection is active under limited access', () => {
    fixture.balance = 0.25;
    fixture.models = [
      {
        id: 'default/model',
        name: 'Default',
        variants: [],
        isPreferred: false,
        isFree: true,
      },
    ];
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    expect(formProps.current?.eligibilityNotice).not.toBeNull();
    expect(formProps.current?.isStartDisabled).toBe(false);
    expect(formProps.current?.startBlockedReason).toBeNull();
  });

  it('names the pinned agent when its paid model is blocked under limited access', () => {
    fixture.balance = 0.25;
    fixture.models = [
      {
        id: 'paid/model',
        name: 'Paid',
        variants: [],
        isPreferred: false,
        isFree: false,
        hasUserByokAvailable: false,
      },
    ];
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });
    act(() => {
      formProps.current?.onSelectProfile('profile-override');
      formProps.current?.onModeChange('override-agent');
    });

    expect(formProps.current?.startBlockedReason).toBe(
      'agentChat.newSession.limitedAccessPinnedModelBlocked'
    );
  });

  it('omits the notice and skips model blocking on a remote target', () => {
    fixture.balance = 0.25;
    fixture.models = [
      {
        id: 'default/model',
        name: 'Default',
        variants: [],
        isPreferred: false,
        isFree: false,
        hasUserByokAvailable: false,
      },
    ];
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });
    act(() => {
      formProps.current?.onChangeRunOnInstance({ connectionId: 'conn-1' });
    });

    expect(formProps.current?.eligibilityNotice).toBeNull();
    expect(formProps.current?.isStartDisabled).toBe(false);
    expect(formProps.current?.startBlockedReason).toBeNull();
  });

  it('follows a refreshed live row with the same connection id and settles', () => {
    const live: InstancePickerInstance = {
      connectionId: 'conn-1',
      name: 'MacBook',
      projectName: 'kilo',
      kind: 'cli',
      startedAt: null,
      gitBranch: 'main',
    };
    fixture.listInstancesData = { instances: [live] };
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });

    const staleSnapshot: InstancePickerInstance = {
      ...live,
      gitBranch: null,
      version: '0.9.0',
    };
    act(() => {
      formProps.current?.onChangeRunOnInstance(staleSnapshot);
    });

    expect(formProps.current?.runOnInstance).toBe(live);
    const settledInstance = formProps.current?.runOnInstance;
    const settledList = formProps.current?.instanceList;

    act(() => {
      renderer?.update(<NewSessionScreenBody />);
    });

    expect(formProps.current?.runOnInstance).toBe(settledInstance);
    expect(formProps.current?.instanceList).toBe(settledList);
  });

  it('does not offer the Cloud override profile agents on a computer target', () => {
    fixture.cliAgents = [{ slug: 'cli-agent', name: 'CLI Agent' }];
    act(() => {
      renderer = TestRenderer.create(<NewSessionScreenBody />);
    });
    act(() => {
      formProps.current?.onSelectProfile('profile-override');
      formProps.current?.onModeChange('override-agent');
    });
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual([
      'override-agent',
    ]);

    act(() => {
      formProps.current?.onChangeRunOnInstance({ connectionId: 'conn-1' });
    });
    expect(formProps.current?.customOptions.map(option => option.value)).toEqual([
      'default-agent',
      'cli-agent',
    ]);
    expect(formProps.current?.mode).toBe('code');
  });
});
