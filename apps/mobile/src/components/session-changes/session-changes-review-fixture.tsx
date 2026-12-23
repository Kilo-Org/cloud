/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its review copy never ships. */
import { View } from 'react-native';

import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import {
  sessionChangesAnchorForLine,
  type SessionChangesDraft,
} from '@/lib/session-changes-review';
import {
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

export type SessionChangesReviewFixtureState = 'happy' | 'verifying' | 'unapplied' | 'unverified';

const FIXTURE_STATES = ['happy', 'verifying', 'unapplied', 'unverified'] as const;

export function isSessionChangesReviewFixtureState(
  value: string | undefined
): value is SessionChangesReviewFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const PATCH = [
  '@@ -10,4 +10,5 @@',
  ' export function greet(name: string) {',
  '-  return "hello " + name;',
  '+  return "hello, " + name;',
  ' }',
  '',
  ' export const version = 1;',
  '',
].join('\n');

const CAPTURE: WorktreeReviewCapture = {
  userId: 'fixture-user',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture-worktree',
  sourceCloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
  revision: 4,
  capturedAt: '2026-11-17T15:52:00.000Z',
  comparison: {
    baseRef: 'main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
};

function fixtureComment(id: string, line: number, text: string): WorktreeReviewComment {
  const anchored = sessionChangesAnchorForLine({
    capture: CAPTURE,
    path: 'src/greet.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber: line },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.anchor, text };
}

const DRAFT: SessionChangesDraft = {
  comments: [
    fixtureComment('comment-one', 11, 'Use a comma after the greeting.'),
    fixtureComment('comment-two', 13, 'Export this constant with a JSDoc note.'),
  ],
};

const EMPTY_IDS: ReadonlySet<string> = new Set();
const noop = () => undefined;

/**
 * Development-only renderer for the Session Changes review sheet in its
 * verifying, unapplied, unverified, and settled states. The design gate opens
 * `kiloapp:///dev/session-changes-review-fixture/<state>` so each state can be
 * measured without a backend.
 */
export function SessionChangesReviewFixture({
  state,
}: Readonly<{ state: SessionChangesReviewFixtureState }>) {
  return (
    <View className="flex-1 bg-background" testID="session-changes-review-fixture">
      <SessionChangesReviewSheet
        visible
        draft={DRAFT}
        verifyingCommentIds={state === 'verifying' ? new Set(['comment-one']) : EMPTY_IDS}
        unappliedCommentIds={state === 'unapplied' ? new Set(['comment-one']) : EMPTY_IDS}
        unverifiedCommentIds={state === 'unverified' ? new Set(['comment-one']) : EMPTY_IDS}
        block={undefined}
        error={undefined}
        sending={false}
        onClose={noop}
        onSend={noop}
        onDiscard={noop}
        onRemoveComment={noop}
        onRetryVerification={noop}
      />
    </View>
  );
}
