/* eslint-disable max-lines -- The review draft, verification, and file presentation suites share fixtures from one pure module. */
import { describe, expect, it } from 'vitest';

import {
  addSessionChangesComment,
  buildSessionChangesReviewPrompt,
  EMPTY_SESSION_CHANGES_DRAFT,
  getSessionChangesReviewBlock,
  removeSessionChangesComment,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  sessionChangesCommentsForFile,
  type SessionChangesCommentVerification,
  sessionChangesFileKey,
  sessionChangesFilePatch,
  type SessionChangesFileResult,
  sessionChangesReviewSend,
  type SessionChangesSnapshot,
  sessionChangesStaleCommentIds,
  updateSessionChangesComment,
  verifySessionChangesComments,
} from '@/lib/session-changes-review';

const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');

const snapshot: SessionChangesSnapshot = {
  schemaVersion: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  revision: 4,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  truncated: false,
  files: [
    {
      path: 'src/app.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
      revision: 4,
    },
  ],
};

const file = { path: 'src/app.ts', scope: undefined };

function capture() {
  const value = sessionChangesCaptureForFile({
    userId: 'user-one',
    organizationId: undefined,
    cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
    worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    snapshot,
    file,
  });
  if (value === null) {
    throw new Error('expected a capture');
  }
  return value;
}

function anchor() {
  const result = sessionChangesAnchorForLine({
    capture: capture(),
    path: file.path,
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.anchor;
}

describe('sessionChangesCaptureForFile', () => {
  it('takes the listed revision and comparison into the capture', () => {
    const value = capture();
    expect(value).toEqual({
      userId: 'user-one',
      organizationId: undefined,
      workspaceScope: 'worktree:worktree_11111111-1111-4111-8111-111111111111',
      sourceCloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
      revision: 4,
      capturedAt: '2026-11-12T10:00:00.000Z',
      comparison: snapshot.comparison,
    });
  });

  it('returns null for a file the snapshot does not list', () => {
    expect(
      sessionChangesCaptureForFile({
        userId: 'user-one',
        organizationId: 'org-one',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        worktreeId: null,
        snapshot,
        file: { path: 'src/gone.ts', scope: undefined },
      })
    ).toBeNull();
  });
});

describe('session changes draft', () => {
  it('adds a comment and finds it by file', () => {
    const added = addSessionChangesComment(EMPTY_SESSION_CHANGES_DRAFT, {
      id: 'comment-one',
      anchor: anchor(),
      text: 'rename this',
    });
    expect(added.ok).toBe(true);
    if (!added.ok) {
      return;
    }
    expect(sessionChangesCommentsForFile(added.draft, file)).toHaveLength(1);
    expect(sessionChangesCommentsForFile(added.draft, { path: 'other.ts' })).toHaveLength(0);
  });

  it('updates and removes a comment', () => {
    const added = addSessionChangesComment(EMPTY_SESSION_CHANGES_DRAFT, {
      id: 'comment-one',
      anchor: anchor(),
      text: 'first',
    });
    if (!added.ok) {
      throw new Error(added.error);
    }
    const updated = updateSessionChangesComment(added.draft, 'comment-one', 'second');
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      return;
    }
    expect(updated.draft.comments[0]?.text).toBe('second');
    expect(removeSessionChangesComment(updated.draft, 'comment-one')).toEqual(
      EMPTY_SESSION_CHANGES_DRAFT
    );
  });

  it('refuses an empty review', () => {
    expect(buildSessionChangesReviewPrompt(EMPTY_SESSION_CHANGES_DRAFT)).toEqual({
      ok: false,
      error: 'Add a comment before sending the review.',
    });
  });

  it('builds the one message from every comment', () => {
    const added = addSessionChangesComment(EMPTY_SESSION_CHANGES_DRAFT, {
      id: 'comment-one',
      anchor: anchor(),
      text: 'rename this',
    });
    if (!added.ok) {
      throw new Error(added.error);
    }
    const built = buildSessionChangesReviewPrompt(added.draft);
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(built.prompt).toContain('"id": "comment-one"');
    expect(built.prompt).toContain('"contextStatus": "current-saved-capture"');
  });
});

describe('getSessionChangesReviewBlock', () => {
  it('reports a session with no Cloud Agent as read-only', () => {
    expect(
      getSessionChangesReviewBlock({ cloudAgentSessionId: null, mode: 'code', model: 'kilo/x' })
    ).toEqual({ kind: 'read-only' });
  });

  it('reports a session with no agent and model', () => {
    expect(
      getSessionChangesReviewBlock({
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        mode: undefined,
        model: 'kilo/x',
      })
    ).toEqual({ kind: 'no-agent-model' });
  });

  it('allows a send when the session has an agent and model', () => {
    expect(
      getSessionChangesReviewBlock({
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        mode: 'code',
        model: 'kilo/x',
      })
    ).toBeUndefined();
  });
});

describe('sessionChangesReviewSend', () => {
  it('reuses the message id when an unchanged draft is sent again after a failure', () => {
    const first = sessionChangesReviewSend(null, 'review one', () => 'msg_first');
    const retry = sessionChangesReviewSend(first, 'review one', () => 'msg_second');
    expect(retry.messageId).toBe('msg_first');
  });

  it('mints a new message id when the draft changed', () => {
    const first = sessionChangesReviewSend(null, 'review one', () => 'msg_first');
    const changed = sessionChangesReviewSend(first, 'review two', () => 'msg_second');
    expect(changed).toEqual({ prompt: 'review two', messageId: 'msg_second' });
  });
});

describe('sessionChangesStaleCommentIds', () => {
  const draft = () => {
    const added = addSessionChangesComment(EMPTY_SESSION_CHANGES_DRAFT, {
      id: 'comment-1',
      anchor: anchor(),
      text: 'Keep this line.',
    });
    if (!added.ok) {
      throw new Error(added.error);
    }
    return added.draft;
  };

  const staleFor = (snapshotValue: SessionChangesSnapshot) =>
    sessionChangesStaleCommentIds({
      draft: draft(),
      snapshot: snapshotValue,
      userId: 'user-one',
      organizationId: undefined,
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
    });

  it('keeps comments current when a refresh only moves the capture time', () => {
    // A refresh that changes no file moves capturedAt alone; the web re-anchors
    // such a comment onto the new capture instead of refusing it.
    const refreshed: SessionChangesSnapshot = {
      ...snapshot,
      capturedAt: '2026-11-12T11:30:00.000Z',
    };
    expect(staleFor(refreshed).size).toBe(0);
  });

  it('marks a comment stale when its file moved to a new revision', () => {
    const bumped: SessionChangesSnapshot = {
      ...snapshot,
      revision: 5,
      capturedAt: '2026-11-12T11:30:00.000Z',
      files: snapshot.files.map(listed => ({ ...listed, revision: 5 })),
    };
    expect([...staleFor(bumped)]).toEqual(['comment-1']);
  });

  it('marks a comment stale when its file is no longer listed', () => {
    const removed: SessionChangesSnapshot = {
      ...snapshot,
      revision: 5,
      files: [],
    };
    expect([...staleFor(removed)]).toEqual(['comment-1']);
  });

  it('leaves every comment current while the session is still loading', () => {
    expect(
      sessionChangesStaleCommentIds({
        draft: draft(),
        snapshot: null,
        userId: 'user-one',
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        worktreeId: null,
      }).size
    ).toBe(0);
  });
});

describe('session changes file presentation', () => {
  it('keeps a scoped file distinct from its unscoped twin', () => {
    expect(sessionChangesFileKey({ path: 'a.ts' })).toBe('a.ts');
    expect(sessionChangesFileKey({ path: 'a.ts', scope: 'uncommitted' })).toBe('uncommitted\0a.ts');
  });

  it('maps each file result to its patch state', () => {
    const record = {
      schemaVersion: 1 as const,
      revision: 4,
      path: 'src/app.ts',
      diff: { status: 'available' as const, patch: PATCH },
      content: { status: 'unavailable' as const, reason: 'too_large' as const },
    };
    expect(sessionChangesFilePatch(undefined)).toBeNull();
    expect(
      sessionChangesFilePatch({
        status: 'available',
        file: record,
        capturedAt: '2026-11-12T10:00:00.000Z',
        comparison: snapshot.comparison,
      })
    ).toEqual({ status: 'available', patch: PATCH });
    expect(sessionChangesFilePatch({ status: 'stale', currentRevision: 5 })).toEqual({
      status: 'stale',
    });
    expect(sessionChangesFilePatch({ status: 'not_captured' })).toEqual({
      status: 'not-captured',
    });
    expect(sessionChangesFilePatch({ status: 'no_longer_listed', currentRevision: 6 })).toEqual({
      status: 'no-longer-listed',
    });
  });
});

describe('verifySessionChangesComments', () => {
  const NEXT_PATCH = ['@@ -1,2 +1,4 @@', '+zero', ' one', '-two', '+three', ' four', ''].join('\n');

  const bumpedSnapshot: SessionChangesSnapshot = {
    ...snapshot,
    revision: 5,
    capturedAt: '2026-11-12T11:00:00.000Z',
    files: snapshot.files.map(listed => ({ ...listed, revision: 5 })),
  };

  function draftWith(comments: ReturnType<typeof anchor>[]): {
    comments: {
      id: string;
      anchor: ReturnType<typeof anchor>;
      text: string;
    }[];
  } {
    return {
      comments: comments.map((value, index) => ({
        id: `comment-${index + 1}`,
        anchor: value,
        text: 'Keep this line.',
      })),
    };
  }

  function fileResult(
    patch: string,
    snapshotValue: SessionChangesSnapshot = bumpedSnapshot
  ): SessionChangesFileResult {
    return {
      status: 'available',
      file: {
        schemaVersion: 1,
        revision: 5,
        path: 'src/app.ts',
        diff: { status: 'available', patch },
        content: { status: 'unavailable', reason: 'too_large' },
      },
      capturedAt: snapshotValue.capturedAt,
      comparison: snapshotValue.comparison,
    };
  }

  function verify(
    comments: ReturnType<typeof draftWith>['comments'],
    fetchFile: (input: {
      path: string;
      revision: number;
      scope?: 'uncommitted' | 'against-base-branch';
    }) => Promise<SessionChangesFileResult>,
    snapshotValue: SessionChangesSnapshot = bumpedSnapshot
  ): Promise<SessionChangesCommentVerification[]> {
    return verifySessionChangesComments({
      comments,
      snapshot: snapshotValue,
      userId: 'user-one',
      organizationId: undefined,
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      fetchFile,
    });
  }

  it('rebases a comment onto the refreshed file revision and keeps its quote text', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    let fetchCount = 0;
    const results = await verify([comment], input => {
      fetchCount += 1;
      expect(input).toEqual({ path: 'src/app.ts', revision: 5 });
      return Promise.resolve(fileResult(NEXT_PATCH));
    });
    expect(fetchCount).toBe(1);
    expect(results[0]?.status).toBe('applied');
    if (results[0]?.status !== 'applied') {
      return;
    }
    expect(results[0].comment.anchor.capture.revision).toBe(5);
    expect(results[0].comment.anchor.capture.capturedAt).toBe(bumpedSnapshot.capturedAt);
    expect(results[0].comment.anchor.range).toEqual({
      side: 'additions',
      startLine: 3,
      endLine: 3,
    });
    expect(results[0].comment.anchor.quote.lines).toEqual([
      { lineNumber: 3, kind: 'addition', text: 'three\n' },
    ]);
  });

  it('marks a comment unapplied when the quoted line no longer matches', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const results = await verify([comment], () =>
      Promise.resolve(
        fileResult(['@@ -1,2 +1,3 @@', ' one', '-two', '+changed', ' four', ''].join('\n'))
      )
    );
    expect(results[0]).toEqual({ status: 'unapplied' });
  });

  it('groups comments on the same file so the refreshed patch is fetched once', async () => {
    const contextAnchor = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: { side: 'additions', lineNumber: 1 },
    });
    if (!contextAnchor.ok) {
      throw new Error(contextAnchor.error);
    }
    const comments = draftWith([anchor(), contextAnchor.anchor]).comments;
    let fetchCount = 0;
    const results = await verify(comments, () => {
      fetchCount += 1;
      return Promise.resolve(fileResult(NEXT_PATCH));
    });
    expect(fetchCount).toBe(1);
    expect(results.map(result => result.status)).toEqual(['applied', 'applied']);
  });

  it('marks a file removed from a newer non-truncated snapshot unapplied without fetching', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const removed: SessionChangesSnapshot = { ...bumpedSnapshot, files: [] };
    const results = await verify(
      [comment],
      () => Promise.reject(new Error('must not fetch a removed file')),
      removed
    );
    expect(results[0]).toEqual({ status: 'unapplied' });
  });

  it('leaves an absent file unverified when the snapshot is truncated or older', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const truncated: SessionChangesSnapshot = { ...bumpedSnapshot, files: [], truncated: true };
    const older: SessionChangesSnapshot = { ...bumpedSnapshot, files: [], revision: 3 };
    const noFetch = (): Promise<SessionChangesFileResult> =>
      Promise.reject(new Error('must not fetch an ambiguous absence'));
    const truncatedResults = await verify([comment], noFetch, truncated);
    const olderResults = await verify([comment], noFetch, older);
    expect(truncatedResults[0]).toEqual({ status: 'unverified' });
    expect(olderResults[0]).toEqual({ status: 'unverified' });
  });

  it('leaves comments unverified when fetching fails or the response is stale', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const failed = await verify([comment], () => Promise.reject(new Error('offline')));
    expect(failed[0]).toEqual({ status: 'unverified' });
    const stale = await verify([comment], () =>
      Promise.resolve({ status: 'stale', currentRevision: 5 })
    );
    expect(stale[0]).toEqual({ status: 'unverified' });
    const notCaptured = await verify([comment], () => Promise.resolve({ status: 'not_captured' }));
    expect(notCaptured[0]).toEqual({ status: 'unverified' });
  });

  it('applies an unchanged capture without fetching', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const results = await verify(
      [comment],
      () => Promise.reject(new Error('must not fetch an unchanged capture')),
      snapshot
    );
    expect(results[0]).toEqual({ status: 'applied', comment });
  });

  it('moves the capture onto a refresh that only changed capturedAt without fetching', async () => {
    const [comment] = draftWith([anchor()]).comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const moved: SessionChangesSnapshot = {
      ...snapshot,
      capturedAt: '2026-11-12T11:30:00.000Z',
    };
    const results = await verify(
      [comment],
      () => Promise.reject(new Error('must not fetch for a capture time change')),
      moved
    );
    expect(results[0]?.status).toBe('applied');
    if (results[0]?.status !== 'applied') {
      return;
    }
    expect(results[0].comment.anchor.capture.capturedAt).toBe(moved.capturedAt);
    expect(results[0].comment.anchor.range).toEqual(comment.anchor.range);
  });
});
