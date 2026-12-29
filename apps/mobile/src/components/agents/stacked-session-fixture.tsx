import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { NewSessionConfigureForm } from '@/components/agents/new-session-configure-form';
import { ScreenHeader } from '@/components/screen-header';
import { type ModelOption } from '@/lib/hooks/use-available-models';

const STATES = ['loading', 'happy', 'unpushed', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const DEFAULT_STATE: FixtureState = 'happy';

const MODEL_OPTIONS: ModelOption[] = [
  { id: 'fixture/model', name: 'Fixture Model', variants: [], isPreferred: false },
];

const STACKED_REPOSITORY = 'parent-owner/parent-repo';
const STACKED_BRANCH = 'feat/parent';

const noop = (): void => undefined;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? DEFAULT_STATE;
}

function statusForState(fixtureState: FixtureState): 'ready' | 'loading' | 'unpushed' | 'error' {
  if (fixtureState === 'happy') {
    return 'ready';
  }
  if (fixtureState === 'loading') {
    return 'loading';
  }
  if (fixtureState === 'unpushed') {
    return 'unpushed';
  }
  return 'error';
}

/**
 * Development-only renderer for the stacked-session composer states. Each
 * design-gate link selects one still state (`loading`, `happy`, `unpushed`,
 * `error`) without touching a backend.
 */
export function StackedSessionFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const voiceInputSettlerRef = useRef<(() => Promise<boolean>) | null>(null);
  const fixtureState = normalizeState(state);
  const status = statusForState(fixtureState);
  const errorMessage =
    fixtureState === 'error' ? t('agentChat.newSession.stackedPreflightError') : null;
  const startBlockedReason: string | null = null;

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
        showRunOnSelector={false}
        runOnInstance={null}
        instanceList={[]}
        isLoadingInstances={false}
        isFetchingInstances={false}
        onRefreshInstances={noop}
        onChangeRunOnInstance={noop}
        showInstanceDisconnectedNote={false}
        folderPath=""
        onChangeFolderPath={noop}
        isCloneEntry={false}
        autoFocusPrompt={false}
        groups={[]}
        isRetrying={false}
        repositoryRegionSettled
        onChangeRepo={noop}
        onConnectProvider={noop}
        onRefreshRepos={noop}
        repositories={[]}
        recents={[]}
        selectedRepo=""
        organizationId={undefined}
        stackedRepository={{
          repository: STACKED_REPOSITORY,
          branch: STACKED_BRANCH,
          prNumber: 42,
          status,
          errorMessage,
          onRetry: noop,
          onRemove: noop,
        }}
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
        autoCommit={false}
        onAutoCommitChange={noop}
        isSpawningRemote={false}
        isStartDisabled={fixtureState !== 'happy'}
        startBlockedReason={startBlockedReason}
        onStartSession={noop}
      />
    </View>
  );
}
