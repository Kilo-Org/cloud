/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { StackedWorkspacePicker } from '@/components/agents/stacked-workspace-picker';
import {
  resolveStackedWorkspacePreflight,
  type StackedWorkspaceCandidate,
  type StackedWorkspaceSource,
} from '@/components/agents/stacked-workspace-state';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const STATES = ['loading', 'empty', 'happy', 'error', 'retryable', 'not-pushed'] as const;
type FixtureState = (typeof STATES)[number];

const WORKTREE_ONE = 'worktree_00000000-0000-4000-8000-000000000001';
const WORKTREE_TWO = 'worktree_00000000-0000-4000-8000-000000000002';

const CANDIDATE: StackedWorkspaceCandidate = {
  worktreeId: WORKTREE_ONE,
  repository: 'acme/kilo-mobile',
  branch: 'feat/stack-base',
  title: 'Improve mobile session setup',
  prNumber: 42,
};

const SECOND_CANDIDATE: StackedWorkspaceCandidate = {
  worktreeId: WORKTREE_TWO,
  repository: 'acme/kilo-mobile',
  branch: 'fix/session-retry',
  title: 'Fix session retry handling',
  prNumber: null,
};

const SOURCE: StackedWorkspaceSource = {
  worktreeId: WORKTREE_ONE,
  repository: 'acme/kilo-mobile',
  gitUrl: 'https://github.com/acme/kilo-mobile.git',
  platform: 'github',
  branch: 'feat/stack-base',
  prNumber: 42,
  basePushed: true,
  githubIntegrationId: null,
  providerInput: {
    githubRepo: 'acme/kilo-mobile',
    githubIntegrationId: null,
  },
};

const IP_ALLOW_LIST_MESSAGE =
  'The GitHub organization IP allow list blocks Kilo from reading this workspace. Ask a GitHub organization administrator to review the allow list.';

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function StackedWorkspaceFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const target = active === 'empty' ? null : CANDIDATE;
  let fixtureSource: StackedWorkspaceSource | null = null;
  if (active === 'happy') {
    fixtureSource = SOURCE;
  } else if (active === 'not-pushed') {
    fixtureSource = { ...SOURCE, basePushed: false };
  }
  const preflight = resolveStackedWorkspacePreflight({
    target,
    parsedWorktreeId: target?.worktreeId ?? null,
    source: fixtureSource,
    isLoading: active === 'loading',
    isError: active === 'error' || active === 'retryable',
    retryableError: active === 'retryable',
    ipAllowListMessage: active === 'error' ? IP_ALLOW_LIST_MESSAGE : null,
    refusalMessage: null,
    messages: {
      unavailable: t('agentChat.newSession.stackUnavailable'),
      unsupported: t('agentChat.newSession.stackUnsupported'),
      retryable: t('agentChat.newSession.stackRetryable'),
      baseNotPushed: branch => t('agentChat.newSession.stackBaseNotPushed', { branch }),
    },
  });

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.newSession')} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <StackedWorkspacePicker
          candidates={active === 'happy' ? [CANDIDATE, SECOND_CANDIDATE] : []}
          isLoadingCandidates={false}
          isCandidatesError={false}
          onRetryCandidates={() => undefined}
          preflight={preflight}
          onSelect={() => undefined}
          onRemove={() => undefined}
          onRetryPreflight={() => undefined}
          initialOpen={active === 'empty'}
        />
      </ScrollView>
    </View>
  );
}

export default function StackedWorkspaceFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <StackedWorkspaceFixture key={state ?? 'happy'} state={state} />;
}
