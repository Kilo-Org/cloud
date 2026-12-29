/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { commitKey } from './session-commit-format';
import { SessionCommitDetailsSheet } from './session-commit-details-sheet';
import { SessionCommitRow } from './session-commit-row';

const FIXTURE_STATES = ['rows', 'details', 'details-truncated'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function normalizeState(state: string | undefined): FixtureState {
  return FIXTURE_STATES.find(candidate => candidate === state) ?? 'rows';
}

const DETAILS_COMMIT: SessionCommit = {
  repository: 'Kilo-Org/kilocode',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  commitMessage:
    'Add anchored session commit details\r\n\r\nRender commit rows after their triggering messages.\r\nOpen a sheet with the message body and copyable hash.\r\n\r\nShow push status for every completed run.',
  userMessageId: 'msg-fixture-user',
  messageId: 'msg-fixture-assistant',
  committedAt: '2026-12-18T10:04:00.000Z',
  pushStatus: 'pushed',
};

const TRUNCATED_COMMIT: SessionCommit = {
  ...DETAILS_COMMIT,
  commitHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  commitMessage:
    'Add anchored session commit details\n\nThis long commit message was truncated by the server after a detailed explanation of the change.',
  commitMessageTruncated: true,
  pushStatus: 'failed',
};

const EMPTY_SUBJECT_COMMIT: SessionCommit = {
  ...DETAILS_COMMIT,
  repository: undefined,
  commitHash: 'fedcba9876543210fedcba9876543210fedcba98',
  commitMessage: '',
  pushStatus: 'not_attempted',
};

const COMMITS: readonly SessionCommit[] = [DETAILS_COMMIT, TRUNCATED_COMMIT, EMPTY_SUBJECT_COMMIT];

/** Development-only presentation for anchored session commit rows and details. */
export function SessionCommitFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  let initialCommit: SessionCommit | null = null;
  if (active === 'details') {
    initialCommit = DETAILS_COMMIT;
  } else if (active === 'details-truncated') {
    initialCommit = TRUNCATED_COMMIT;
  }
  const [selectedKey, setSelectedKey] = useState<string | null>(
    initialCommit === null ? null : commitKey(initialCommit)
  );
  const selectedCommit =
    selectedKey === null
      ? null
      : (COMMITS.find(commit => commitKey(commit) === selectedKey) ?? null);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.commit.historyTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-1">
          {COMMITS.map(commit => (
            <SessionCommitRow
              key={commitKey(commit)}
              commit={commit}
              onPress={() => {
                setSelectedKey(commitKey(commit));
              }}
            />
          ))}
        </View>
      </DetailScreenScrollView>
      <SessionCommitDetailsSheet
        visible={selectedCommit !== null}
        commit={selectedCommit}
        onClose={() => {
          setSelectedKey(null);
        }}
      />
    </View>
  );
}
