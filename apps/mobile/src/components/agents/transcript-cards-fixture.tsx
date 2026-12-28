/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import {
  parseWorktreeReviewMessage,
  serializeWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { CommitCard } from './commit-card';
import { RUNTIME_CONTINUATION_PROMPTS, type RuntimeContinuation } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';
import { WorktreeReviewMessageCard } from './worktree-review-message-card';

const FIXTURE_STATES = ['review', 'continuation', 'commit'] as const;

export type TranscriptCardsFixtureState = (typeof FIXTURE_STATES)[number];

export function isTranscriptCardsFixtureState(
  value: string | undefined
): value is TranscriptCardsFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const REVIEW_CAPTURE: WorktreeReviewCapture = {
  userId: '00000000-0000-4000-8000-000000000001',
  organizationId: undefined,
  workspaceScope: 'worktree:transcript-cards-fixture',
  sourceCloudAgentSessionId: '00000000-0000-4000-8000-000000000002',
  revision: 1,
  capturedAt: '2026-12-01T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

const REVIEW_COMMENTS: readonly WorktreeReviewComment[] = [
  {
    id: 'fixture-review-comment-1',
    anchor: {
      capture: REVIEW_CAPTURE,
      path: 'src/app.ts',
      range: { side: 'additions', startLine: 2, endLine: 2 },
      quote: {
        source: 'saved-patch',
        lines: [{ lineNumber: 2, kind: 'addition', text: 'const b = 3;\n' }],
      },
    },
    text: 'Keep this branch guarded.',
  },
  {
    id: 'fixture-review-comment-2',
    anchor: {
      capture: REVIEW_CAPTURE,
      path: 'src/feature.ts',
      range: { side: 'additions', startLine: 3, endLine: 3 },
      quote: {
        source: 'saved-patch',
        lines: [{ lineNumber: 3, kind: 'addition', text: 'const feature = true;\n' }],
      },
    },
    text: 'Reuse the existing helper here.',
  },
];

const SERIALIZED_REVIEW = serializeWorktreeReview(REVIEW_COMMENTS, {
  overall: 'Tighten the edge handling and reuse the shared helper.',
});
if (!SERIALIZED_REVIEW.ok) {
  throw new Error(SERIALIZED_REVIEW.error);
}
const PARSED_REVIEW = (() => {
  const parsed = parseWorktreeReviewMessage(SERIALIZED_REVIEW.value);
  if (parsed === null) {
    throw new Error('Fixture review message did not parse.');
  }
  return parsed;
})();

const CONTINUATION: RuntimeContinuation = {
  reason: 'interrupted',
  text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
};

const COMMIT: SessionCommit = {
  repository: 'fixture/repository',
  commitHash: '0123456789abcdef0123456789abcdef01234567',
  commitMessage: 'Tighten edge handling\n\nReuse the shared helper and guard the new branch.',
  userMessageId: '00000000-0000-4000-8000-000000000010',
  messageId: '00000000-0000-4000-8000-000000000011',
  committedAt: '2026-12-01T10:05:00.000Z',
  pushStatus: 'failed',
  commitMessageTruncated: true,
};

/**
 * Development-only presentation for the worktree review, runtime continuation
 * and auto-commit transcript cards. The design gate opens each state through
 * `kiloapp:///dev/transcript-cards-fixture/<state>` without a backend.
 */
export function TranscriptCardsFixture({
  state,
}: Readonly<{ state: TranscriptCardsFixtureState }>) {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.session.transcriptAccessibility')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {state === 'review' ? <WorktreeReviewMessageCard review={PARSED_REVIEW} /> : null}
        {state === 'continuation' ? <RuntimeContinuationCard continuation={CONTINUATION} /> : null}
        {state === 'commit' ? <CommitCard commit={COMMIT} /> : null}
      </DetailScreenScrollView>
    </View>
  );
}
