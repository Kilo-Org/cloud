/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import {
  sessionChangesAnchorForLine,
  type SessionChangesCommentStatus,
  type SessionChangesDestination,
  type SessionChangesDraft,
  type SessionChangesReviewDestinationPicker,
} from '@/lib/session-changes-review';
import {
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

export type SessionChangesReviewFixtureState =
  | 'happy'
  | 'verifying'
  | 'unapplied'
  | 'unverified'
  | 'destinations-loading'
  | 'destinations-empty'
  | 'destinations-error'
  | 'destinations-happy';

const FIXTURE_STATES = [
  'happy',
  'verifying',
  'unapplied',
  'unverified',
  'destinations-loading',
  'destinations-empty',
  'destinations-error',
  'destinations-happy',
] as const;

export function isSessionChangesReviewFixtureState(
  value: string | undefined
): value is SessionChangesReviewFixtureState {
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
  const anchored = sessionChangesAnchorForLine({
    capture: CAPTURE,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.anchor, text };
}

const COMMENTS: readonly [WorktreeReviewComment, WorktreeReviewComment] = [
  buildComment('fixture-comment-one', 2, 'Keep this branch guarded.'),
  buildComment('fixture-comment-two', 3, 'Use the shared helper here.'),
];

const DRAFT: SessionChangesDraft = { comments: [...COMMENTS] };

const CURRENT_DESTINATION: SessionChangesDestination = {
  sessionId: 'fixture-session-current',
  cloudAgentSessionId: 'workspace_fixture',
  title: 'Current chat',
};

const OTHER_DESTINATION: SessionChangesDestination = {
  sessionId: 'fixture-session-other',
  cloudAgentSessionId: 'workspace_fixture_other',
  title: 'Other chat in this worktree',
};

function destinationPickerFor(
  state: SessionChangesReviewFixtureState
): SessionChangesReviewDestinationPicker {
  const isLoading = state === 'destinations-loading';
  const isError = state === 'destinations-error';
  const isEmpty = state === 'destinations-empty';
  return {
    selected: CURRENT_DESTINATION,
    options: isLoading || isError || isEmpty ? [] : [CURRENT_DESTINATION, OTHER_DESTINATION],
    currentSessionId: CURRENT_DESTINATION.sessionId,
    isLoading,
    isError,
    hasNextPage: false,
    isFetchingNextPage: false,
    locked: false,
    onSelect: () => undefined,
    onRetry: () => undefined,
    onLoadMore: () => undefined,
  };
}

function statusesFor(
  state: SessionChangesReviewFixtureState
): ReadonlyMap<string, SessionChangesCommentStatus> {
  const statuses = new Map<string, SessionChangesCommentStatus>();
  if (state === 'verifying') {
    statuses.set(COMMENTS[0].id, 'verifying');
    statuses.set(COMMENTS[1].id, 'verifying');
  } else if (state === 'unapplied') {
    statuses.set(COMMENTS[0].id, 'unapplied');
  } else if (state === 'unverified') {
    statuses.set(COMMENTS[0].id, 'unverified');
  }
  return statuses;
}

/**
 * Development-only renderer for the Session Changes review sheet states
 * (`happy`, `verifying`, `unapplied`, `unverified`, `destinations-loading`,
 * `destinations-empty`, `destinations-error`, `destinations-happy`). Each
 * design-gate link opens one fixed state without a backend or a live session.
 */
export function SessionChangesReviewFixture({
  state,
}: Readonly<{ state: SessionChangesReviewFixtureState }>) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(true);
  const [destinationPickerOpen, setDestinationPickerOpen] = useState(
    state.startsWith('destinations-')
  );
  const commentStatuses = useMemo(() => statusesFor(state), [state]);
  const destinationPicker = useMemo(() => destinationPickerFor(state), [state]);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentChat.sessionChanges.reviewTitle', { count: DRAFT.comments.length })}
      />
      <SessionChangesReviewSheet
        visible={visible}
        draft={DRAFT}
        commentStatuses={commentStatuses}
        block={undefined}
        error={undefined}
        sending={false}
        destinationPicker={destinationPicker}
        destinationPickerOpen={destinationPickerOpen}
        onDestinationPickerOpenChange={setDestinationPickerOpen}
        onClose={() => {
          setVisible(false);
        }}
        onSend={() => {
          setVisible(false);
        }}
        onDiscard={() => {
          setVisible(false);
        }}
        onRemoveComment={() => undefined}
        onRetryVerification={() => undefined}
      />
    </View>
  );
}
