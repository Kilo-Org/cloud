/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type ParsedWorktreeReview,
  type WorktreeReviewCapture,
} from '@kilocode/app-shared/worktree-review';
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';

import { CommitCard } from './commit-card';
import { RuntimeContinuationCard } from './runtime-continuation-card';
import { RUNTIME_CONTINUATION_PROMPTS } from './runtime-continuation';
import { WorktreeReviewMessageCard } from './worktree-review-message-card';

const FIXTURE_STATES = ['all', 'review', 'continuation', 'commit'] as const;

export type TranscriptCardsFixtureState = (typeof FIXTURE_STATES)[number];

export function isTranscriptCardsFixtureState(
  value: string | undefined
): value is TranscriptCardsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const CAPTURE: WorktreeReviewCapture = {
  userId: 'fixture-user',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: 'workspace_fixture',
  revision: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

const REVIEW: ParsedWorktreeReview = {
  overall: 'Please address both comments before merging.',
  comments: [
    {
      id: 'fixture-comment-one',
      anchor: {
        capture: CAPTURE,
        path: 'src/app.ts',
        range: { side: 'additions', startLine: 2, endLine: 3 },
        quote: {
          source: 'saved-patch',
          lines: [
            { lineNumber: 2, kind: 'addition', text: 'const b = 3;\n' },
            { lineNumber: 3, kind: 'addition', text: 'const c = 4;\n' },
          ],
        },
      },
      text: 'Use the shared helper here.',
    },
    {
      id: 'fixture-comment-two',
      anchor: {
        capture: CAPTURE,
        path: 'src/app.ts',
        range: { side: 'additions', startLine: 3, endLine: 3 },
        quote: {
          source: 'saved-patch',
          lines: [{ lineNumber: 3, kind: 'addition', text: 'const c = 4;\n' }],
        },
      },
      text: 'Name this constant after the domain concept.',
    },
  ],
};

const COMMIT: SessionCommit = {
  repository: 'kilo-org/kilocode',
  commitHash: 'a'.repeat(40),
  commitMessage: 'Fix transcript card rendering\n\nAdds the review feedback and commit cards.',
  userMessageId: '00000000-0000-4000-8000-000000000001',
  messageId: '00000000-0000-4000-8000-000000000002',
  committedAt: '2026-11-12T10:00:00.000Z',
  pushStatus: 'not_attempted',
};

/**
 * Development-only presentation for the review feedback, runtime continuation
 * and auto-commit transcript cards. The design gate opens them through
 * `kiloapp:///dev/transcript-cards-fixture/<state>` without a backend.
 */
export function TranscriptCardsFixture({
  state = 'all',
}: Readonly<{ state?: TranscriptCardsFixtureState }>) {
  const { t } = useTranslation();
  const showReview = state === 'all' || state === 'review';
  const showContinuation = state === 'all' || state === 'continuation';
  const showCommit = state === 'all' || state === 'commit';

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.transcriptCards.fixtureTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {showReview ? <WorktreeReviewMessageCard review={REVIEW} /> : null}
        {showContinuation ? (
          <RuntimeContinuationCard
            continuation={{
              reason: 'interrupted',
              text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
            }}
          />
        ) : null}
        {showCommit ? <CommitCard commit={COMMIT} /> : null}
      </DetailScreenScrollView>
    </View>
  );
}
