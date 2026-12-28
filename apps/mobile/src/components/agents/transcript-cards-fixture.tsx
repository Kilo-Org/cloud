/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { type SessionCommit } from '@kilocode/cloud-agent-sdk';
import {
  createWorktreeReviewAnchorFromPatch,
  type ParsedWorktreeReview,
  serializeWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { CommitCard } from './commit-card';
import { RUNTIME_CONTINUATION_PROMPTS, type RuntimeContinuation } from './runtime-continuation';
import { RuntimeContinuationCard } from './runtime-continuation-card';
import { parseWorktreeReviewMessage } from './worktree-review-message-model';
import { WorktreeReviewMessageCard } from './worktree-review-message-card';

const FIXTURE_STATES = ['review', 'commit', 'continuation'] as const;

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
  revision: 1,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1,3 +1,4 @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  ' const d = 5;',
  '',
].join('\n');

function buildComment(id: string, lineNumber: number, text: string): WorktreeReviewComment {
  const anchored = createWorktreeReviewAnchorFromPatch({
    capture: CAPTURE,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.value, text };
}

function buildFixtureReview(): ParsedWorktreeReview {
  const serialized = serializeWorktreeReview(
    [
      buildComment('fixture-comment-one', 2, 'Keep this branch guarded.'),
      buildComment('fixture-comment-two', 3, 'Use the shared helper here.'),
    ],
    { overall: 'Please tighten this change before merging.' }
  );
  if (!serialized.ok) {
    throw new Error(serialized.error);
  }
  const parsed = parseWorktreeReviewMessage(serialized.value);
  if (!parsed) {
    throw new Error('Fixture review did not parse.');
  }
  return parsed;
}

const REVIEW = buildFixtureReview();

const COMMIT: SessionCommit = {
  repository: 'acme/fixture',
  commitHash: 'a'.repeat(40),
  commitMessage:
    'Fix transcript card rendering\n\nShow commit outcomes after the assistant turn.\n\nKeep the detail sheet read-only.',
  userMessageId: 'msg-fixture-user',
  messageId: 'msg-fixture-assistant',
  committedAt: '2026-11-12T10:00:00.000Z',
  pushStatus: 'not_attempted',
};

const CONTINUATION: RuntimeContinuation = {
  reason: 'interrupted',
  text: RUNTIME_CONTINUATION_PROMPTS.interrupted,
};

/**
 * Development-only presentation for the transcript cards: worktree review
 * feedback, auto-commit outcomes, and runtime continuations. The design gate
 * opens each state through `kiloapp:///dev/transcript-cards-fixture/<state>`.
 */
export function TranscriptCardsFixture({
  state,
}: Readonly<{ state: TranscriptCardsFixtureState }>) {
  const { t } = useTranslation();
  const titles = {
    review: t('agentChat.worktreeReviewMessage.title'),
    commit: t('agentChat.commitCard.detailsTitle', { hash: COMMIT.commitHash.slice(0, 7) }),
    continuation: t('agentChat.runtimeContinuation.title'),
  } satisfies Record<TranscriptCardsFixtureState, string>;
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={titles[state]} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {state === 'review' ? <WorktreeReviewMessageCard review={REVIEW} /> : null}
        {state === 'commit' ? <CommitCard commit={COMMIT} /> : null}
        {state === 'continuation' ? <RuntimeContinuationCard continuation={CONTINUATION} /> : null}
      </DetailScreenScrollView>
    </View>
  );
}
