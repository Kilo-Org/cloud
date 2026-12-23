/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { View } from 'react-native';

import { SessionChangesReviewSheet } from '@/components/session-changes/session-changes-review-sheet';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  removeSessionChangesComment,
  type SessionChangesDraft,
  type SessionChangesReviewVerificationState,
} from '@/lib/session-changes-review';
import {
  type WorktreeReviewAnchor,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

const STATES = ['happy', 'verifying', 'unapplied', 'unverified'] as const;
type FixtureState = (typeof STATES)[number];

const CAPTURE: WorktreeReviewCapture = {
  userId: 'user-fixture',
  organizationId: undefined,
  workspaceScope: 'worktree:fixture',
  sourceCloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
  revision: 4,
  capturedAt: '2026-12-18T10:00:00.000Z',
  comparison: {
    baseRef: 'main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
};

function fixtureAnchor(path: string, line: number, text: string): WorktreeReviewAnchor {
  return {
    capture: CAPTURE,
    path,
    range: { side: 'additions', startLine: line, endLine: line },
    quote: {
      source: 'saved-patch',
      lines: [{ lineNumber: line, kind: 'addition', text }],
    },
  };
}

const FIRST_COMMENT: WorktreeReviewComment = {
  id: 'comment-fixture-one',
  anchor: fixtureAnchor('src/app.ts', 2, 'const retries = 3;\n'),
  text: 'Keep the retry limit in one shared constant.',
};

const SECOND_COMMENT: WorktreeReviewComment = {
  id: 'comment-fixture-two',
  anchor: fixtureAnchor('src/client.ts', 14, 'await sendRequest();\n'),
  text: 'Handle the rejected request before continuing.',
};

const COMMENTS: readonly WorktreeReviewComment[] = [FIRST_COMMENT, SECOND_COMMENT];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function fixtureDraft(active: FixtureState): SessionChangesDraft {
  if (active === 'happy' || active === 'unapplied') {
    return { comments: [...COMMENTS] };
  }
  return { comments: [FIRST_COMMENT] };
}

function fixtureVerification(active: FixtureState): SessionChangesReviewVerificationState {
  if (active === 'verifying') {
    return { status: 'verifying', commentIds: [FIRST_COMMENT.id] };
  }
  if (active === 'unapplied') {
    return { status: 'verified', unappliedCommentIds: new Set([SECOND_COMMENT.id]) };
  }
  if (active === 'unverified') {
    return { status: 'unverified', unappliedCommentIds: new Set<string>() };
  }
  return { status: 'verified', unappliedCommentIds: new Set<string>() };
}

function fixtureStaleCommentIds(
  verification: SessionChangesReviewVerificationState,
  draft: SessionChangesDraft
): ReadonlySet<string> {
  if (verification.status === 'verifying') {
    return new Set(verification.commentIds);
  }
  if (verification.status === 'unverified') {
    return new Set(draft.comments.map(comment => comment.id));
  }
  if (verification.status === 'verified') {
    return verification.unappliedCommentIds;
  }
  return new Set<string>();
}

/**
 * Development-only renderer for the session changes review sheet. Each link
 * selects one fixed verification state (`happy`, `verifying`, `unapplied`,
 * `unverified`) without touching a backend.
 */
export function SessionChangesReviewFixture({ state }: Readonly<{ state?: string }>) {
  const active = normalizeState(state);
  const [draft, setDraft] = useState(() => fixtureDraft(active));
  const verification = fixtureVerification(active);
  const staleCommentIds = fixtureStaleCommentIds(verification, draft);
  return (
    <View className="flex-1 bg-background">
      <SessionChangesReviewSheet
        visible
        draft={draft}
        staleCommentIds={staleCommentIds}
        verification={verification}
        block={undefined}
        error={undefined}
        sending={false}
        onClose={() => undefined}
        onSend={() => undefined}
        onDiscard={() => {
          setDraft(EMPTY_SESSION_CHANGES_DRAFT);
        }}
        onRetryVerification={() => undefined}
        onRemoveComment={id => {
          setDraft(current => removeSessionChangesComment(current, id));
        }}
      />
    </View>
  );
}
