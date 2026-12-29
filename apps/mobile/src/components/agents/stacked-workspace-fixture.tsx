/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { StackedWorkspaceChip } from './stacked-workspace-chip';
import {
  type StackedWorkspaceSource,
  type StackedWorkspaceState,
  type StackedWorkspaceTarget,
} from './stacked-workspace-state';

const STATES = ['loading', 'ready', 'error', 'refused', 'ip-allow-list'] as const;
type FixtureState = (typeof STATES)[number];

const TARGET: StackedWorkspaceTarget = {
  worktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
  branch: 'feature/stacked-workspace',
  repository: 'acme/widgets',
  prNumber: 42,
};

const SOURCE: StackedWorkspaceSource = {
  worktreeId: TARGET.worktreeId,
  repository: TARGET.repository,
  gitUrl: 'https://github.com/acme/widgets',
  platform: 'github',
  branch: TARGET.branch,
  prNumber: TARGET.prNumber,
  basePushed: false,
  githubIntegrationId: null,
  providerInput: { githubRepo: TARGET.repository, githubIntegrationId: null },
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'ready';
}

function fixtureState(active: FixtureState): StackedWorkspaceState {
  if (active === 'loading') {
    return { kind: 'loading', target: TARGET };
  }
  if (active === 'ready') {
    return { kind: 'ready', target: TARGET, source: SOURCE };
  }
  if (active === 'error') {
    return { kind: 'error', target: TARGET };
  }
  if (active === 'refused') {
    return {
      kind: 'refused',
      target: TARGET,
      message: 'That workspace is no longer available to stack on.',
    };
  }
  return {
    kind: 'ip-allow-list',
    target: TARGET,
    message: 'GitHub refused access because of the organization IP allow list.',
  };
}

/** Development-only renderer for the stacked workspace chip states. */
export function StackedWorkspaceFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.stackedWorkspace.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <StackedWorkspaceChip
          state={fixtureState(active)}
          onRetry={() => undefined}
          onRemove={() => undefined}
        />
      </DetailScreenScrollView>
    </View>
  );
}
