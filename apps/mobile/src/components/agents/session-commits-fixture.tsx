/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useState } from 'react';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';

import { CommitDetailsSheet } from './commit-details-sheet';
import { CommitRow } from './commit-row';

export type SessionCommitsFixtureState =
  | 'inline'
  | 'sheet'
  | 'sheet-not-pushed'
  | 'sheet-empty-message';

const FIXTURE_STATES: readonly SessionCommitsFixtureState[] = [
  'inline',
  'sheet',
  'sheet-not-pushed',
  'sheet-empty-message',
];

export function isSessionCommitsFixtureState(
  value: string | undefined
): value is SessionCommitsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const COMMIT: SessionCommit = {
  repository: 'acme/widgets',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  commitMessage:
    'Render inline session commits\n\nAnchor commits to their message turns.\n\nKeep the details sheet readable.',
  userMessageId: 'fixture-user-message',
  messageId: 'fixture-assistant-message',
  committedAt: '2026-12-18T10:02:00.000Z',
  pushStatus: 'pushed',
};

const NOT_PUSHED_COMMIT: SessionCommit = {
  ...COMMIT,
  commitHash: 'fedcba9876543210fedcba9876543210fedcba98',
  commitMessage: 'Keep unpushed commits visible\n\nThis commit failed to push.',
  pushStatus: 'failed',
};

const EMPTY_MESSAGE_COMMIT: SessionCommit = {
  ...COMMIT,
  commitHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  commitMessage: '',
  pushStatus: 'not_attempted',
};

function sheetCommitFor(state: SessionCommitsFixtureState): SessionCommit {
  switch (state) {
    case 'sheet-not-pushed': {
      return NOT_PUSHED_COMMIT;
    }
    case 'sheet-empty-message': {
      return EMPTY_MESSAGE_COMMIT;
    }
    case 'inline':
    case 'sheet': {
      return COMMIT;
    }
    default: {
      return COMMIT;
    }
  }
}

/**
 * Development-only renderer for the session commit row and details sheet states
 * (`inline`, `sheet`, `sheet-not-pushed`, `sheet-empty-message`). Each design-gate
 * link opens one fixed state without a backend or a live session.
 */
export function SessionCommitsFixture({ state }: Readonly<{ state: SessionCommitsFixtureState }>) {
  const [selectedCommit, setSelectedCommit] = useState<SessionCommit | null>(
    state === 'inline' ? null : sheetCommitFor(state)
  );

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Session commits" />
      <View className="gap-2 pt-4">
        <CommitRow commit={COMMIT} onPress={setSelectedCommit} />
        <CommitRow commit={NOT_PUSHED_COMMIT} onPress={setSelectedCommit} />
        <CommitRow commit={EMPTY_MESSAGE_COMMIT} onPress={setSelectedCommit} />
      </View>
      <CommitDetailsSheet
        visible={selectedCommit !== null}
        commit={selectedCommit}
        onClose={() => {
          setSelectedCommit(null);
        }}
      />
    </View>
  );
}
