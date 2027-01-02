import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { isFreeOrByokModel } from '@kilocode/app-shared/cloud-agent';

import { NewSessionConfigureForm } from '@/components/agents/new-session-configure-form';
import { ScreenHeader } from '@/components/screen-header';
import { type ModelOption } from '@/lib/hooks/use-available-models';
import { type InstancePickerInstance } from '@/lib/picker-bridge';
import {
  resolveNewSessionEligibility,
  resolveNewSessionModelBlock,
} from '@/lib/new-session-eligibility';

const STATES = ['limited', 'limited-free', 'eligible', 'remote'] as const;
type FixtureState = (typeof STATES)[number];

const DEFAULT_STATE: FixtureState = 'limited';

const INSTANCE: InstancePickerInstance = {
  connectionId: 'fixture-remote-instance',
  name: 'fixture-laptop',
  projectName: 'fixture-project',
  version: 'fixture',
  kind: 'cli',
  startedAt: null,
  gitBranch: null,
};

const MODEL_OPTIONS: ModelOption[] = [
  {
    id: 'fixture/paid',
    name: 'Fixture Paid Model',
    variants: [],
    isPreferred: true,
    isFree: false,
    hasUserByokAvailable: false,
  },
  {
    id: 'fixture/free',
    name: 'Fixture Free Model',
    variants: [],
    isPreferred: false,
    isFree: true,
  },
  {
    id: 'fixture/byok',
    name: 'Fixture BYOK Model',
    variants: [],
    isPreferred: false,
    hasUserByokAvailable: true,
  },
];

const BALANCE_BY_STATE = {
  limited: 0.25,
  'limited-free': 0.25,
  eligible: 5,
  remote: 0.25,
} satisfies Record<FixtureState, number>;

const MODEL_BY_STATE = {
  limited: 'fixture/paid',
  'limited-free': 'fixture/free',
  eligible: 'fixture/paid',
  remote: 'fixture/paid',
} satisfies Record<FixtureState, string>;

const noop = (): void => undefined;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? DEFAULT_STATE;
}

/**
 * Development-only renderer for the new-session eligibility states. Each
 * design-gate link selects one still state (`limited`, `limited-free`,
 * `eligible`, `remote`) without touching a backend.
 */
export function NewSessionEligibilityFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const voiceInputSettlerRef = useRef<(() => Promise<boolean>) | null>(null);
  const fixtureState = normalizeState(state);
  const isRemote = fixtureState === 'remote';
  const displayModel = MODEL_BY_STATE[fixtureState];
  const eligibility = resolveNewSessionEligibility({
    isRemoteTarget: isRemote,
    isLoading: false,
    isError: false,
    balance: BALANCE_BY_STATE[fixtureState],
  });
  const modelBlock = resolveNewSessionModelBlock({
    eligibility,
    isRemoteTarget: isRemote,
    catalogLoaded: true,
    displayModel,
    catalog: MODEL_OPTIONS,
    isPinnedAgentModel: false,
  });
  const modelOptions =
    eligibility.status === 'limited'
      ? MODEL_OPTIONS.filter(option => isFreeOrByokModel(option))
      : MODEL_OPTIONS;
  let startBlockedReason: string | null = null;
  if (modelBlock === 'selection') {
    startBlockedReason = t('agentChat.newSession.limitedAccessModelBlocked');
  } else if (modelBlock === 'pinned') {
    startBlockedReason = t('agentChat.newSession.limitedAccessPinnedModelBlocked');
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
        model={displayModel}
        variant=""
        modelOptions={modelOptions}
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
        runOnInstance={isRemote ? INSTANCE : null}
        instanceList={isRemote ? [INSTANCE] : []}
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
        isStartDisabled={modelBlock !== null}
        startBlockedReason={startBlockedReason}
        onStartSession={noop}
        eligibilityNotice={
          eligibility.status === 'limited' && eligibility.balance !== null
            ? {
                balance: eligibility.balance,
                minimumBalance: eligibility.minimumBalanceDollars,
                onAddCredits: noop,
              }
            : null
        }
      />
    </View>
  );
}
