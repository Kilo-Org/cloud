/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { type ReactNode, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { NewSessionConfigureForm } from '@/components/agents/new-session-configure-form';
import { StackedWorkspaceSheet } from '@/components/agents/stacked-workspace-sheet';
import {
  stackedWorkspaceBlocksStart,
  type StackedWorkspaceCandidate,
  type StackedWorkspaceSelectionState,
  type StackedWorkspaceSourceSummary,
} from '@/components/agents/stacked-workspace-state';
import { ScreenHeader } from '@/components/screen-header';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { type InstancePickerInstance } from '@/lib/picker-bridge';
import {
  type NewSessionRepository,
  type RepositoryGroup,
} from '@/components/agents/new-session-repository-state';

const STATES = [
  'idle',
  'loading',
  'ready',
  'error',
  'sheet-loading',
  'sheet-empty',
  'sheet-error',
  'sheet-happy',
] as const;
type FixtureState = (typeof STATES)[number];

const DEFAULT_STATE: FixtureState = 'idle';

const CANDIDATE_ONE: StackedWorkspaceCandidate = {
  worktreeId: cloudAgentWorktreeIdSchema.parse('worktree_00000000-0000-4000-8000-000000000001'),
  sessionId: 'fixture-session-one',
  title: 'Add CSV export',
  branch: 'feature/checkout',
  repository: 'kilo-org/cloud',
  prNumber: 42,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const CANDIDATE_TWO: StackedWorkspaceCandidate = {
  worktreeId: cloudAgentWorktreeIdSchema.parse('worktree_00000000-0000-4000-8000-000000000002'),
  sessionId: 'fixture-session-two',
  title: 'Refactor billing',
  branch: 'feature/billing',
  repository: 'kilo-org/cloud',
  prNumber: null,
  updatedAt: '2026-01-02T00:00:00.000Z',
};

const READY_SOURCE: StackedWorkspaceSourceSummary = {
  worktreeId: CANDIDATE_ONE.worktreeId,
  repository: 'kilo-org/cloud',
  platform: 'github',
  branch: 'feature/checkout',
  prNumber: 42,
  basePushed: true,
  githubIntegrationId: null,
};

const MODEL_OPTIONS: ModelOption[] = [
  { id: 'fixture/model', name: 'Fixture Model', variants: [], isPreferred: false },
];

const READY_REPOSITORY: NewSessionRepository = {
  platform: 'github',
  fullName: 'kilo-org/cloud',
  isPrivate: true,
};

const READY_GROUPS: RepositoryGroup[] = [
  { key: 'github', status: 'repos', repositories: [READY_REPOSITORY] },
];

const INSTANCE: InstancePickerInstance = {
  connectionId: 'fixture-remote-instance',
  name: 'fixture-laptop',
  projectName: 'fixture-project',
  version: 'fixture',
  kind: 'cli',
  startedAt: null,
  gitBranch: null,
};

const noop = (): void => undefined;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? DEFAULT_STATE;
}

function fixtureSelection(active: FixtureState): StackedWorkspaceSelectionState {
  if (active === 'loading') {
    return { status: 'loading', candidate: CANDIDATE_ONE };
  }
  if (active === 'ready' || active === 'sheet-happy') {
    return { status: 'ready', candidate: CANDIDATE_ONE, source: READY_SOURCE };
  }
  if (active === 'error') {
    return { status: 'error', candidate: CANDIDATE_ONE, reason: 'refused', message: null };
  }
  return { status: 'idle' };
}

function SheetFixture({
  active,
  onClose,
  onSelect,
}: {
  active: FixtureState;
  onClose: () => void;
  onSelect: (candidate: StackedWorkspaceCandidate) => void;
}): ReactNode {
  const isLoading = active === 'sheet-loading';
  const isError = active === 'sheet-error';
  const candidates =
    active === 'sheet-happy' ? [CANDIDATE_ONE, CANDIDATE_TWO] : ([] as StackedWorkspaceCandidate[]);
  return (
    <StackedWorkspaceSheet
      visible={active.startsWith('sheet-')}
      onClose={onClose}
      candidates={candidates}
      selectedWorktreeId={active === 'sheet-happy' ? CANDIDATE_ONE.worktreeId : null}
      isLoading={isLoading}
      isError={isError}
      isFetching={false}
      onRetry={noop}
      onSelect={onSelect}
    />
  );
}

/**
 * Development-only renderer for the new-session stacked-workspace picker:
 * row states (`idle`, `loading`, `ready`, `error`) and sheet states
 * (`sheet-loading`, `sheet-empty`, `sheet-error`, `sheet-happy`) without a
 * backend.
 */
export function StackedWorkspaceFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const voiceInputSettlerRef = useRef<(() => Promise<boolean>) | null>(null);
  const active = normalizeState(state);
  const selection = fixtureSelection(active);
  const sheetOpen = active.startsWith('sheet-');
  const ready = selection.status === 'ready';
  const blocked = stackedWorkspaceBlocksStart(selection);
  let startBlockedReason: string | null = null;
  if (selection.status === 'loading') {
    startBlockedReason = t('agentChat.newSession.stackedWorkspaceChecking');
  } else if (selection.status === 'error') {
    startBlockedReason = t('agentChat.newSession.stackedWorkspaceBlockedToStart');
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.newSession')} />
      <NewSessionConfigureForm
        attachments={[]}
        attachmentMax={0}
        isCreating={false}
        isModelsError={false}
        isLoadingModels={false}
        mode="code"
        model="fixture/model"
        variant=""
        modelOptions={MODEL_OPTIONS}
        initialPrompt="Ship the CSV export"
        onChangeText={noop}
        onModeChange={noop}
        onModelSelect={noop}
        onAddAttachment={noop}
        onRemoveAttachment={noop}
        onRetryAttachment={noop}
        onMoveAttachment={noop}
        onReorderAttachments={noop}
        onRefetchModels={noop}
        onPrefillAttachments={() => Promise.resolve()}
        shareId={undefined}
        voiceInputSettlerRef={voiceInputSettlerRef}
        showRunOnSelector
        runOnInstance={null}
        instanceList={[INSTANCE]}
        isLoadingInstances={false}
        isFetchingInstances={false}
        onRefreshInstances={noop}
        onChangeRunOnInstance={noop}
        pendingComputer={false}
        showInstanceDisconnectedNote={false}
        folderPath=""
        onChangeFolderPath={noop}
        isCloneEntry={false}
        autoFocusPrompt={false}
        groups={ready ? READY_GROUPS : []}
        isRetrying={false}
        repositoryRegionSettled
        onChangeRepo={noop}
        onConnectProvider={noop}
        onRefreshRepos={noop}
        repositories={ready ? [READY_REPOSITORY] : []}
        recents={[]}
        selectedRepo={ready ? 'github:kilo-org/cloud' : ''}
        organizationId={undefined}
        profile={null}
        isProfileLoading={false}
        isProfileError={false}
        profileOverrideNeedsAttention={false}
        onRetryProfile={noop}
        onOpenProfilePicker={noop}
        selectedProfileId={null}
        onSelectProfile={noop}
        manualVars={[]}
        manualCommands={[]}
        onManualVarsChange={noop}
        onManualCommandsChange={noop}
        stackedWorkspace={{
          state: selection,
          onOpenPicker: noop,
          onRemove: noop,
        }}
        autoCommit={false}
        onAutoCommitChange={noop}
        isSpawningRemote={false}
        isStartDisabled={blocked}
        startBlockedReason={startBlockedReason}
        onStartSession={noop}
      />
      {sheetOpen ? <SheetFixture active={active} onClose={noop} onSelect={noop} /> : null}
    </View>
  );
}
