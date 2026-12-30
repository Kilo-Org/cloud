'use client';

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { usePathname, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { ChatWakeup } from './ChatWakeup';
import { toast } from 'sonner';
import { ArrowDown, MessageSquare, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { v4 as uuidv4 } from 'uuid';

import { Skeleton } from '@/components/ui/skeleton';
import type { SessionCommit } from '@kilocode/cloud-agent-sdk';
import { WORKSPACE_STOP_RETRY_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { useCloudAgent, useManager } from './CloudAgentProvider';
import { sidebarQueryInput } from './hooks/sidebar-query-scope';
import { useWorktreeChatCreation, useWorktreeChatTabs } from './CloudSidebarLayout';
import { MobileSidebarToggle } from './MobileSidebarToggle';
import { ChatHeader } from './ChatHeader';
import { ParentSessionLink } from './ParentSessionLink';
import { worktreeParentQueryOptions } from './worktree-parent-query';
import { sessionResumeHref } from '@/lib/cloud-agent/session-resume-target';
import { useChatStackInfo } from './useChatStackInfo';
import {
  getWorkspaceControlSession,
  getWorktreeBranch,
  resolveWorkspaceControlSession,
} from './worktree-chat-tabs';
import { isSandboxStatusEligible } from './sandbox-status';
import { resolveSessionBranch } from './session-context-display';
import { CloudComposer } from './assistant-ui/CloudComposer';
import { CloudChatRuntimeProvider } from './assistant-ui/CloudChatRuntimeProvider';
import { CloudThread } from './assistant-ui/CloudThread';
import { MessageNotSentError } from '@assistant-ui/react';
import { useSessionComposerFocus } from './useSessionComposerFocus';
import {
  dedupeCustomModeOptions,
  ensureSelectedCustomOption,
  filterSessionCustomModeOptions,
  modeControlValue,
  resolveSendSelection,
  type CustomModeOption,
} from './session-config';
import { resolvePinnedAgentModel } from '@kilocode/app-shared/agent-profile';
import { useCloudAgentEnvironment } from '@/hooks/useCloudAgentEnvironments';
import {
  formatSessionTotalCost,
  getSessionCostBreakdown,
  getSessionTotalCostUsd,
} from './session-cost-breakdown';
import { getSessionUsage } from './session-token-usage';
import {
  SessionDollarVisibilityProvider,
  sessionDollarVisibilityOrganization,
  useSessionDollarVisibility,
} from './session-dollar-visibility';
import { useSessionSwitch } from './use-session-switch';
import { useCachedTranscriptPage } from './use-cached-transcript-page';
import { LocalChatFailure } from './local-sessions/LocalChatFailure';
import { localSessionSourceId } from './local-sessions/local-session';
import { useLocalChatView } from './local-sessions/use-local-chat-view';
import { useLocalComposer } from './local-sessions/use-local-composer';
import { TranscriptStatusSlot } from './TranscriptStatusSlot';
import { ComposerContextLine } from './ComposerContextLine';
import { CurrentTaskList } from './CurrentTaskList';
import { SessionBackgroundActivityStrip } from './BackgroundActivityStrip';
import { SessionAgentBoard } from './AgentBoardDrawer';
import { getCurrentTodos, invalidateCurrentTodosCache } from './current-todos';
import { useCloudThreadScroll } from './assistant-ui/use-cloud-thread-scroll';
import { ChildSessionDrawer } from './ChildSessionDrawer';
import type { ChildSessionDrawerEntry } from './ChildSessionSection';
import { SessionErrorNotice } from './SessionErrorNotice';
import { readableSessionError } from './session-error-copy';
import { useStreamTicketAuthRequired } from './chat-stream-ticket';
import { isNoOpCompletedPreparationAttempt } from './preparation-summary';
import { PreparationDrawer } from './PreparationDrawer';
import { WorkspaceSnapshotRecovery } from './WorkspaceSnapshotRecovery';
import { EnvironmentBuildRecovery } from './EnvironmentBuildRecovery';
import { environmentBuildRecoveryOffered } from './environment-build-recovery';
import {
  workspaceSnapshotRecoveryHint,
  workspaceSnapshotRecoveryOffered,
} from '@kilocode/app-shared/cloud-agent';
import { failedMessageRetryTarget, type FailedMessageRetryTarget } from './failed-message-retry';
import { QuestionToolCard } from './QuestionToolCard';
import { QuestionContextProvider } from './QuestionContext';
import { PermissionCard, PermissionContextProvider } from './PermissionCard';
import { useEnvironmentSetupRunBySession } from '@/hooks/useEnvironmentSetupRuns';
import { deriveSetupRunLiveState } from '@/lib/cloud-agent/environment-setup/live-state';
import { EnvironmentSetupRequestNotice } from './EnvironmentSetupRequestNotice';
import { EnvironmentSetupRunCard } from './EnvironmentSetupRunCard';
import { PermissionUnreadableNotice } from './PermissionUnreadableNotice';
import { QuestionUnreadableNotice } from './QuestionUnreadableNotice';
import { SuggestionContextProvider } from './SuggestionCard';
import { SessionContinuationPanel } from './SessionContinuationPanel';
import { getReadOnlyForkSettings } from './cloud-session-fork';
import { CloudAgentBillingError } from './CloudAgentBillingError';
import { OlderMessagesHeader } from './OlderMessagesHeader';
import { resolveTranscriptPhase, transcriptReadyForEffects } from './transcript-switch';

import { billingPayerPresentation } from './billing-payer-presentation';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { CloudAgentWorkspaceTabs } from './CloudAgentWorkspaceTabs';
import { WorktreeChangesView } from './WorktreeChanges';
import { WorkspaceArtifactsView } from './WorkspaceArtifacts';
import { commitsByMessageAnchor, isCommitSummaryRepresented } from './message-presentation';
import { WorktreeReviewDialog } from './WorktreeReviewDialog';
import { useWorktreeReview } from './useWorktreeReview';
import { selectTerminalOwner } from './terminal-owner';
import type { WorktreeReviewComment } from './worktree-review';
import {
  worktreeFileIdentity,
  type WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { canOpenWorktreeChanges } from './worktree-changes';
import {
  CHAT_TAB_ID,
  addTerminalTab,
  closeFileTab,
  closeTerminalTab,
  fileTabId,
  getWorkspaceTabScope,
  openFileTab,
  selectWorkspaceTab,
  setFileTabMode,
  setTerminalTabPty,
  terminalIdFromTabId,
  terminalTabId,
} from './workspace-tabs';
import { getWorkspaceTabsStorageKey } from './workspace-tabs-storage';
import { usePersistedWorkspaceTabs } from './hooks/usePersistedWorkspaceTabs';
import { useLiveSessionPush } from './hooks/useLiveSessionPush';
import { PreviewLinksContext } from './use-preview';
import { ToolDetailScopeProvider } from './ToolPartDetail';
import { usePreviewController } from './use-preview-controller';
import { createRemoteModelOverride, validateRemoteModelOverride } from '@kilocode/cloud-agent-sdk';
import { useSessionModels } from './hooks/useSessionModels';
import { resolveContextWindow } from '@kilocode/cloud-agent-sdk/model-context-lengths';
import type { KnownModel } from './known-models';
import { useSlashCommandSets } from '@/hooks/useSlashCommandSets';
import { useCelebrationSound } from '@/hooks/useCelebrationSound';
import { useCliSessionPresence } from '@/hooks/useCliSessionPresence';
import { useCollapseToolsPreference } from './collapse-tools-preference';
import type { CloudAgentAttachments } from '@/lib/cloud-agent/constants';

import { cn } from '@/lib/utils';
import { getChatDisplayTitle } from './utils/session-title';
import { SetPageTitle } from '@/components/SetPageTitle';
import { formatShortModelDisplayName } from '@/lib/format-model-name';
import type { AgentMode, StoredMessage } from './types';
import type { PreparationAttempt } from '@kilocode/cloud-agent-sdk';
import type { WorkspaceTabId } from './workspace-tabs';
import type { TerminalStatus } from './useCloudAgentTerminal';

const CloudAgentTerminalPane = dynamic(
  () => import('./CloudAgentTerminalDock').then(module => module.CloudAgentTerminalPane),
  {
    loading: () => (
      <div role="status" className="text-muted-foreground p-4 text-sm">
        Loading terminal…
      </div>
    ),
  }
);
const WorktreeFilePane = dynamic(
  () => import('./WorktreeFilePane').then(module => module.WorktreeFilePane),
  {
    loading: () => (
      <div role="status" className="text-muted-foreground p-4 text-sm">
        Loading file…
      </div>
    ),
  }
);

const emptyQuestionRequestIds = new Map<string, string>();

/** Older pages the resume fetches while looking for a not-yet-loaded anchor. */
type CloudChatPageProps = {
  /** The signed-in user: caches are partitioned by user, never shared. */
  currentUserId: string;
  organizationId?: string;
  organizationName?: string;
  organizationRole?: OrganizationRole;
  knownModels?: readonly KnownModel[];
};

type TerminalStatusSummary = { status: TerminalStatus; statusText: string };

function TerminalPaneSlot({
  terminalId,
  active,
  sessionId,
  ptyId,
  organizationId,
  sandboxScopeId,
  onStatusChange,
  onPtyIdChange,
}: {
  terminalId: string;
  active: boolean;
  sessionId: string | null | undefined;
  ptyId: string | undefined;
  organizationId?: string;
  sandboxScopeId?: string | null;
  onStatusChange: (terminalId: string, status: TerminalStatusSummary) => void;
  onPtyIdChange: (terminalId: string, ptyId: string | null) => void;
}) {
  const handleStatusChange = useCallback(
    (status: TerminalStatusSummary) => onStatusChange(terminalId, status),
    [onStatusChange, terminalId]
  );
  const handlePtyIdChange = useCallback(
    (nextPtyId: string | null) => onPtyIdChange(terminalId, nextPtyId),
    [onPtyIdChange, terminalId]
  );

  return (
    <div className={active ? 'h-full min-h-0' : 'hidden'}>
      {sessionId && (
        <CloudAgentTerminalPane
          cloudAgentSessionId={sessionId}
          sandboxScopeId={sandboxScopeId}
          organizationId={organizationId}
          active={active}
          restoredPtyId={ptyId}
          onStatusChange={handleStatusChange}
          onPtyIdChange={handlePtyIdChange}
        />
      )}
    </div>
  );
}

const NO_KNOWN_MODELS: readonly KnownModel[] = [];

export default function CloudChatPage({
  currentUserId,
  organizationId,
  organizationName,
  organizationRole,
  knownModels = NO_KNOWN_MODELS,
}: CloudChatPageProps) {
  const manager = useManager();
  const reviewApi = useCloudAgent();
  const { createWorktreeChat } = useWorktreeChatCreation();
  const {
    selectedWorktreeId,
    worktreeChats,
    workspaceControlChats,
    openWorktreeChats,
    closedWorktreeChats,
    openChatPages,
    closedChatPages,
    requestClosedHistory,
    openSession,
    reopenSession,
    composerFocusRequest,
    closeSession,
    renameSession,
    deletingSessionIds,
    retryLocalChat,
    discardLocalChat,
  } = useWorktreeChatTabs();
  const searchParams = useSearchParams();
  const pathname = usePathname();
  // A re-authentication returns to the same chat, including its workspace query.
  const search = searchParams?.toString() ?? '';
  const signInCallbackPath = search ? `${pathname}?${search}` : pathname;
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const { data: parentSession } = useQuery(
    worktreeParentQueryOptions({
      trpc,
      client: trpcClient,
      userId: currentUserId,
      worktreeId: selectedWorktreeId,
      organizationId: organizationId ?? null,
    })
  );
  const parentSessionHref = parentSession ? sessionResumeHref(parentSession, null) : undefined;
  const { mutateAsync: personalUploadUrl } = useMutation(
    trpc.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );
  const { mutateAsync: orgUploadUrl } = useMutation(
    trpc.organizations.cloudAgentNext.getAttachmentUploadUrl.mutationOptions()
  );
  const [sessionInfoOpen, setSessionInfoOpen] = useState(false);
  const sessionInfoTriggerRef = useRef<HTMLElement | null>(null);
  const [childSessionStack, setChildSessionStack] = useState<ChildSessionDrawerEntry[]>([]);
  const [childSessionDrawerContainer, setChildSessionDrawerContainer] =
    useState<HTMLDivElement | null>(null);
  const childSessionDrawerFocusTargetRef = useRef<HTMLElement | null>(null);
  const [preparationDrawerAttemptId, setPreparationDrawerAttemptId] = useState<string | null>(null);
  const preparationDrawerFocusTargetRef = useRef<HTMLElement | null>(null);
  const [changesViewScope, setChangesViewScope] = useState<string | null>(null);
  const changesViewFocusTargetRef = useRef<HTMLElement | null>(null);
  const changesViewOpenedTabRef = useRef<WorkspaceTabId | null>(null);
  const [artifactsViewScope, setArtifactsViewScope] = useState<string | null>(null);
  const artifactsViewFocusTargetRef = useRef<HTMLElement | null>(null);
  const artifactsViewOpenedTabRef = useRef<WorkspaceTabId | null>(null);
  const activeWorkspaceTabRef = useRef<HTMLButtonElement | null>(null);
  const closeChangesView = useCallback(() => {
    changesViewOpenedTabRef.current = null;
    changesViewFocusTargetRef.current = null;
    setChangesViewScope(null);
  }, []);
  const closeArtifactsView = useCallback(() => {
    artifactsViewOpenedTabRef.current = null;
    artifactsViewFocusTargetRef.current = null;
    setArtifactsViewScope(null);
  }, []);

  const sessionIdFromParams = searchParams?.get('sessionId') ?? null;
  const anchorMessageIdFromParams = searchParams?.get('at') ?? null;
  const { localSession, lastStartedSessionId } = useSessionSwitch(manager, sessionIdFromParams);
  // A known Cloud Agent chat (seeded by the server, or seen recently) skips the loading state.
  const cachedPage = useCachedTranscriptPage(
    currentUserId,
    organizationId ?? null,
    sessionIdFromParams
  );
  useEffect(() => {
    childSessionDrawerFocusTargetRef.current = null;
    setChildSessionStack([]);
    preparationDrawerFocusTargetRef.current = null;
    setPreparationDrawerAttemptId(null);
    closeChangesView();
    closeArtifactsView();
  }, [sessionIdFromParams, closeChangesView, closeArtifactsView]);

  const isStreaming = useAtomValue(manager.atoms.isStreaming);
  const isLoading = useAtomValue(manager.atoms.isLoading);
  const isRefreshingCachedTranscript = useAtomValue(manager.atoms.isRefreshingCachedTranscript);
  const cachedTranscriptSessionId = useAtomValue(manager.atoms.cachedTranscriptSessionId);
  const isReplayingLiveHistory = useAtomValue(manager.atoms.isReplayingLiveHistory);
  const isReadOnly = useAtomValue(manager.atoms.isReadOnly);
  const supportsAttachments = useAtomValue(manager.atoms.supportsAttachments);
  const canSend = useAtomValue(manager.atoms.canSend);
  const canInterrupt = useAtomValue(manager.atoms.canInterrupt);
  const statusIndicator = useAtomValue(manager.atoms.statusIndicator);
  const billingFailure = useAtomValue(manager.atoms.billingFailure);
  const sessionConfig = useAtomValue(manager.atoms.sessionConfig);
  const sessionId = useAtomValue(manager.atoms.sessionId);
  // The notice is this chat's own ticket refusal, never another chat's.
  const streamTicketAuthRequired = useStreamTicketAuthRequired(sessionId);
  const activity = useAtomValue(manager.atoms.activity);
  const cloudStatus = useAtomValue(manager.atoms.cloudStatus);
  const preparationAttempts = useAtomValue(manager.atoms.preparationAttempts);
  const agentStatus = useAtomValue(manager.atoms.agentStatus);
  const activeSessionType = useAtomValue(manager.atoms.activeSessionType);
  const setupRunLiveState = useMemo(
    () =>
      deriveSetupRunLiveState({
        activeSessionType,
        isReplayingLiveHistory,
        activity,
        agentStatus,
        cloudStatus,
        preparationAttempts,
      }),
    [
      activeSessionType,
      isReplayingLiveHistory,
      activity,
      agentStatus,
      cloudStatus,
      preparationAttempts,
    ]
  );
  const setupRunQuery = useEnvironmentSetupRunBySession(sessionId, {
    organizationId,
    liveState: setupRunLiveState,
  });
  const startFailed = cloudStatus?.type === 'error';
  const commits = useAtomValue(manager.atoms.commits);
  const activeQuestion = useAtomValue(manager.atoms.activeQuestion);
  const activePermission = useAtomValue(manager.atoms.activePermission);
  const unreadableQuestions = useAtomValue(manager.atoms.unreadableQuestions);
  const unreadablePermissions = useAtomValue(manager.atoms.unreadablePermissions);
  const activeSuggestion = useAtomValue(manager.atoms.activeSuggestion);
  const failedPrompt = useAtomValue(manager.atoms.failedPrompt);
  const deliveredFailedPrompt = useAtomValue(manager.atoms.deliveredFailedPrompt);
  const staticMessages = useAtomValue(manager.atoms.staticMessages);
  const dynamicMessages = useAtomValue(manager.atoms.dynamicMessages);
  const pendingMessages = useAtomValue(manager.atoms.pendingMessages);
  const sendingMessageIds = useAtomValue(manager.atoms.sendingMessageIds);
  const liveTotalCostUsd = useAtomValue(manager.atoms.totalCost);
  const contextUsage = useAtomValue(manager.atoms.contextUsage);
  const getChildMessages = useAtomValue(manager.atoms.childMessages);
  const fetchedSessionData = useAtomValue(manager.atoms.fetchedSessionData);
  const remoteModelState = useAtomValue(manager.atoms.remoteModelState);
  const observedModel = useAtomValue(manager.atoms.observedModel);
  const remoteModelOverride = useAtomValue(manager.atoms.remoteModelOverride);
  const cloudAgentModelOverride = useAtomValue(manager.atoms.cloudAgentModelOverride);
  const hasOlderMessages = useAtomValue(manager.atoms.hasOlderMessages);
  const isLoadingOlderMessages = useAtomValue(manager.atoms.isLoadingOlderMessages);
  const olderMessagesError = useAtomValue(manager.atoms.olderMessagesError);
  const olderMessagesOmittedItemCount = useAtomValue(manager.atoms.olderMessagesOmittedItemCount);
  const isCurrentSession =
    sessionIdFromParams === null || fetchedSessionData?.kiloSessionId === sessionIdFromParams;
  // Sidebar data can name a chat before its session loads; an unknown title
  // stays empty rather than flashing a placeholder name.
  const storedChat = worktreeChats.find(chat => chat.sessionId === sessionIdFromParams);
  const displayedChatTitle =
    isCurrentSession && fetchedSessionData
      ? getChatDisplayTitle(fetchedSessionData.title)
      : storedChat?.prompt;
  const totalCostUsd = isCurrentSession
    ? getSessionTotalCostUsd(fetchedSessionData?.totalCostMicrodollars, liveTotalCostUsd)
    : 0;
  const hideSessionDollarValues = useSessionDollarVisibility(
    sessionDollarVisibilityOrganization({
      sessionIdFromParams,
      fetchedSessionData,
      selectedOrganizationId: organizationId,
    })
  );
  const transcriptMessageCount = staticMessages.length + dynamicMessages.length;
  const terminalOpenFailure = statusIndicator?.type === 'error';
  const transcriptPhase = resolveTranscriptPhase({
    requestedSessionId: sessionIdFromParams,
    lastStartedSessionId,
    ownerSessionId: fetchedSessionData?.kiloSessionId ?? null,
    cachedSessionId: cachedTranscriptSessionId,
    isLoading,
    hasMessages: transcriptMessageCount > 0,
    terminalOpenFailure,
    localMessageCount: localSession ? (localSession.firstMessage ? 1 : 0) : null,
    isReplayingLiveHistory,
    hasKnownSettings: Boolean(cachedPage?.sessionConfig),
  });
  const transcriptVisible = transcriptReadyForEffects(transcriptPhase);
  const transcriptReady = transcriptVisible && !isRefreshingCachedTranscript;

  const getCurrentSessionCostBreakdown = useCallback(
    () =>
      getSessionCostBreakdown(
        isCurrentSession ? [...staticMessages, ...dynamicMessages] : [],
        isCurrentSession ? fetchedSessionData?.totalCostMicrodollars : null,
        isCurrentSession ? liveTotalCostUsd : 0
      ),
    [
      dynamicMessages,
      fetchedSessionData?.totalCostMicrodollars,
      isCurrentSession,
      liveTotalCostUsd,
      staticMessages,
    ]
  );

  const getCurrentSessionUsage = useCallback(
    () => getSessionUsage(isCurrentSession ? [...staticMessages, ...dynamicMessages] : []),
    [isCurrentSession, staticMessages, dynamicMessages]
  );

  useCliSessionPresence(fetchedSessionData?.kiloSessionId ?? null);

  const sessionBranch = resolveSessionBranch({
    scope: {
      displayedKiloSessionId: sessionIdFromParams,
      displayedWorktreeId: selectedWorktreeId,
    },
    metadata: fetchedSessionData
      ? {
          kiloSessionId: fetchedSessionData.kiloSessionId,
          worktreeId: fetchedSessionData.worktreeId ?? null,
          branch: fetchedSessionData.gitBranch,
        }
      : null,
  });

  // The composer's repository line reserves its row and shows the sidebar's copy
  // until the session loads, so the composer does not move when it resolves.
  const composerRepository = sessionConfig?.repository || storedChat?.repository;
  const composerBranch =
    sessionBranch ??
    storedChat?.branch ??
    getWorktreeBranch(selectedWorktreeId, workspaceControlChats) ??
    undefined;
  const { data: environment } = useCloudAgentEnvironment(
    isCurrentSession ? (fetchedSessionData?.environmentId ?? null) : null,
    { organizationId }
  );

  const setSessionConfig = useSetAtom(manager.atoms.sessionConfig);
  const { composer: localComposer, updateComposer: updateLocalComposer } = useLocalComposer(
    manager,
    localSession
  );
  const composerSettings =
    localComposer ?? sessionConfig ?? localSession?.composer ?? cachedPage?.sessionConfig ?? null;

  const [attachmentMessageUuid] = useState(() => uuidv4());
  const [terminalStatuses, setTerminalStatuses] = useState<
    Record<string, TerminalStatusSummary | undefined>
  >({});
  const preserveTerminalSelectionRef = useRef(false);
  const previousSessionIdRef = useRef<string | null>(sessionIdFromParams);
  const workspaceTabScope = getWorkspaceTabScope(selectedWorktreeId, sessionIdFromParams);
  const workspaceIdentityResolved =
    !sessionIdFromParams ||
    selectedWorktreeId !== null ||
    (fetchedSessionData?.kiloSessionId === sessionIdFromParams &&
      fetchedSessionData.organizationId === (organizationId ?? null));
  const [resolvedWorkspaceScope, setResolvedWorkspaceScope] = useState({
    currentUserId,
    organizationId,
    scope: workspaceTabScope,
  });
  const [workspaceTabs, setWorkspaceTabs] = usePersistedWorkspaceTabs(
    getWorkspaceTabsStorageKey(
      resolvedWorkspaceScope.currentUserId,
      resolvedWorkspaceScope.organizationId
    ),
    resolvedWorkspaceScope.scope
  );
  const workspaceControlSession = resolveWorkspaceControlSession({
    requestedSessionId: sessionIdFromParams,
    requestedSessionLoaded: isCurrentSession,
    local: localSession ? { sourceSessionId: localSessionSourceId(localSession) } : null,
    worktreeId: selectedWorktreeId,
    chats: workspaceControlChats,
    deletingSessionIds,
  });
  const workspaceCloudSessionId = workspaceControlSession?.cloudAgentSessionId ?? sessionId;
  // Chats of one worktree share its sandbox; the page scope is the worktree when
  // known (the URL's, the tab's, or the loaded session's), else the workspace
  // control session, else the open chat.
  const sandboxScopeId =
    selectedWorktreeId ?? fetchedSessionData?.worktreeId ?? workspaceCloudSessionId ?? null;
  useLiveSessionPush({
    cloudAgentSessionId: sessionId,
    sandboxSessionId: workspaceCloudSessionId ?? null,
    sandboxScopeId,
    organizationId,
  });
  const workspaceSnapshotRecovery = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.getWorkspaceSnapshotRecovery.queryOptions({
          sessionId: workspaceCloudSessionId ?? '',
          organizationId,
        })
      : trpc.cloudAgentNext.getWorkspaceSnapshotRecovery.queryOptions({
          sessionId: workspaceCloudSessionId ?? '',
        })),
    enabled: Boolean(workspaceCloudSessionId) && startFailed,
    staleTime: 0,
    retry: false,
  });
  const removeWorkspaceSnapshot = useMutation({
    mutationFn: async () => {
      if (!workspaceCloudSessionId) throw new Error('Session is not ready');
      if (organizationId) {
        return await trpcClient.organizations.cloudAgentNext.removeWorkspaceSnapshot.mutate({
          sessionId: workspaceCloudSessionId,
          organizationId,
        });
      }
      return await trpcClient.cloudAgentNext.removeWorkspaceSnapshot.mutate({
        sessionId: workspaceCloudSessionId,
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries(
        organizationId
          ? trpc.organizations.cloudAgentNext.getWorkspaceSnapshotRecovery.pathFilter()
          : trpc.cloudAgentNext.getWorkspaceSnapshotRecovery.pathFilter()
      );
    },
  });
  const workspaceSnapshotRecoveryState = workspaceSnapshotRecoveryOffered({
    startFailed,
    recovery: workspaceSnapshotRecovery.data,
    recoveryIsFresh: workspaceSnapshotRecovery.isSuccess && !workspaceSnapshotRecovery.isFetching,
    isReadOnly,
  });
  const environmentBuildRecoveryId = environmentBuildRecoveryOffered({
    cloudStatus,
    attempts: preparationAttempts,
    environmentId: isCurrentSession ? fetchedSessionData?.environmentId : null,
  });
  const currentSessionCanOpenChanges =
    sessionIdFromParams !== null &&
    isCurrentSession &&
    canOpenWorktreeChanges(sessionId, isReadOnly) &&
    fetchedSessionData?.organizationId === (organizationId ?? null);
  const changesControlSession = getWorkspaceControlSession(
    selectedWorktreeId,
    workspaceControlChats,
    deletingSessionIds
  );
  const changesCloudSessionId = currentSessionCanOpenChanges
    ? sessionId
    : changesControlSession?.cloudAgentSessionId;
  const canOpenChanges =
    Boolean(currentUserId) && canOpenWorktreeChanges(changesCloudSessionId, isReadOnly);
  const fileScope = JSON.stringify([currentUserId, organizationId, workspaceTabScope]);
  const changesViewOpen = canOpenChanges && changesViewScope === fileScope;
  const canOpenArtifacts = canOpenChanges;
  const artifactsViewOpen = canOpenArtifacts && artifactsViewScope === fileScope;
  const [resolvedFileScope, setResolvedFileScope] = useState(fileScope);
  const filesVisible = canOpenChanges && resolvedFileScope === fileScope;
  // Commits come from the loaded chat, so they follow its own access, not the workspace's.
  const commitsVisible = filesVisible && currentSessionCanOpenChanges;
  const [commitsCache, setCommitsCache] = useState<{
    infos: StoredMessage['info'][];
    commits: readonly SessionCommit[];
    commitsVisible: boolean;
    value: ReadonlyMap<string, readonly SessionCommit[]>;
  } | null>(null);
  const messageInfosForCommits = [...staticMessages, ...dynamicMessages].map(
    message => message.info
  );
  const readOnlyCloudSettings =
    activeSessionType === 'read-only' &&
    isCurrentSession &&
    fetchedSessionData?.organizationId === (organizationId ?? null)
      ? getReadOnlyForkSettings(composerSettings, observedModel, messageInfosForCommits)
      : undefined;
  let commitsAfterMessage: ReadonlyMap<string, readonly SessionCommit[]>;
  if (
    commitsCache !== null &&
    commitsCache.commitsVisible === commitsVisible &&
    commitsCache.commits === commits &&
    commitsCache.infos.length === messageInfosForCommits.length &&
    commitsCache.infos.every((info, index) => info === messageInfosForCommits[index])
  ) {
    commitsAfterMessage = commitsCache.value;
  } else {
    commitsAfterMessage = commitsByMessageAnchor(
      [...staticMessages, ...dynamicMessages],
      commitsVisible ? commits : []
    );
    setCommitsCache({
      infos: messageInfosForCommits,
      commits,
      commitsVisible,
      value: commitsAfterMessage,
    });
  }
  const staticTodos = useMemo(
    () => (isCurrentSession ? getCurrentTodos(staticMessages) : null),
    [isCurrentSession, staticMessages]
  );
  const currentTodos = useMemo(
    () => (isCurrentSession ? (getCurrentTodos(dynamicMessages) ?? staticTodos) : null),
    [dynamicMessages, isCurrentSession, staticTodos]
  );
  const activeWorkspaceTabId =
    !filesVisible && workspaceTabs.activeTabId.startsWith('file:')
      ? CHAT_TAB_ID
      : workspaceTabs.activeTabId;
  const chatTabValue =
    selectedWorktreeId && sessionIdFromParams ? `chat:${sessionIdFromParams}` : CHAT_TAB_ID;
  const chatTabActive =
    activeWorkspaceTabId === CHAT_TAB_ID &&
    (sessionIdFromParams !== null || selectedWorktreeId === null);
  const terminalTabActive = terminalIdFromTabId(activeWorkspaceTabId) !== null;

  if (resolvedFileScope !== fileScope) {
    setResolvedFileScope(fileScope);
  }

  if (
    resolvedWorkspaceScope.currentUserId !== currentUserId ||
    resolvedWorkspaceScope.organizationId !== organizationId ||
    (workspaceIdentityResolved && resolvedWorkspaceScope.scope !== workspaceTabScope)
  ) {
    setResolvedWorkspaceScope({
      currentUserId,
      organizationId,
      scope: workspaceIdentityResolved ? workspaceTabScope : null,
    });
    setTerminalStatuses({});
  }

  useEffect(() => {
    return () => invalidateCurrentTodosCache();
  }, [sessionIdFromParams]);

  useEffect(() => {
    const previousSessionId = previousSessionIdRef.current;
    previousSessionIdRef.current = sessionIdFromParams;
    if (previousSessionId === sessionIdFromParams) return;
    if (preserveTerminalSelectionRef.current) {
      preserveTerminalSelectionRef.current = false;
      return;
    }
    if (sessionIdFromParams) {
      setWorkspaceTabs(state => selectWorkspaceTab(state, CHAT_TAB_ID));
    }
  }, [sessionIdFromParams, setWorkspaceTabs]);

  useEffect(() => {
    closeChangesView();
    closeArtifactsView();
  }, [fileScope, canOpenChanges, closeChangesView, closeArtifactsView]);

  useEffect(() => {
    const openedTab = changesViewOpenedTabRef.current;
    if (!changesViewOpen || openedTab === null || activeWorkspaceTabId === openedTab) return;
    closeChangesView();
  }, [activeWorkspaceTabId, changesViewOpen, closeChangesView]);

  useEffect(() => {
    const openedTab = artifactsViewOpenedTabRef.current;
    if (!artifactsViewOpen || openedTab === null || activeWorkspaceTabId === openedTab) return;
    closeArtifactsView();
  }, [activeWorkspaceTabId, artifactsViewOpen, closeArtifactsView]);

  const previousChangesViewOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = previousChangesViewOpenRef.current;
    previousChangesViewOpenRef.current = changesViewOpen;
    if (!wasOpen || changesViewOpen) return;
    const target = changesViewFocusTargetRef.current;
    changesViewFocusTargetRef.current = null;
    if (target?.isConnected) target.focus({ preventScroll: true });
  }, [changesViewOpen]);

  const selectedMode = modeControlValue(composerSettings?.mode);
  const pinnedAgent = resolvePinnedAgentModel({
    slug: selectedMode ?? 'code',
    runtimeAgents: composerSettings?.runtimeAgents,
  });
  const agentModelOverride = pinnedAgent.model;
  const agentVariantOverride = pinnedAgent.variant;
  const modelPickerLocked =
    (activeSessionType === 'cloud-agent' || localComposer !== null) && !!agentModelOverride;

  const sessionModels = useSessionModels({
    activeSessionType,
    remoteModelState,
    observedModel,
    remoteModelOverride,
    cloudAgentModelOverride,
    gatewayModelId: composerSettings?.model,
    gatewayVariant: composerSettings?.variant,
    // A chat listed under this route belongs to its organization, so its models load at once.
    fetchedSessionData:
      fetchedSessionData ??
      localSession ??
      (storedChat ? { organizationId: organizationId ?? null } : null),
    routeOrganizationId: organizationId,
    sessionIdFromParams,
    knownModels,
    currentUserId,
    pinnedGatewayModel: modelPickerLocked ? agentModelOverride : undefined,
  });
  const {
    modelOptions,
    isLoadingModels,
    gatewaySelectionAvailability,
    refreshGatewayCatalog,
    invalidateGatewayCatalog,
  } = sessionModels;
  const modelCheck = activeSessionType === 'cloud-agent' ? gatewaySelectionAvailability : undefined;
  const modelBlocksSend = modelCheck !== undefined && modelCheck !== 'available';
  const modelError =
    modelCheck === 'unavailable'
      ? modelPickerLocked
        ? 'This agent’s model is no longer available. Select a different agent.'
        : 'This model is no longer available. Select a different model.'
      : modelCheck === 'catalog-error'
        ? 'The model list did not load. Retry to check the selected model.'
        : null;

  useEffect(() => {
    if (sessionModels.source !== 'remote-legacy-gateway' || isLoadingModels) return;

    const validatedOverride = validateRemoteModelOverride(
      remoteModelOverride,
      modelOptions,
      'legacy-gateway'
    );
    if (validatedOverride !== remoteModelOverride) {
      manager.setRemoteModelOverride(validatedOverride);
    }
  }, [isLoadingModels, manager, modelOptions, remoteModelOverride, sessionModels.source]);

  const contextWindow = resolveContextWindow(
    contextUsage,
    sessionModels.gatewayContextLengthByModelId,
    sessionModels.remoteContextLengthByProviderAndModel
  );
  const { availableCommands } = useSlashCommandSets();

  const { play: playCelebrationSound } = useCelebrationSound();
  const { collapseTools } = useCollapseToolsPreference();

  const prevActivityRef = useRef<string | null>(null);
  useEffect(() => {
    if (prevActivityRef.current === 'busy' && activity.type === 'idle') {
      playCelebrationSound();
      void queryClient.invalidateQueries({
        ...trpc.cliSessionsV2.list.pathFilter(),
        predicate: query => {
          const input = sidebarQueryInput(query.queryKey);
          return (
            !!input &&
            input.organizationId === (organizationId ?? null) &&
            input.userId === currentUserId
          );
        },
      });
    }
    prevActivityRef.current = activity.type;
  }, [activity.type, currentUserId, organizationId, playCelebrationSound, queryClient, trpc]);

  const preparationByMessageId = useMemo(() => {
    const byMessageId = new Map<string, readonly PreparationAttempt[]>();
    for (const attempt of preparationAttempts) {
      if (isNoOpCompletedPreparationAttempt(attempt)) continue;
      const attempts = byMessageId.get(attempt.triggerMessageId) ?? [];
      byMessageId.set(attempt.triggerMessageId, [...attempts, attempt]);
    }
    return byMessageId;
  }, [preparationAttempts]);

  const {
    scrollContainerRef,
    messagesContentRef,
    messagesEndRef,
    showScrollButton,
    olderArrivalAnnouncement,
    requestOlderMessages,
    handleScroll,
    scrollToBottom,
    scheduleScrollToBottom,
    captureSendPosition,
    followAcceptedSend,
  } = useCloudThreadScroll({
    manager,
    sessionIdFromParams,
    anchorMessageIdFromParams,
    chatTabActive,
    transcriptVisible,
    transcriptReady,
    staticMessages,
    dynamicMessages,
    hasOlderMessages,
    isLoadingOlderMessages,
    olderMessagesError,
    isLoading,
    preparationByMessageId,
    commitsAfterMessage,
  });

  const worktreeChatSourceSessionId =
    sessionIdFromParams && !localSession
      ? activeSessionType === 'cloud-agent' &&
        fetchedSessionData?.worktreeId &&
        fetchedSessionData.kiloSessionId === sessionIdFromParams
        ? sessionIdFromParams
        : null
      : (workspaceControlChats.find(
          chat => !chat.localSync && !deletingSessionIds.includes(chat.sessionId)
        )?.sessionId ?? null);
  const canCreateWorktreeChat = worktreeChatSourceSessionId !== null;
  const newChatComposer = composerSettings
    ? {
        mode: composerSettings.mode,
        model: sessionModels.selectedValue ?? composerSettings.model,
        variant: sessionModels.selectedVariant ?? null,
        runtimeAgents: composerSettings.runtimeAgents,
      }
    : null;
  const handleCreateWorktreeChat = useCallback(() => {
    if (!worktreeChatSourceSessionId) return;
    setWorkspaceTabs(state => selectWorkspaceTab(state, CHAT_TAB_ID));
    createWorktreeChat(worktreeChatSourceSessionId, { composer: newChatComposer });
  }, [createWorktreeChat, newChatComposer, worktreeChatSourceSessionId]);
  const handleReplaceWorktreeChat = useCallback(() => {
    if (!canCreateWorktreeChat || !sessionIdFromParams) return false;
    return createWorktreeChat(sessionIdFromParams, {
      placement: 'replace',
      composer: newChatComposer,
    });
  }, [canCreateWorktreeChat, createWorktreeChat, newChatComposer, sessionIdFromParams]);

  const handleSendMessage = useCallback(
    async (prompt: string, attachments?: CloudAgentAttachments, onOptimisticSend?: () => void) => {
      if (modelBlocksSend) return false;
      // Sending takes the position over only once the send is accepted: end a
      // resume that is still looking for its anchor, or its effect re-pauses
      // follow and cancels this scroll when the message lands. A rejected send
      // produces no output, so the resume keeps the position instead of being
      // abandoned at the bottom.
      const resumeStateAtSend = captureSendPosition();
      const selection = resolveSendSelection(sessionConfig, {
        model: sessionModels.selectedValue,
        variant: sessionModels.selectedVariant,
      });
      const acceptedPromise = manager.send({
        payload: {
          type: 'prompt',
          prompt,
          mode: selection.mode,
          model: selection.model,
          variant: selection.variant,
        },
        attachments: supportsAttachments ? attachments : undefined,
        onOptimisticSend,
        onModelUnavailable: invalidateGatewayCatalog,
      });
      // Pins the tail when the list already follows. While a resume has the
      // follow off this is a no-op, so a refused send never moves the reader
      // off the anchor.
      scheduleScrollToBottom();

      const accepted = await acceptedPromise;
      if (!accepted) {
        return false;
      }
      // Take the position over for the output this send produces — but only
      // from the attempt that was live at send time. A `?at=` link that arrived
      // while the send was in flight owns the position now: its layout effect
      // already landed its anchor and marked that attempt done, so re-arming
      // follow here would move the viewport to the bottom and abandon it.
      followAcceptedSend(resumeStateAtSend);
      return true;
    },
    [
      manager,
      invalidateGatewayCatalog,
      modelBlocksSend,
      scheduleScrollToBottom,
      sessionConfig,
      sessionModels.selectedValue,
      sessionModels.selectedVariant,
      supportsAttachments,
      captureSendPosition,
      followAcceptedSend,
    ]
  );

  const handleRetryFailedMessage = useCallback(
    async (target: FailedMessageRetryTarget) => {
      // Captured before the await: the user can switch chats while the re-send
      // is in flight, and the resolution belongs to the chat that owns the row.
      const ownerSessionId = fetchedSessionData?.kiloSessionId;
      if (!ownerSessionId) return;
      let accepted = false;
      try {
        // The re-send is a new user turn with its own optimistic row. Hide the
        // failed row in the same tap, or the prompt shows twice for the whole
        // round-trip. Once accepted, the failed row and its error are resolved.
        accepted = await handleSendMessage(target.prompt, undefined, () =>
          manager.markMessageSuperseded(target.messageId, ownerSessionId)
        );
        if (accepted) manager.clearFailedMessage(target.messageId, ownerSessionId);
      } finally {
        // A rejected re-send delivered nothing: show the failed row and its Retry again.
        if (!accepted) manager.unmarkMessageSuperseded(target.messageId, ownerSessionId);
      }
    },
    [fetchedSessionData?.kiloSessionId, handleSendMessage, manager]
  );

  const handleSendSlashCommand = useCallback(
    async (command: string, args: string, attachments?: CloudAgentAttachments) => {
      if (modelBlocksSend) return false;
      // A command send takes the position over exactly as a message send does,
      // and only once it is accepted: end a resume still looking for its anchor,
      // or the effect re-pauses follow and cancels the scroll for this
      // command's output. A refused command leaves the resume in place.
      const resumeStateAtSend = captureSendPosition();
      const selection = resolveSendSelection(sessionConfig, {
        model: sessionModels.selectedValue,
        variant: sessionModels.selectedVariant,
      });
      const acceptedPromise = manager.send({
        payload: {
          type: 'command',
          command,
          arguments: args,
          mode: selection.mode,
          ...(selection.model ? { model: selection.model } : {}),
          ...(selection.variant ? { variant: selection.variant } : {}),
        },
        attachments: supportsAttachments ? attachments : undefined,
        onModelUnavailable: invalidateGatewayCatalog,
      });
      // Pins the tail when the list already follows; a no-op under a resume.
      scheduleScrollToBottom();
      const accepted = await acceptedPromise;
      if (!accepted) {
        return false;
      }
      // As with a message send: the command takes the position over only from
      // the resume that was live when it was sent. A newer `?at=` link owns the
      // position and must not be abandoned at the bottom.
      followAcceptedSend(resumeStateAtSend);
      return true;
    },
    [
      manager,
      invalidateGatewayCatalog,
      modelBlocksSend,
      scheduleScrollToBottom,
      sessionConfig,
      sessionModels.selectedValue,
      sessionModels.selectedVariant,
      supportsAttachments,
      captureSendPosition,
      followAcceptedSend,
    ]
  );

  const handleStopExecution = useCallback(() => {
    void manager.interrupt();
  }, [manager]);

  const fetchRouteReady = useCallback(
    async (kiloSessionId: string): Promise<boolean | undefined> => {
      try {
        const data = await queryClient.query({
          ...trpc.cliSessionsV2.getWithRuntimeState.queryOptions({ session_id: kiloSessionId }),
          staleTime: 0,
          retry: false,
          networkMode: 'always',
        });
        return data.runtimeState?.routeReady;
      } catch {
        return undefined;
      }
    },
    [queryClient, trpc]
  );

  const resolveTerminalOwner = useCallback(async (): Promise<string | null> => {
    const loadedIsCurrent =
      sessionIdFromParams !== null && fetchedSessionData?.kiloSessionId === sessionIdFromParams;
    const loadedRouteReady = loadedIsCurrent ? fetchedSessionData?.routeReady : undefined;

    const candidates = workspaceControlChats.flatMap(chat =>
      chat.cloudAgentSessionId && !deletingSessionIds.includes(chat.sessionId)
        ? [
            {
              kiloSessionId: chat.sessionId,
              cloudAgentSessionId: chat.cloudAgentSessionId,
              routeReady: chat.sessionId === sessionIdFromParams ? loadedRouteReady : undefined,
            },
          ]
        : []
    );
    if (candidates.length === 0) return null;

    // Only the viewed session's route is known without a read; resolve the
    // siblings' routes before choosing so a stopped sibling is never picked
    // ahead of a ready one.
    if (candidates.some(candidate => candidate.routeReady === undefined)) {
      await Promise.all(
        candidates.map(async candidate => {
          if (candidate.routeReady === undefined) {
            candidate.routeReady = await fetchRouteReady(candidate.kiloSessionId);
          }
        })
      );
    }

    return selectTerminalOwner({
      loadedKiloSessionId: sessionIdFromParams,
      candidates,
    });
  }, [
    fetchRouteReady,
    deletingSessionIds,
    fetchedSessionData?.kiloSessionId,
    fetchedSessionData?.routeReady,
    sessionIdFromParams,
    workspaceControlChats,
  ]);

  const openTerminalTabForSession = useCallback(
    (cloudAgentSessionId: string) => {
      const terminalId = uuidv4();
      setWorkspaceTabs(state => addTerminalTab(state, terminalId, cloudAgentSessionId));
    },
    [setWorkspaceTabs]
  );

  const handleCreateTerminalTab = useCallback(() => {
    // Standalone sessions own their own route; the server reports readiness.
    if (!selectedWorktreeId) {
      if (sessionId) openTerminalTabForSession(sessionId);
      return;
    }

    const loadedIsCurrent =
      sessionIdFromParams !== null && fetchedSessionData?.kiloSessionId === sessionIdFromParams;
    const loadedRouteReady = loadedIsCurrent ? fetchedSessionData?.routeReady : undefined;

    // Any session with a ready route can own the worktree terminal. Prefer the
    // viewed session while its route is not known to be unready; otherwise
    // resolve the sibling whose route is ready.
    if (sessionId && loadedRouteReady !== false) {
      openTerminalTabForSession(sessionId);
      return;
    }

    void resolveTerminalOwner().then(owner => {
      if (owner) openTerminalTabForSession(owner);
    });
  }, [
    fetchedSessionData?.kiloSessionId,
    fetchedSessionData?.routeReady,
    openTerminalTabForSession,
    resolveTerminalOwner,
    selectedWorktreeId,
    sessionId,
    sessionIdFromParams,
  ]);

  const handleSelectWorkspaceTab = useCallback(
    (tabId: WorkspaceTabId) => setWorkspaceTabs(state => selectWorkspaceTab(state, tabId)),
    [setWorkspaceTabs]
  );

  const handleWorkspaceValueChange = (value: string) => {
    startTransition(() => {
      const chat = openWorktreeChats.find(chat => value === `chat:${chat.sessionId}`);
      if (chat) {
        setWorkspaceTabs(state => selectWorkspaceTab(state, CHAT_TAB_ID));
        if (chat.sessionId !== sessionIdFromParams) openSession(chat.sessionId);
      } else {
        setWorkspaceTabs(state => selectWorkspaceTab(state, value));
      }
    });
  };

  const handleReviewAccepted = useCallback(
    (destinationKiloSessionId: string) => {
      closeChangesView();
      closeArtifactsView();
      setWorkspaceTabs(state => selectWorkspaceTab(state, CHAT_TAB_ID));
      reopenSession(destinationKiloSessionId);
    },
    [closeArtifactsView, closeChangesView, reopenSession, setWorkspaceTabs]
  );
  const review = useWorktreeReview({
    userId: currentUserId,
    organizationId,
    worktreeId: selectedWorktreeId,
    activeKiloSessionId: sessionIdFromParams,
    activeSessionConfig:
      isCurrentSession &&
      activeSessionType === 'cloud-agent' &&
      sessionConfig?.sessionId === sessionId
        ? sessionConfig
        : null,
    enabled: Boolean(
      currentUserId &&
      selectedWorktreeId &&
      (!sessionIdFromParams ||
        (canOpenChanges &&
          activeSessionType === 'cloud-agent' &&
          fetchedSessionData?.worktreeId === selectedWorktreeId &&
          !deletingSessionIds.includes(sessionIdFromParams)))
    ),
    worktreeChats: workspaceControlChats,
    deletingSessionIds,
    api: reviewApi,
    onAccepted: handleReviewAccepted,
  });
  const reviewCommentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!workspaceCloudSessionId) return counts;
    for (const comment of review.draft?.comments ?? []) {
      if (comment.anchor.capture.sourceCloudAgentSessionId !== workspaceCloudSessionId) continue;
      const identity = worktreeFileIdentity({
        path: comment.anchor.path,
        scope: comment.anchor.capture.scope,
      });
      counts.set(identity, (counts.get(identity) ?? 0) + 1);
    }
    return counts;
  }, [review.draft?.comments, workspaceCloudSessionId]);
  const reviewAgainFile = useRef<{
    userId: string;
    organizationId?: string;
    workspaceScope: string;
    kiloSessionId: string;
    cloudAgentSessionId: string;
    path: string;
    scope?: WorktreeFileQuery['scope'];
  } | null>(null);
  const handleOpenReviewComment = (comment: WorktreeReviewComment) => {
    if (!review.scope || review.locked) return;
    const source = review.destinations.find(
      destination =>
        destination.cloudAgentSessionId === comment.anchor.capture.sourceCloudAgentSessionId
    );
    if (!source) return;
    review.setOpen(false);
    if (source.sessionId === sessionIdFromParams && canOpenChanges) {
      closeChangesView();
      closeArtifactsView();
      setWorkspaceTabs(state =>
        setFileTabMode(
          openFileTab(state, comment.anchor.path, comment.anchor.capture.scope),
          comment.anchor.path,
          'diff',
          comment.anchor.capture.scope
        )
      );
    } else {
      reviewAgainFile.current = {
        ...review.scope,
        kiloSessionId: source.sessionId,
        cloudAgentSessionId: source.cloudAgentSessionId,
        path: comment.anchor.path,
        scope: comment.anchor.capture.scope,
      };
      reopenSession(source.sessionId);
    }
  };
  useEffect(() => {
    const file = reviewAgainFile.current;
    if (!file) return;
    if (
      file.userId !== currentUserId ||
      file.organizationId !== organizationId ||
      file.workspaceScope !== workspaceTabScope
    ) {
      reviewAgainFile.current = null;
      return;
    }
    if (
      !canOpenChanges ||
      sessionIdFromParams !== file.kiloSessionId ||
      sessionId !== file.cloudAgentSessionId
    )
      return;
    reviewAgainFile.current = null;
    setWorkspaceTabs(state =>
      setFileTabMode(openFileTab(state, file.path, file.scope), file.path, 'diff', file.scope)
    );
  }, [
    canOpenChanges,
    currentUserId,
    organizationId,
    sessionId,
    sessionIdFromParams,
    setWorkspaceTabs,
    workspaceTabScope,
  ]);

  const handleCloseFileTab = useCallback(
    (path: string, scope?: WorktreeFileQuery['scope']) => {
      setWorkspaceTabs(state => closeFileTab(state, path, scope));
    },
    [setWorkspaceTabs]
  );

  const handleCloseChat = useCallback(
    (closingSessionId: string) => {
      if (closingSessionId === sessionIdFromParams) {
        preserveTerminalSelectionRef.current = !chatTabActive;
        const fallbackTerminal = workspaceTabs.terminals.at(-1);
        if (chatTabActive && openWorktreeChats.length === 1 && fallbackTerminal) {
          setWorkspaceTabs(state => selectWorkspaceTab(state, terminalTabId(fallbackTerminal.id)));
        }
      }
      closeSession(closingSessionId);
    },
    [
      chatTabActive,
      closeSession,
      openWorktreeChats.length,
      sessionIdFromParams,
      setWorkspaceTabs,
      workspaceTabs.terminals,
    ]
  );

  const handleCloseTerminalTab = useCallback(
    (terminalId: string) => {
      setWorkspaceTabs(state => closeTerminalTab(state, terminalId));
      setTerminalStatuses(current => {
        const next = { ...current };
        delete next[terminalId];
        return next;
      });
    },
    [setWorkspaceTabs]
  );

  const handleTerminalStatusChange = useCallback(
    (terminalId: string, status: TerminalStatusSummary) => {
      setTerminalStatuses(current => ({ ...current, [terminalId]: status }));
    },
    []
  );

  const handleTerminalPtyIdChange = useCallback(
    (terminalId: string, ptyId: string | null) => {
      setWorkspaceTabs(state => setTerminalTabPty(state, terminalId, ptyId));
    },
    [setWorkspaceTabs]
  );

  const terminalPaneMap = workspaceTabs.terminals.map(tab => {
    const active = terminalTabId(tab.id) === workspaceTabs.activeTabId;
    return (
      <TerminalPaneSlot
        key={tab.id}
        terminalId={tab.id}
        active={active}
        sessionId={tab.cloudAgentSessionId}
        ptyId={tab.ptyId}
        organizationId={organizationId}
        sandboxScopeId={sandboxScopeId}
        onStatusChange={handleTerminalStatusChange}
        onPtyIdChange={handleTerminalPtyIdChange}
      />
    );
  });

  const handleAnswerQuestion = useCallback(
    (requestId: string, answers: string[][]) => manager.answerQuestion(requestId, answers),
    [manager]
  );

  const handleRejectQuestion = useCallback(
    (requestId: string) => manager.rejectQuestion(requestId),
    [manager]
  );

  const handleRespondToPermission = useCallback(
    (requestId: string, response: 'once' | 'always' | 'reject') =>
      manager.respondToPermission(requestId, response),
    [manager]
  );

  const handleAcceptSuggestion = useCallback(
    (requestId: string, index: number) => manager.acceptSuggestion(requestId, index),
    [manager]
  );

  const handleDismissSuggestion = useCallback(
    (requestId: string) => manager.dismissSuggestion(requestId),
    [manager]
  );

  const handleOpenTopLevelChildSession = useCallback(
    (entry: ChildSessionDrawerEntry) => {
      const activeElement = document.activeElement;
      childSessionDrawerFocusTargetRef.current =
        activeElement instanceof HTMLElement ? activeElement : null;
      preparationDrawerFocusTargetRef.current = null;
      setPreparationDrawerAttemptId(null);
      closeChangesView();
      closeArtifactsView();
      setChildSessionStack([entry]);
    },
    [closeArtifactsView, closeChangesView]
  );

  const handleOpenNestedChildSession = useCallback((entry: ChildSessionDrawerEntry) => {
    setChildSessionStack(currentStack => [...currentStack, entry]);
  }, []);

  const handleChildSessionDrawerBack = useCallback(() => {
    setChildSessionStack(currentStack => currentStack.slice(0, -1));
  }, []);

  const handleChildSessionDrawerOpenChange = useCallback((open: boolean) => {
    if (!open) setChildSessionStack([]);
  }, []);

  const handleChildSessionDrawerCloseAutoFocus = useCallback((event: Event) => {
    const focusTarget = childSessionDrawerFocusTargetRef.current;
    childSessionDrawerFocusTargetRef.current = null;
    if (!focusTarget?.isConnected) return;
    event.preventDefault();
    focusTarget.focus();
  }, []);

  const handleOpenPreparationDetails = useCallback(
    (attemptId: string) => {
      const activeElement = document.activeElement;
      preparationDrawerFocusTargetRef.current =
        activeElement instanceof HTMLElement ? activeElement : null;
      childSessionDrawerFocusTargetRef.current = null;
      setChildSessionStack([]);
      closeChangesView();
      closeArtifactsView();
      setPreparationDrawerAttemptId(attemptId);
    },
    [closeArtifactsView, closeChangesView]
  );

  const handlePreparationDrawerOpenChange = useCallback((open: boolean) => {
    if (!open) setPreparationDrawerAttemptId(null);
  }, []);

  const handlePreparationDrawerCloseAutoFocus = useCallback((event: Event) => {
    const focusTarget = preparationDrawerFocusTargetRef.current;
    preparationDrawerFocusTargetRef.current = null;
    if (!focusTarget?.isConnected) return;
    event.preventDefault();
    focusTarget.focus();
  }, []);

  const handleToggleChanges = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      changesViewFocusTargetRef.current = event.currentTarget;
      childSessionDrawerFocusTargetRef.current = null;
      setChildSessionStack([]);
      preparationDrawerFocusTargetRef.current = null;
      setPreparationDrawerAttemptId(null);
      closeArtifactsView();
      if (changesViewOpen) {
        changesViewOpenedTabRef.current = null;
        setChangesViewScope(null);
      } else {
        changesViewOpenedTabRef.current = activeWorkspaceTabId;
        setChangesViewScope(fileScope);
      }
    },
    [activeWorkspaceTabId, changesViewOpen, closeArtifactsView, fileScope]
  );

  const handleToggleArtifacts = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      artifactsViewFocusTargetRef.current = event.currentTarget;
      childSessionDrawerFocusTargetRef.current = null;
      setChildSessionStack([]);
      preparationDrawerFocusTargetRef.current = null;
      setPreparationDrawerAttemptId(null);
      closeChangesView();
      if (artifactsViewOpen) {
        artifactsViewOpenedTabRef.current = null;
        setArtifactsViewScope(null);
      } else {
        artifactsViewOpenedTabRef.current = activeWorkspaceTabId;
        setArtifactsViewScope(fileScope);
      }
    },
    [activeWorkspaceTabId, artifactsViewOpen, closeChangesView, fileScope]
  );

  const handleArtifactsDrawerOpenChange = useCallback((open: boolean) => {
    if (open) return;
    artifactsViewOpenedTabRef.current = null;
    setArtifactsViewScope(null);
  }, []);

  const handleArtifactsDrawerCloseAutoFocus = useCallback((event: Event) => {
    const focusTarget = artifactsViewFocusTargetRef.current;
    artifactsViewFocusTargetRef.current = null;
    if (!focusTarget?.isConnected) return;
    event.preventDefault();
    focusTarget.focus();
  }, []);

  const runtimeCustomOptions: CustomModeOption[] = (composerSettings?.runtimeAgents ?? []).map(
    a => ({
      value: a.slug,
      label: a.name,
      description: '',
    })
  );
  const combinedCustomOptions = filterSessionCustomModeOptions(
    ensureSelectedCustomOption(
      dedupeCustomModeOptions(runtimeCustomOptions),
      composerSettings?.mode ?? ''
    ),
    composerSettings?.runtimeAgents
  );
  const customModeOptions: CustomModeOption[] | undefined =
    combinedCustomOptions.length > 0 ? combinedCustomOptions : undefined;

  // If the selected custom agent pins a model, the chat model picker must
  // reflect + lock that value. The agent's `variant` is only meaningful when
  // it also pins a model (variants are model-specific, validated at write
  // time in AgentConfigSchema), so we surface it alongside the locked model.
  const displayModel = modelPickerLocked ? agentModelOverride : sessionModels.selectedValue;
  const lockTooltip = modelPickerLocked
    ? `Locked by agent "${pinnedAgent.agentName}"`
    : sessionModels.modelPickerDisabled
      ? 'Model changes are unavailable until this CLI model catalog is loaded.'
      : undefined;

  const handleModeChange = useCallback(
    (mode: AgentMode) => {
      if (localComposer) {
        updateLocalComposer({ ...localComposer, mode });
        return;
      }
      if (sessionConfig) setSessionConfig({ ...sessionConfig, mode });
    },
    [localComposer, sessionConfig, setSessionConfig, updateLocalComposer]
  );

  const handleModelChange = useCallback(
    (model: string) => {
      if (activeSessionType === 'remote') {
        const option = modelOptions.find(candidate => candidate.id === model);
        manager.setRemoteModelOverride(
          createRemoteModelOverride(option, sessionModels.selectedVariant)
        );
        return;
      }
      if (!sessionConfig && !localComposer) return;

      const newModelVariants =
        modelOptions.find(candidate => candidate.id === model)?.variants ?? [];
      const validVariant =
        sessionModels.selectedVariant && newModelVariants.includes(sessionModels.selectedVariant)
          ? sessionModels.selectedVariant
          : newModelVariants[0];
      if (localComposer) {
        updateLocalComposer({ ...localComposer, model, variant: validVariant ?? null });
        return;
      }
      if (!sessionConfig) return;
      manager.setCloudAgentModelOverride({ model, variant: validVariant });
      setSessionConfig({ ...sessionConfig, model, variant: validVariant });
    },
    [
      activeSessionType,
      localComposer,
      manager,
      modelOptions,
      sessionConfig,
      sessionModels.selectedVariant,
      setSessionConfig,
      updateLocalComposer,
    ]
  );

  const handleVariantChange = useCallback(
    (variant: string) => {
      if (localComposer) {
        updateLocalComposer({ ...localComposer, variant });
        return;
      }
      if (activeSessionType === 'remote') {
        const option = modelOptions.find(candidate => candidate.id === sessionModels.selectedValue);
        manager.setRemoteModelOverride(createRemoteModelOverride(option, variant));
        return;
      }
      if (!sessionConfig || !sessionModels.selectedValue) return;
      manager.setCloudAgentModelOverride({ model: sessionModels.selectedValue, variant });
      setSessionConfig({ ...sessionConfig, model: sessionModels.selectedValue, variant });
    },
    [
      activeSessionType,
      localComposer,
      manager,
      modelOptions,
      sessionConfig,
      sessionModels.selectedValue,
      updateLocalComposer,
      setSessionConfig,
    ]
  );

  // Delay the loading indicator to avoid flashing for fast switches.
  const isTranscriptLoading =
    transcriptPhase === 'opening' || isRefreshingCachedTranscript || isLoading;
  const [showLoadingIndicator, setShowLoadingIndicator] = useState(false);
  useEffect(() => {
    setShowLoadingIndicator(false);
    if (!isTranscriptLoading) return;
    const timer = setTimeout(() => setShowLoadingIndicator(true), 1000);
    return () => clearTimeout(timer);
  }, [isTranscriptLoading, sessionIdFromParams]);
  const currentChatLoadingLabel =
    isTranscriptLoading && showLoadingIndicator
      ? isRefreshingCachedTranscript
        ? 'Refreshing session…'
        : 'Loading session…'
      : null;

  const showChatInterface =
    Boolean(selectedWorktreeId) || Boolean(sessionConfig) || Boolean(sessionIdFromParams);
  const currentModelOption = modelOptions.find(model => model.id === displayModel);
  const modelDisplayName = currentModelOption?.name
    ? formatShortModelDisplayName(currentModelOption.name)
    : undefined;
  const availableVariants =
    activeSessionType === 'remote'
      ? sessionModels.availableVariants
      : (currentModelOption?.variants ?? []);
  // When an agent locks the model, swap the user's session variant for the
  // agent's variant (which may be undefined — i.e. no thinking-effort chip).
  // The variant picker is hidden in that case; it only shows when the user is
  // free to pick their own model.
  const displayVariant = modelPickerLocked ? agentVariantOverride : sessionModels.selectedVariant;
  const displayAvailableVariants = modelPickerLocked ? [] : availableVariants;
  // A running preparation row already shows live progress inline, so the
  // trailing progress row would repeat the same message beneath it.
  const preparationRowShowsProgress = preparationAttempts.some(
    attempt => attempt.status === 'running'
  );
  const visibleStatusIndicator =
    (statusIndicator?.type === 'progress' && preparationRowShowsProgress) ||
    isCommitSummaryRepresented(statusIndicator, commitsAfterMessage)
      ? null
      : statusIndicator;
  // A chat created here shows what is known locally until its live transcript loads.
  const {
    failure: localFailure,
    transcript: shownTranscript,
    statusIndicator: slotStatusIndicator,
    billingFailure: shownBillingFailure,
  } = useLocalChatView({
    localSession,
    transcriptPhase,
    live: {
      staticMessages,
      dynamicMessages,
      pendingMessages,
      sendingMessageIds,
      statusIndicator: visibleStatusIndicator,
      billingFailure,
    },
  });
  // A failed row that a Retry re-sent stays hidden while the re-send is in
  // flight and after it is accepted, also across a chat switch and a relaunch.
  const resolvedDeliveryFailures = useAtomValue(manager.atoms.resolvedDeliveryFailures);
  const supersededInFlightMessageIds = useAtomValue(manager.atoms.supersededInFlightMessageIds);
  const shownMessages = useMemo(() => {
    const messages = [...shownTranscript.staticMessages, ...shownTranscript.dynamicMessages];
    if (resolvedDeliveryFailures.size === 0 && supersededInFlightMessageIds.size === 0) {
      return messages;
    }
    return messages.filter(
      message =>
        !resolvedDeliveryFailures.has(message.info.id) &&
        !supersededInFlightMessageIds.has(message.info.id)
    );
  }, [
    shownTranscript.staticMessages,
    shownTranscript.dynamicMessages,
    resolvedDeliveryFailures,
    supersededInFlightMessageIds,
  ]);
  const currentChatProgress =
    statusIndicator?.type === 'progress' && isCurrentSession && sessionIdFromParams
      ? { sessionId: sessionIdFromParams, message: statusIndicator.message }
      : null;

  const streamAuthRequiredMessage =
    streamTicketAuthRequired && transcriptPhase !== 'opening'
      ? 'Your sign-in ended. Sign in again to keep this chat live.'
      : null;
  const sessionErrorMessage =
    transcriptPhase !== 'opening' &&
    !billingFailure &&
    statusIndicator?.type === 'error' &&
    !(modelError && statusIndicator.code === 'selected-model-unavailable')
      ? readableSessionError(statusIndicator.message)
      : null;
  // A durable limit reason from the session read, independent of the current turn: the chat still
  // runs, but Session Sync refused its hosted row, so it is missing from the hosted session list.
  // Gate on the fetched data belonging to the chat named in the URL; a route with no chat shows no
  // notice.
  const hostedStorageLimitMessage =
    isCurrentSession &&
    sessionIdFromParams !== null &&
    fetchedSessionData?.hostedStorageLimit === true
      ? 'Hosted session storage limit reached.'
      : null;
  const failedMessageRetry =
    sessionErrorMessage !== null && !isReadOnly && canSend && !modelBlocksSend
      ? failedMessageRetryTarget(shownMessages, shownTranscript.pendingMessages)
      : null;
  const failedPreparationAttemptId =
    cloudStatus?.type === 'error'
      ? (preparationAttempts.filter(attempt => attempt.status === 'failed').at(-1)?.id ?? null)
      : null;

  const chatOpening = transcriptPhase === 'opening' || (isLoading && transcriptPhase !== 'local');

  // The worktree's sandbox stays reachable through its control chat while a chat loads.
  const canOpenTerminal =
    !sessionIdFromParams && selectedWorktreeId
      ? workspaceControlSession !== null
      : workspaceControlSession
        ? Boolean(workspaceControlSession.cloudAgentSessionId)
        : Boolean(sessionId) && !isReadOnly;

  const preview = usePreviewController({
    selectedWorktreeId,
    sessionId: workspaceCloudSessionId,
    canOpenPreview: selectedWorktreeId ? changesControlSession !== null : canOpenTerminal,
    organizationId,
  });

  // A chat takes typing at once, also while it is created or opens; sending waits for it.
  const composerTextareaDisabled =
    transcriptPhase === 'local' || chatOpening
      ? false
      : activeSessionType === 'cloud-agent'
        ? isReadOnly
        : !canSend;
  const composerInputRef = useSessionComposerFocus(
    composerFocusRequest,
    sessionIdFromParams,
    transcriptPhase === 'local' ||
      (isCurrentSession && !isLoading && transcriptPhase !== 'opening'),
    isReadOnly ||
      Boolean(activeQuestion || activePermission) ||
      !chatTabActive ||
      changesViewOpen ||
      artifactsViewOpen,
    composerTextareaDisabled
  );

  // Feedback context carries the session the server resolved for this route.
  const headerRepository = workspaceControlSession?.repository ?? sessionConfig?.repository ?? '';
  const headerBranch = workspaceControlSession
    ? (workspaceControlSession.branch ?? undefined)
    : fetchedSessionData?.isPreparingAsync &&
        cloudStatus?.type !== 'ready' &&
        !preparationAttempts.some(attempt => attempt.status === 'completed')
      ? undefined
      : (sessionBranch ?? undefined);
  const headerGitUrl = workspaceControlSession ? undefined : fetchedSessionData?.gitUrl;
  const [stackRefreshToken, setStackRefreshToken] = useState(0);
  const [stackMenuOpen, setStackMenuOpen] = useState(false);
  const chatStackInfo = useChatStackInfo({
    enabled: Boolean(selectedWorktreeId),
    userId: currentUserId,
    currentWorktreeId: selectedWorktreeId,
    cloudAgentSessionId: workspaceCloudSessionId ?? '',
    organizationId,
    repository: headerRepository,
    branch: headerBranch,
    gitUrl: fetchedSessionData?.gitUrl,
    refreshToken: stackRefreshToken,
    stackMenuOpen,
    openSession,
  });
  const sessionActions = (
    <ChatHeader
      currentUserId={currentUserId}
      parentSessionHref={parentSessionHref}
      cloudAgentSessionId={workspaceCloudSessionId ?? 'Starting session…'}
      changesCloudAgentSessionId={changesCloudSessionId ?? undefined}
      worktreeId={selectedWorktreeId ?? undefined}
      sandboxScopeId={sandboxScopeId ?? 'Starting session…'}
      kiloSessionId={
        sessionIdFromParams
          ? fetchedSessionData?.kiloSessionId === sessionIdFromParams
            ? sessionIdFromParams
            : undefined
          : workspaceControlSession?.sessionId
      }
      organizationId={organizationId}
      repository={headerRepository}
      branch={headerBranch}
      gitUrl={headerGitUrl}
      model={workspaceControlSession?.model ?? displayModel}
      modelDisplayName={workspaceControlSession ? undefined : modelDisplayName}
      signInCallbackPath={signInCallbackPath}
      getSessionCostBreakdown={
        !workspaceControlSession && isCurrentSession && fetchedSessionData
          ? getCurrentSessionCostBreakdown
          : undefined
      }
      getSessionUsage={
        !workspaceControlSession && isCurrentSession && transcriptReady
          ? getCurrentSessionUsage
          : undefined
      }
      hasIncompleteHistory={
        isCurrentSession && (hasOlderMessages || olderMessagesOmittedItemCount > 0)
      }
      sessionInfoOpen={sessionInfoOpen}
      onSessionInfoOpenChange={setSessionInfoOpen}
      sessionInfoTriggerRef={sessionInfoTriggerRef}
      preview={preview}
      changesOpen={changesViewOpen}
      onToggleChanges={canOpenChanges ? handleToggleChanges : undefined}
      artifactsOpen={artifactsViewOpen}
      onToggleArtifacts={canOpenArtifacts ? handleToggleArtifacts : undefined}
      sessionActive={
        !workspaceControlSession &&
        (isStreaming || activity.type === 'busy' || activity.type === 'retrying')
      }
      canForkToCloud={
        Boolean(workspaceControlSession) ||
        (!isReadOnly && Boolean(fetchedSessionData?.cloudAgentSessionId))
      }
      stack={chatStackInfo}
      onStackMenuOpenChange={setStackMenuOpen}
      onSendStackInstruction={handleSendMessage}
      onStackOperationCompleted={() => setStackRefreshToken(token => token + 1)}
      sandboxStatusEligible={isSandboxStatusEligible({
        currentUserId,
        sessionId: workspaceCloudSessionId,
        sessionIdFromParams: workspaceControlSession?.sessionId ?? sessionIdFromParams,
        organizationId,
        activeSessionType: workspaceControlSession ? 'cloud-agent' : activeSessionType,
        isReadOnly: workspaceControlSession ? false : isReadOnly,
        fetchedSessionData: workspaceControlSession
          ? {
              kiloSessionId: workspaceControlSession.sessionId,
              cloudAgentSessionId: workspaceCloudSessionId,
              organizationId: organizationId ?? null,
            }
          : fetchedSessionData,
      })}
    />
  );

  const toolDetailScope = useMemo(
    () =>
      sessionId
        ? {
            userId: currentUserId,
            organizationId: organizationId ?? null,
            cloudAgentSessionId: sessionId,
          }
        : null,
    [currentUserId, organizationId, sessionId]
  );

  const pageContent = (
    <QuestionContextProvider
      questionRequestIds={emptyQuestionRequestIds}
      cloudAgentSessionId={sessionId}
      organizationId={organizationId ?? null}
      answerQuestion={handleAnswerQuestion}
      rejectQuestion={handleRejectQuestion}
    >
      <PermissionContextProvider
        cloudAgentSessionId={sessionId}
        organizationId={organizationId ?? null}
        respondToPermission={handleRespondToPermission}
      >
        <SuggestionContextProvider
          acceptSuggestion={handleAcceptSuggestion}
          dismissSuggestion={handleDismissSuggestion}
        >
          <ToolDetailScopeProvider scope={toolDetailScope}>
            <div className="flex h-full min-w-0 w-full flex-col overflow-hidden">
              <SetPageTitle
                subtitle={
                  parentSession && parentSessionHref ? (
                    <ParentSessionLink href={parentSessionHref} title={parentSession.title} />
                  ) : null
                }
                title={
                  !sessionIdFromParams && selectedWorktreeId
                    ? 'Worktree'
                    : sessionIdFromParams
                      ? (displayedChatTitle ?? '')
                      : 'Cloud Agent'
                }
              >
                {sessionIdFromParams &&
                  isCurrentSession &&
                  fetchedSessionData &&
                  !hideSessionDollarValues && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="text-muted-foreground h-11 gap-1 px-2 text-sm font-normal"
                      aria-haspopup="dialog"
                      aria-expanded={sessionInfoOpen}
                      aria-label={`Session cost ${formatSessionTotalCost(totalCostUsd)}. View cost and token usage`}
                      onClick={event => {
                        sessionInfoTriggerRef.current = event.currentTarget;
                        setSessionInfoOpen(true);
                      }}
                    >
                      Cost{' '}
                      <span className="font-mono tabular-nums">
                        {formatSessionTotalCost(totalCostUsd)}
                      </span>
                    </Button>
                  )}
              </SetPageTitle>
              {showChatInterface ? (
                <CloudChatRuntimeProvider
                  active={chatTabActive}
                  projection={{
                    messages: shownMessages,
                    isStreaming,
                    pendingMessages: shownTranscript.pendingMessages,
                    sendingMessageIds: shownTranscript.sendingMessageIds,
                    preparationByMessageId,
                    commitsAfterMessage,
                  }}
                  state={{
                    isLoading,
                    isRunning: isStreaming,
                    isReadOnly,
                    isSendDisabled: !canSend,
                    canInterrupt,
                  }}
                  onCancel={async () => {
                    await manager.interrupt();
                  }}
                  onNew={async message => {
                    const text = message.content
                      .flatMap(part => (part.type === 'text' ? [part.text] : []))
                      .join('');
                    if (!(await handleSendMessage(text)))
                      throw new MessageNotSentError('Message was not accepted');
                  }}
                >
                  <Tabs
                    value={
                      activeWorkspaceTabId === CHAT_TAB_ID ? chatTabValue : activeWorkspaceTabId
                    }
                    onValueChange={handleWorkspaceValueChange}
                    className="flex min-h-0 flex-1 flex-col"
                  >
                    <div className="flex shrink-0 flex-wrap items-center gap-x-2 border-b px-3 py-2 sm:flex-nowrap">
                      <MobileSidebarToggle variant="inline" label="Worktrees" />
                      <div
                        className={cn(
                          'order-last min-w-0 basis-full sm:order-none sm:flex-1 sm:basis-auto',
                          // Hold the tab strip's height while the session resolves its worktree.
                          (sessionIdFromParams || selectedWorktreeId) &&
                            'min-h-10 [@media(any-pointer:coarse)]:min-h-14'
                        )}
                      >
                        {(canOpenTerminal || selectedWorktreeId) && (
                          <CloudAgentWorkspaceTabs
                            activeTabId={activeWorkspaceTabId}
                            activeTabRef={activeWorkspaceTabRef}
                            files={filesVisible ? workspaceTabs.files : []}
                            onCloseFile={handleCloseFileTab}
                            chatSessions={worktreeChats}
                            currentChatProgress={currentChatProgress}
                            currentChatLoadingLabel={currentChatLoadingLabel}
                            openChatSessionIds={openWorktreeChats.map(chat => chat.sessionId)}
                            closedChatSessionIds={closedWorktreeChats.map(chat => chat.sessionId)}
                            openChatPages={openChatPages}
                            closedChatPages={closedChatPages}
                            requestClosedHistory={requestClosedHistory}
                            currentSessionId={sessionIdFromParams}
                            worktreeId={selectedWorktreeId}
                            onSelectChat={reopenSession}
                            onSelectOpenChat={openSession}
                            onCloseChat={handleCloseChat}
                            onCreateChat={selectedWorktreeId ? handleCreateWorktreeChat : undefined}
                            canCreateChat={canCreateWorktreeChat}
                            onRenameChat={renameSession}
                            deletingSessionIds={deletingSessionIds}
                            terminals={workspaceTabs.terminals}
                            terminalStatuses={terminalStatuses}
                            canCreateTerminal={canOpenTerminal}
                            onSelectTab={handleSelectWorkspaceTab}
                            onCreateTerminal={handleCreateTerminalTab}
                            onCloseTerminal={handleCloseTerminalTab}
                            onActivateTab={() => {
                              closeChangesView();
                              closeArtifactsView();
                            }}
                            selectionSuppressed={changesViewOpen}
                          />
                        )}
                      </div>
                      <WorktreeReviewDialog
                        review={review}
                        onOpenComment={handleOpenReviewComment}
                      />
                      {(sessionIdFromParams || workspaceControlSession || preview.dialog) && (
                        <div className="ml-auto flex min-h-8 shrink-0 items-center justify-end pointer-coarse:min-h-11">
                          {sessionActions}
                        </div>
                      )}
                    </div>

                    {setupRunQuery.data && (
                      <EnvironmentSetupRunCard
                        run={setupRunQuery.data}
                        organizationId={organizationId}
                      />
                    )}

                    <div
                      ref={setChildSessionDrawerContainer}
                      className="relative flex min-h-0 flex-1 flex-col"
                    >
                      <div
                        inert={
                          childSessionStack.length > 0 ||
                          preparationDrawerAttemptId !== null ||
                          artifactsViewOpen
                        }
                        className={changesViewOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}
                      >
                        <TabsContent
                          value={chatTabValue}
                          forceMount
                          hidden={activeWorkspaceTabId !== CHAT_TAB_ID}
                          className={
                            activeWorkspaceTabId === CHAT_TAB_ID
                              ? 'm-0 flex min-h-0 flex-1 flex-col'
                              : 'hidden'
                          }
                        >
                          <div className="relative min-h-0 flex-1">
                            {!sessionIdFromParams &&
                              selectedWorktreeId &&
                              workspaceTabs.activeTabId === CHAT_TAB_ID && (
                                <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                                  <MessageSquare
                                    className="text-muted-foreground h-6 w-6"
                                    aria-hidden="true"
                                  />
                                  <div className="space-y-1">
                                    <p className="text-sm font-medium">
                                      {openWorktreeChats.length > 0
                                        ? 'Select a chat'
                                        : 'No open chats'}
                                    </p>
                                    <p className="text-muted-foreground text-sm">
                                      Reopen a saved session from Sessions in the tab options menu
                                      {canCreateWorktreeChat ? ' or start a new chat.' : '.'}
                                    </p>
                                  </div>
                                  {canCreateWorktreeChat && (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      onClick={handleCreateWorktreeChat}
                                    >
                                      New chat
                                    </Button>
                                  )}
                                </div>
                              )}
                            <>
                              <div
                                ref={scrollContainerRef}
                                hidden={!chatTabActive}
                                className="absolute inset-0 overflow-x-hidden overflow-y-auto px-[max(1rem,calc(50%_-_27rem))] py-2"
                                onScroll={handleScroll}
                              >
                                <div ref={messagesContentRef}>
                                  <div className="sr-only" aria-live="polite">
                                    {olderArrivalAnnouncement}
                                  </div>
                                  {transcriptPhase !== 'opening' && (
                                    <OlderMessagesHeader
                                      hasOlderMessages={hasOlderMessages}
                                      isLoadingOlderMessages={isLoadingOlderMessages}
                                      olderMessagesError={olderMessagesError}
                                      olderMessagesOmittedItemCount={olderMessagesOmittedItemCount}
                                      onRetry={requestOlderMessages}
                                    />
                                  )}
                                  {transcriptPhase === 'opening' ? (
                                    <div
                                      role="status"
                                      aria-busy="true"
                                      className="flex flex-col gap-3 py-2"
                                    >
                                      <span className="sr-only">Loading session…</span>
                                      <Skeleton className="h-3 w-2/3 motion-reduce:animate-none" />
                                      <Skeleton className="h-3 w-1/2 motion-reduce:animate-none" />
                                    </div>
                                  ) : transcriptPhase === 'failed' ? null : (
                                    <PreviewLinksContext.Provider value={preview.links}>
                                      <CloudThread
                                        active={chatTabActive}
                                        collapseTools={collapseTools}
                                        getChildMessages={getChildMessages}
                                        onOpenChildSession={handleOpenTopLevelChildSession}
                                        onOpenPreparationDetails={handleOpenPreparationDetails}
                                      />

                                      {localFailure ? (
                                        <LocalChatFailure
                                          session={localFailure}
                                          onRetry={() => retryLocalChat(localFailure.kiloSessionId)}
                                          onDiscard={() =>
                                            discardLocalChat(localFailure.kiloSessionId)
                                          }
                                        />
                                      ) : (
                                        <TranscriptStatusSlot
                                          yieldToPreparationRow={preparationRowShowsProgress}
                                          workingMessages={
                                            chatTabActive &&
                                            isStreaming &&
                                            visibleStatusIndicator?.type !== 'warning'
                                              ? dynamicMessages
                                              : null
                                          }
                                          indicator={
                                            shownBillingFailure ||
                                            slotStatusIndicator?.type === 'error'
                                              ? null
                                              : slotStatusIndicator
                                          }
                                        />
                                      )}
                                    </PreviewLinksContext.Provider>
                                  )}

                                  <div ref={messagesEndRef} />
                                </div>
                              </div>

                              {chatTabActive && showScrollButton && (
                                <button
                                  type="button"
                                  aria-label="Scroll to bottom"
                                  onClick={scrollToBottom}
                                  className="border-border bg-background absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full border p-2 shadow-md"
                                >
                                  <ArrowDown className="h-4 w-4" />
                                </button>
                              )}
                            </>
                          </div>

                          <div hidden={!chatTabActive} className={chatTabActive ? '' : 'hidden'}>
                            {chatTabActive &&
                              isCurrentSession &&
                              selectedWorktreeId &&
                              fetchedSessionData?.cloudAgentSessionId && (
                                <ChatWakeup
                                  sessionId={fetchedSessionData.cloudAgentSessionId}
                                  sandboxScopeId={sandboxScopeId}
                                  organizationId={organizationId}
                                  readOnly={isReadOnly}
                                />
                              )}
                            {transcriptPhase !== 'opening' && (
                              <div className="flex min-w-0 items-center gap-3 px-[max(1rem,calc(50%_-_27rem))] has-[button]:mb-1">
                                <CurrentTaskList
                                  todos={
                                    isReadOnly || activeQuestion || activePermission
                                      ? null
                                      : currentTodos
                                  }
                                />
                                <div className="ml-auto flex shrink-0 items-center gap-0.5">
                                  <SessionBackgroundActivityStrip
                                    onOpenChildSession={handleOpenTopLevelChildSession}
                                  />
                                  <SessionAgentBoard
                                    onOpenChildSession={handleOpenTopLevelChildSession}
                                    portalContainer={childSessionDrawerContainer}
                                  />
                                </div>
                              </div>
                            )}
                            {isReadOnly &&
                              (!isLoading &&
                              sessionIdFromParams &&
                              fetchedSessionData &&
                              transcriptPhase !== 'opening' ? (
                                <SessionContinuationPanel
                                  key={sessionIdFromParams}
                                  sessionId={sessionIdFromParams}
                                  organizationId={organizationId}
                                  currentUserId={currentUserId}
                                  gitUrl={fetchedSessionData.gitUrl}
                                  cloudSettings={readOnlyCloudSettings}
                                />
                              ) : null)}
                            {streamAuthRequiredMessage !== null && (
                              <div className="border-t px-[max(1rem,calc(50%_-_27rem))] py-3">
                                <SessionErrorNotice
                                  message={streamAuthRequiredMessage}
                                  attached={false}
                                  actions={
                                    <Button asChild size="sm" variant="secondary">
                                      <Link
                                        href={`/users/sign_in?callbackPath=${encodeURIComponent(signInCallbackPath)}`}
                                      >
                                        Sign in again
                                      </Link>
                                    </Button>
                                  }
                                />
                              </div>
                            )}
                            <div hidden={isReadOnly}>
                              {setupRunQuery.data && (
                                <div className="px-[max(1rem,calc(50%_-_27rem))] py-2">
                                  <EnvironmentSetupRequestNotice
                                    run={setupRunQuery.data}
                                    organizationId={organizationId}
                                    organizationName={organizationName}
                                  />
                                </div>
                              )}
                              {unreadablePermissions.length > 0 &&
                                transcriptPhase !== 'opening' && (
                                  <div className="border-t px-[max(1rem,calc(50%_-_27rem))] py-4">
                                    <PermissionUnreadableNotice />
                                  </div>
                                )}
                              {unreadableQuestions.length > 0 && transcriptPhase !== 'opening' && (
                                <div className="border-t px-[max(1rem,calc(50%_-_27rem))] py-4">
                                  <QuestionUnreadableNotice />
                                </div>
                              )}
                              {activeQuestion && transcriptPhase !== 'opening' && (
                                <div className="border-t px-[max(1rem,calc(50%_-_27rem))] py-4">
                                  <QuestionToolCard
                                    key={activeQuestion.requestId}
                                    questions={activeQuestion.questions}
                                    requestId={activeQuestion.requestId}
                                  />
                                </div>
                              )}
                              {activePermission && transcriptPhase !== 'opening' && (
                                <div className="flex items-center border-t p-4">
                                  <PermissionCard
                                    key={activePermission.requestId}
                                    requestId={activePermission.requestId}
                                    permission={activePermission.permission}
                                    patterns={activePermission.patterns}
                                    metadata={activePermission.metadata}
                                    always={activePermission.always}
                                  />
                                </div>
                              )}
                              <div className={activeQuestion || activePermission ? 'hidden' : ''}>
                                {transcriptPhase !== 'opening' && shownBillingFailure && (
                                  <div className="px-[max(1rem,calc(50%_-_27rem))] pb-2">
                                    <CloudAgentBillingError
                                      failure={shownBillingFailure}
                                      presentation={billingPayerPresentation(shownBillingFailure, {
                                        currentUserId,
                                        organization:
                                          organizationId && organizationName && organizationRole
                                            ? {
                                                id: organizationId,
                                                name: organizationName,
                                                role: organizationRole,
                                              }
                                            : undefined,
                                      })}
                                    />
                                  </div>
                                )}
                                {hostedStorageLimitMessage !== null &&
                                  streamAuthRequiredMessage === null && (
                                    <div className="px-[max(1rem,calc(50%_-_27rem))] pb-2">
                                      <SessionErrorNotice
                                        attached={false}
                                        message={hostedStorageLimitMessage}
                                        hint="This chat is not listed with your hosted sessions."
                                      />
                                    </div>
                                  )}
                                {sessionErrorMessage !== null &&
                                  streamAuthRequiredMessage === null && (
                                    <div className="-mb-2 px-[max(1rem,calc(50%_-_27rem))]">
                                      <SessionErrorNotice
                                        message={sessionErrorMessage}
                                        hint={
                                          workspaceSnapshotRecoveryState !== null
                                            ? workspaceSnapshotRecoveryHint(
                                                workspaceSnapshotRecoveryState,
                                                failedMessageRetry !== null
                                              )
                                            : environmentBuildRecoveryId !== null
                                              ? 'Send your message again once the environment snapshot is ready.'
                                              : undefined
                                        }
                                        actions={
                                          failedMessageRetry !== null ||
                                          environmentBuildRecoveryId !== null ||
                                          workspaceSnapshotRecoveryState !== null ||
                                          failedPreparationAttemptId !== null ? (
                                            <>
                                              {failedMessageRetry !== null && (
                                                <Button
                                                  type="button"
                                                  size="sm"
                                                  onClick={() =>
                                                    void handleRetryFailedMessage(
                                                      failedMessageRetry
                                                    )
                                                  }
                                                >
                                                  <RotateCw className="size-4" />
                                                  Retry
                                                </Button>
                                              )}
                                              {environmentBuildRecoveryId !== null && (
                                                <EnvironmentBuildRecovery
                                                  environmentId={environmentBuildRecoveryId}
                                                  organizationId={organizationId}
                                                />
                                              )}
                                              {workspaceSnapshotRecoveryState !== null && (
                                                <WorkspaceSnapshotRecovery
                                                  capturedAt={
                                                    workspaceSnapshotRecoveryState.capturedAt
                                                  }
                                                  isRemoving={removeWorkspaceSnapshot.isPending}
                                                  onRemove={async () => {
                                                    await removeWorkspaceSnapshot.mutateAsync();
                                                    toast.success(
                                                      'Workspace snapshot removed. Your next start will use the environment snapshot or base image.'
                                                    );
                                                  }}
                                                />
                                              )}
                                              {failedPreparationAttemptId !== null && (
                                                <Button
                                                  type="button"
                                                  variant="ghost"
                                                  size="sm"
                                                  onClick={() =>
                                                    handleOpenPreparationDetails(
                                                      failedPreparationAttemptId
                                                    )
                                                  }
                                                >
                                                  View details
                                                </Button>
                                              )}
                                            </>
                                          ) : undefined
                                        }
                                      />
                                    </div>
                                  )}
                                {modelError && !isReadOnly && transcriptPhase !== 'opening' && (
                                  <div className="-mb-2 px-[max(1rem,calc(50%_-_27rem))]">
                                    <SessionErrorNotice
                                      message={modelError}
                                      actions={
                                        modelCheck === 'catalog-error' ? (
                                          <Button
                                            type="button"
                                            size="sm"
                                            onClick={() => void refreshGatewayCatalog()}
                                          >
                                            Retry
                                          </Button>
                                        ) : undefined
                                      }
                                    />
                                  </div>
                                )}
                                <CloudComposer
                                  inputRef={composerInputRef}
                                  onSend={handleSendMessage}
                                  onSendCommand={handleSendSlashCommand}
                                  onNewChat={
                                    canCreateWorktreeChat ? handleReplaceWorktreeChat : undefined
                                  }
                                  onStop={handleStopExecution}
                                  canInterrupt={canInterrupt}
                                  canRetryStop={
                                    canInterrupt &&
                                    statusIndicator?.message === WORKSPACE_STOP_RETRY_MESSAGE
                                  }
                                  conversationKey={sessionIdFromParams ?? 'new'}
                                  disabled={
                                    !canSend ||
                                    modelBlocksSend ||
                                    isLoading ||
                                    transcriptPhase === 'opening' ||
                                    activeSessionType === null
                                  }
                                  sendUnavailableReason={
                                    transcriptPhase === 'local'
                                      ? localFailure
                                        ? undefined
                                        : 'Creating session…'
                                      : chatOpening
                                        ? 'Loading session…'
                                        : (modelError ??
                                          (modelCheck === 'checking'
                                            ? 'Checking model availability…'
                                            : undefined))
                                  }
                                  textareaDisabled={composerTextareaDisabled}
                                  toolbarDisabled={
                                    localComposer || modelBlocksSend ? isReadOnly : undefined
                                  }
                                  isStreaming={
                                    (isStreaming || activity.type === 'retrying') &&
                                    !activeSuggestion
                                  }
                                  isPreparing={cloudStatus?.type === 'preparing'}
                                  placeholder="Ask anything…"
                                  slashCommands={availableCommands}
                                  mode={selectedMode}
                                  model={displayModel}
                                  modelOptions={modelOptions}
                                  isLoadingModels={isLoadingModels}
                                  onModeChange={handleModeChange}
                                  onModelChange={handleModelChange}
                                  variant={displayVariant}
                                  onVariantChange={handleVariantChange}
                                  availableVariants={displayAvailableVariants}
                                  showToolbar={Boolean(sessionIdFromParams)}
                                  initialValue={failedPrompt ?? undefined}
                                  withdrawnFailedPrompt={deliveredFailedPrompt}
                                  customModeOptions={customModeOptions}
                                  modelPickerDisabled={
                                    modelPickerLocked || sessionModels.modelPickerDisabled
                                  }
                                  modelPickerTooltip={lockTooltip}
                                  variantPickerDisabled={
                                    modelPickerLocked || sessionModels.modelPickerDisabled
                                  }
                                  variantPickerTooltip={lockTooltip}
                                  attachmentsEnabled={
                                    !isReadOnly &&
                                    (supportsAttachments || transcriptPhase === 'local')
                                  }
                                  attachmentUploadOptions={{
                                    messageUuid: attachmentMessageUuid,
                                    organizationId,
                                    getUploadUrl: {
                                      personal: personalUploadUrl,
                                      organization: orgUploadUrl,
                                    },
                                  }}
                                  favorites
                                />
                                <ComposerContextLine
                                  userId={currentUserId}
                                  reserve={Boolean(sessionIdFromParams)}
                                  cloudAgentSessionId={workspaceCloudSessionId ?? undefined}
                                  organizationId={organizationId}
                                  worktreeId={selectedWorktreeId ?? undefined}
                                  worktreeChangesOpen={changesViewOpen}
                                  repository={composerRepository}
                                  branch={composerBranch}
                                  environmentName={environment?.name}
                                  contextTokens={contextUsage?.contextTokens}
                                  contextWindow={contextWindow}
                                />
                              </div>
                            </div>
                          </div>
                        </TabsContent>
                        <div
                          className={
                            terminalTabActive
                              ? 'h-full min-h-0 px-[max(1rem,calc(50%_-_27rem))] py-2'
                              : 'hidden'
                          }
                        >
                          {terminalPaneMap}
                        </div>
                        {filesVisible &&
                          changesCloudSessionId &&
                          workspaceTabs.files.map(tab => {
                            const tabId = fileTabId(tab.path, tab.scope);
                            const active = activeWorkspaceTabId === tabId;
                            return (
                              <TabsContent key={tabId} value={tabId} className="m-0 min-h-0 flex-1">
                                {active && !changesViewOpen && (
                                  <WorktreeFilePane
                                    userId={currentUserId}
                                    cloudAgentSessionId={changesCloudSessionId}
                                    organizationId={organizationId}
                                    worktreeId={selectedWorktreeId ?? undefined}
                                    path={tab.path}
                                    scope={tab.scope}
                                    mode={tab.mode}
                                    review={review.scope ? review.bindings : undefined}
                                    reviewScope={review.scope ?? undefined}
                                    onModeChange={mode =>
                                      setWorkspaceTabs(state =>
                                        setFileTabMode(state, tab.path, mode, tab.scope)
                                      )
                                    }
                                  />
                                )}
                              </TabsContent>
                            );
                          })}
                      </div>
                      {canOpenChanges && changesCloudSessionId && (
                        <WorktreeChangesView
                          key={fileScope}
                          userId={currentUserId}
                          cloudAgentSessionId={changesCloudSessionId}
                          organizationId={organizationId}
                          worktreeId={selectedWorktreeId ?? undefined}
                          open={changesViewOpen}
                          commentCounts={reviewCommentCounts}
                          review={review.scope ? review.bindings : undefined}
                          reviewScope={review.scope ?? undefined}
                        />
                      )}
                    </div>
                  </Tabs>
                </CloudChatRuntimeProvider>
              ) : (
                <div className="text-muted-foreground relative flex h-full flex-col items-center justify-center gap-2">
                  <MobileSidebarToggle />
                  <p className="text-sm">No active session</p>
                  <p className="text-xs">Select a session from the sidebar or create a new one</p>
                </div>
              )}
              <ChildSessionDrawer
                stack={childSessionStack}
                onBack={handleChildSessionDrawerBack}
                onOpenChange={handleChildSessionDrawerOpenChange}
                onOpenChildSession={handleOpenNestedChildSession}
                onCloseAutoFocus={handleChildSessionDrawerCloseAutoFocus}
                portalContainer={childSessionDrawerContainer}
              />
              <PreparationDrawer
                attemptId={preparationDrawerAttemptId}
                onOpenChange={handlePreparationDrawerOpenChange}
                onCloseAutoFocus={handlePreparationDrawerCloseAutoFocus}
                portalContainer={childSessionDrawerContainer}
              />
              {canOpenArtifacts && changesCloudSessionId && (
                <WorkspaceArtifactsView
                  key={`workspace-artifacts:${fileScope}`}
                  userId={currentUserId}
                  cloudAgentSessionId={changesCloudSessionId}
                  sandboxScopeId={sandboxScopeId}
                  organizationId={organizationId}
                  open={artifactsViewOpen}
                  readOnly={isReadOnly}
                  onOpenChange={handleArtifactsDrawerOpenChange}
                  onCloseAutoFocus={handleArtifactsDrawerCloseAutoFocus}
                  portalContainer={childSessionDrawerContainer}
                />
              )}
            </div>
          </ToolDetailScopeProvider>
        </SuggestionContextProvider>
      </PermissionContextProvider>
    </QuestionContextProvider>
  );

  return (
    <SessionDollarVisibilityProvider hideDollarValues={hideSessionDollarValues}>
      {pageContent}
    </SessionDollarVisibilityProvider>
  );
}

export { CloudChatPage };
