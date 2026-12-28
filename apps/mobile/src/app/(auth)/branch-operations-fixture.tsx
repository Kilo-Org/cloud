/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  type BranchConflictResult,
  type BranchOperationsState,
  type BranchOperationsTarget,
  buildBranchConflictInstruction,
} from '@/components/agents/branch-operations-state';
import { SessionBranchOperationsSheetView } from '@/components/agents/session-branch-operations-row';
import { ScreenHeader } from '@/components/screen-header';

const STATES = ['loading', 'empty', 'happy', 'conflict', 'error'] as const;
type FixtureState = (typeof STATES)[number];

const TARGET: BranchOperationsTarget = {
  cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
  worktreeId: 'worktree_00000000-0000-4000-8000-000000000001',
  branch: 'kilo/feature-branch',
  baseBranch: 'main',
  label: 'kilo/feature-branch',
};

const SHA = '0000000000000000000000000000000000000000';

const CONFLICT_RESULT: BranchConflictResult = {
  status: 'conflict',
  operation: 'restack',
  branch: TARGET.branch,
  baseBranch: TARGET.baseBranch,
  baseSha: SHA,
  previousRemoteSha: SHA,
  remoteSha: SHA,
  headSha: SHA,
  files: ['src/app.ts', 'src/components/navigation.tsx'],
  command: 'git rebase origin/main',
  instruction: 'Fixture instruction',
};

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureState(active: FixtureState): BranchOperationsState {
  if (active === 'loading') {
    return { kind: 'loading' };
  }
  if (active === 'empty') {
    return { kind: 'empty' };
  }
  if (active === 'error') {
    return { kind: 'error', target: TARGET, message: null };
  }
  if (active === 'conflict') {
    return {
      kind: 'conflict',
      target: TARGET,
      result: CONFLICT_RESULT,
      instruction: buildBranchConflictInstruction(TARGET, CONFLICT_RESULT),
      messageId: 'msg_fixture_conflict',
      review: { status: 'review' },
    };
  }
  return { kind: 'ready', target: TARGET };
}

export default function BranchOperationsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.branchOperations.title')} />
      <SessionBranchOperationsSheetView
        visible
        state={fixtureState(active)}
        onClose={() => undefined}
        onRestack={() => undefined}
        onRetryLoad={() => undefined}
        onSendConflict={() => undefined}
      />
    </View>
  );
}
