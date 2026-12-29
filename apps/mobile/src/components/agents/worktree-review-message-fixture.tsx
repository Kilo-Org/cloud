/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture data does not ship. */
import {
  type ParsedWorktreeReview,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { Bubble } from '@/components/ui/bubble';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { WorktreeReviewMessageCard } from './worktree-review-message-card';

const FIXTURE_STATES = ['card', 'sheet', 'no-overall'] as const;

export type WorktreeReviewMessageFixtureState = (typeof FIXTURE_STATES)[number];

export function isWorktreeReviewMessageFixtureState(
  value: string | undefined
): value is WorktreeReviewMessageFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const CAPTURE: WorktreeReviewCapture = {
  userId: 'fixture-user',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: '00000000-0000-4000-8000-000000000001',
  revision: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
};

function comment(
  id: string,
  path: string,
  { startLine, endLine, text }: { startLine: number; endLine: number; text: string }
): WorktreeReviewComment {
  return {
    id,
    anchor: {
      capture: CAPTURE,
      path,
      range: { side: 'additions', startLine, endLine },
      quote: {
        source: 'saved-patch',
        lines: Array.from({ length: endLine - startLine + 1 }, (_, index) => ({
          lineNumber: startLine + index,
          kind: 'addition' as const,
          text:
            index === endLine - startLine
              ? 'const value = await loadValue();'
              : 'const value = await loadValue();\n',
        })),
      },
    },
    text,
  };
}

const REVIEW: ParsedWorktreeReview = {
  overall: 'Keep the request path small and clear.',
  comments: [
    comment('fixture-comment-one', 'src/components/agents/worktree-review-message-card.tsx', {
      startLine: 42,
      endLine: 42,
      text: 'Please keep this branch guarded.',
    }),
    comment('fixture-comment-two', 'src/components/agents/worktree-review-message-card.tsx', {
      startLine: 80,
      endLine: 84,
      text: 'Factor this repeated range formatting into one helper.',
    }),
    comment('fixture-comment-three', 'apps/mobile/src/components/agents/message-bubble.tsx', {
      startLine: 210,
      endLine: 210,
      text: 'Parse the review message once and pass the parsed review through.',
    }),
  ],
};

const NO_OVERALL_REVIEW: ParsedWorktreeReview = {
  overall: undefined,
  comments: REVIEW.comments,
};

/**
 * Development-only presentation for the worktree review feedback card. The
 * design gate opens the collapsed card, its open summary sheet, and the sheet
 * without an overall comment through
 * `kiloapp:///dev/worktree-review-message-fixture/<state>`.
 */
export function WorktreeReviewMessageFixture({
  state,
}: Readonly<{ state: WorktreeReviewMessageFixtureState }>) {
  const { t } = useTranslation();
  const review = state === 'no-overall' ? NO_OVERALL_REVIEW : REVIEW;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.worktreeReviewMessage.cardTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="items-end">
          <Bubble side="user">
            <WorktreeReviewMessageCard review={review} initialOpen={state !== 'card'} />
          </Bubble>
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
