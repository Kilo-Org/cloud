/* eslint-disable max-lines -- pure review contract, stale-comment classification and verification cases share one suite. */
import { describe, expect, it, vi } from 'vitest';

import { parsePatch } from '@/lib/pr-review/diff/parse-patch';
import {
  addSessionChangesComment,
  buildSessionChangesReviewPrompt,
  EMPTY_SESSION_CHANGES_DRAFT,
  getSessionChangesReviewBlock,
  isSessionChangesDraftForScope,
  removeSessionChangesComment,
  resolveSessionChangesReviewDestinationConfiguration,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  sessionChangesCommentsForFile,
  sessionChangesFileKey,
  sessionChangesFilePatch,
  type SessionChangesFileResult,
  sessionChangesQuoteLineFromParsedLine,
  sessionChangesQuoteLineIndexFromPatch,
  sessionChangesQuoteLinesForParsedPatch,
  sessionChangesReviewDestinations,
  sessionChangesReviewDraftScope,
  sessionChangesReviewLineForParsedLine,
  sessionChangesReviewLineKey,
  sessionChangesReviewSend,
  sessionChangesReviewWorkspaceScope,
  type SessionChangesSnapshot,
  sessionChangesStaleCommentIds,
  updateSessionChangesComment,
  validateSessionChangesReviewDestination,
  verifySessionChangesComments,
} from '@/lib/session-changes-review';
import { createWorktreeReviewAnchorFromPatch } from '@kilocode/app-shared/worktree-review';
import type * as AppSharedWorktreeReview from '@kilocode/app-shared/worktree-review';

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

describe('session changes review draft scope', () => {
  it('derives the workspace scope from a worktree or falls back to the session', () => {
    const cloudAgentSessionId = 'workspace_00000000-0000-4000-8000-000000000000';
    expect(
      sessionChangesReviewWorkspaceScope({
        cloudAgentSessionId,
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      })
    ).toBe('worktree:worktree_11111111-1111-4111-8111-111111111111');
    expect(sessionChangesReviewWorkspaceScope({ cloudAgentSessionId, worktreeId: null })).toBe(
      `session:${cloudAgentSessionId}`
    );
    expect(sessionChangesReviewWorkspaceScope({ cloudAgentSessionId, worktreeId: undefined })).toBe(
      `session:${cloudAgentSessionId}`
    );
    expect(
      sessionChangesReviewDraftScope({
        cloudAgentSessionId,
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      })
    ).toBe(`worktree:worktree_11111111-1111-4111-8111-111111111111:session:${cloudAgentSessionId}`);
    expect(sessionChangesReviewDraftScope({ cloudAgentSessionId, worktreeId: null })).toBe(
      `session:${cloudAgentSessionId}`
    );
  });

  it('accepts a draft whose comments match the requested scope', () => {
    const comment = { id: 'comment-one', anchor: anchor(), text: 'rename this' };
    expect(
      isSessionChangesDraftForScope(
        { comments: [comment] },
        {
          userId: 'user-one',
          organizationId: undefined,
          workspaceScope: 'worktree:worktree_11111111-1111-4111-8111-111111111111',
          cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        }
      )
    ).toBe(true);
  });

  it('rejects malformed drafts and comments from another account, organization, worktree, or session', () => {
    const comment = { id: 'comment-one', anchor: anchor(), text: 'rename this' };
    const scope = {
      userId: 'user-one',
      organizationId: undefined,
      workspaceScope: 'worktree:worktree_11111111-1111-4111-8111-111111111111',
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
    };
    expect(isSessionChangesDraftForScope({ comments: [comment] }, scope)).toBe(true);
    expect(
      isSessionChangesDraftForScope({ comments: [comment] }, { ...scope, userId: 'user-two' })
    ).toBe(false);
    expect(
      isSessionChangesDraftForScope(
        { comments: [comment] },
        { ...scope, organizationId: 'org-one' }
      )
    ).toBe(false);
    expect(
      isSessionChangesDraftForScope(
        { comments: [comment] },
        { ...scope, workspaceScope: 'worktree:other' }
      )
    ).toBe(false);
    expect(
      isSessionChangesDraftForScope(
        { comments: [comment] },
        {
          ...scope,
          cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        }
      )
    ).toBe(false);
    expect(isSessionChangesDraftForScope({ comments: [{ ...comment, text: '' }] }, scope)).toBe(
      false
    );
    expect(isSessionChangesDraftForScope({ comments: [comment, comment] }, scope)).toBe(false);
    expect(isSessionChangesDraftForScope({ comments: 'not-an-array' }, scope)).toBe(false);
    expect(isSessionChangesDraftForScope({ comments: [], extra: true }, scope)).toBe(false);
    expect(isSessionChangesDraftForScope(null, scope)).toBe(false);
  });

  it('accepts an empty draft for the current scope', () => {
    expect(
      isSessionChangesDraftForScope(EMPTY_SESSION_CHANGES_DRAFT, {
        userId: 'user-one',
        organizationId: undefined,
        workspaceScope: 'session:workspace_00000000-0000-4000-8000-000000000000',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
      })
    ).toBe(true);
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

  it('marks every comment stale while the snapshot is unavailable', () => {
    expect([
      ...sessionChangesStaleCommentIds({
        draft: draft(),
        snapshot: null,
        userId: 'user-one',
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        worktreeId: null,
      }),
    ]).toEqual(['comment-1']);
  });

  it('marks every comment stale without a Cloud Agent session', () => {
    expect([
      ...sessionChangesStaleCommentIds({
        draft: draft(),
        snapshot,
        userId: 'user-one',
        organizationId: undefined,
        cloudAgentSessionId: null,
        worktreeId: null,
      }),
    ]).toEqual(['comment-1']);
  });

  it('marks every comment stale without an account identity', () => {
    expect([
      ...sessionChangesStaleCommentIds({
        draft: draft(),
        snapshot,
        userId: undefined,
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000000',
        worktreeId: null,
      }),
    ]).toEqual(['comment-1']);
  });
});

describe('verifySessionChangesComments', () => {
  const SOURCE_SESSION = 'workspace_00000000-0000-4000-8000-000000000000';
  const BUMPED_PATCH = ['@@ -1,3 +1,4 @@', ' one', '+zero', '-two', '+three', ' four', ''].join(
    '\n'
  );

  function bumpedSnapshot(overrides: Partial<SessionChangesSnapshot> = {}) {
    return {
      ...snapshot,
      revision: 5,
      capturedAt: '2026-11-12T11:30:00.000Z',
      files: snapshot.files.map(listed => ({ ...listed, revision: 5 })),
      ...overrides,
    } satisfies SessionChangesSnapshot;
  }

  function verifiedComment(id: string) {
    return { id, anchor: anchor(), text: `feedback ${id}` };
  }

  function fileResult(patch: string, revision = 5): SessionChangesFileResult {
    return {
      status: 'available',
      file: {
        schemaVersion: 1,
        revision,
        path: 'src/app.ts',
        diff: { status: 'available', patch },
        content: { status: 'unavailable', reason: 'too_large' },
      },
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    };
  }

  function verify({
    comments,
    snapshotValue,
    fetchFile,
  }: {
    comments: ReturnType<typeof verifiedComment>[];
    snapshotValue: SessionChangesSnapshot | null;
    fetchFile: Parameters<typeof verifySessionChangesComments>[0]['fetchFile'];
  }) {
    return verifySessionChangesComments({
      comments,
      snapshot: snapshotValue,
      userId: 'user-one',
      organizationId: undefined,
      cloudAgentSessionId: SOURCE_SESSION,
      worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
      fetchFile,
    });
  }

  it('re-anchors comments whose quoted lines still match and groups their reads', async () => {
    const fetchFile = vi.fn().mockResolvedValue(fileResult(BUMPED_PATCH));
    const comments = [verifiedComment('one'), verifiedComment('two')];
    const results = await verify({
      comments,
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });

    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(fetchFile).toHaveBeenCalledWith({
      cloudAgentSessionId: SOURCE_SESSION,
      organizationId: undefined,
      path: 'src/app.ts',
      expectedRevision: 5,
    });
    for (const result of results) {
      expect(result.status).toBe('applied');
      if (result.status === 'applied') {
        expect(result.comment.anchor.capture.revision).toBe(5);
        expect(result.comment.anchor.range).toEqual({
          side: 'additions',
          startLine: 3,
          endLine: 3,
        });
        expect(result.comment.anchor.quote.lines[0]?.lineNumber).toBe(3);
      }
    }
  });

  it('treats a capturedAt-only change as applied without fetching the file', async () => {
    const fetchFile = vi.fn();
    const [result] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: {
        ...snapshot,
        capturedAt: '2026-11-12T11:30:00.000Z',
      },
      fetchFile,
    });
    expect(fetchFile).not.toHaveBeenCalled();
    expect(result?.status).toBe('applied');
    if (result?.status !== 'applied') {
      return;
    }
    expect(result.comment.anchor.capture.capturedAt).toBe('2026-11-12T11:30:00.000Z');
  });

  it('marks comments unapplied when their file is absent from a newer snapshot', async () => {
    const fetchFile = vi.fn();
    const [result] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: bumpedSnapshot({ files: [] }),
      fetchFile,
    });
    expect(result).toEqual({ status: 'unapplied' });
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('keeps an absent comment unverified when the snapshot is truncated or older', async () => {
    const fetchFile = vi.fn();
    const [truncated] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: bumpedSnapshot({ files: [], truncated: true }),
      fetchFile,
    });
    const [older] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: { ...snapshot, revision: 3, files: [] },
      fetchFile,
    });
    expect(truncated).toEqual({ status: 'unverified' });
    expect(older).toEqual({ status: 'unverified' });
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it('marks a comment unapplied when its quote no longer matches uniquely', async () => {
    const duplicated = ['@@ -1,3 +1,5 @@', ' one', '-two', '+three', '+three', ' four', ''].join(
      '\n'
    );
    const fetchFile = vi.fn().mockResolvedValue(fileResult(duplicated));
    const [result] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });
    expect(result).toEqual({ status: 'unapplied' });
  });

  it('marks a comment unapplied when its quoted lines are gone from the patch', async () => {
    const changed = BUMPED_PATCH.replace('+three', '+nine');
    const fetchFile = vi.fn().mockResolvedValue(fileResult(changed));
    const [result] = await verify({
      comments: [verifiedComment('one')],
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });
    expect(result).toEqual({ status: 'unapplied' });
  });

  it('re-anchors a deletion-side quote to its shifted deletion line', async () => {
    const anchored = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: { side: 'deletions', lineNumber: 2 },
    });
    if (!anchored.ok) {
      throw new Error(anchored.error);
    }
    const shifted = ['@@ -1,4 +1,3 @@', ' one', '-zero', '-two', '+three', ' four', ''].join('\n');
    const fetchFile = vi.fn().mockResolvedValue(fileResult(shifted));
    const [result] = await verify({
      comments: [{ id: 'deleted', anchor: anchored.anchor, text: 'feedback deleted' }],
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });
    expect(result?.status).toBe('applied');
    if (result?.status !== 'applied') {
      return;
    }
    expect(result.comment.anchor.range).toEqual({
      side: 'deletions',
      startLine: 3,
      endLine: 3,
    });
    expect(result.comment.anchor.quote.lines).toEqual([
      { lineNumber: 3, kind: 'deletion', text: 'two\n' },
    ]);
  });

  it('reports each comment in a shared file read independently', async () => {
    const deleted = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: { side: 'deletions', lineNumber: 2 },
    });
    const added = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: { side: 'additions', lineNumber: 2 },
    });
    if (!deleted.ok) {
      throw new Error(deleted.error);
    }
    if (!added.ok) {
      throw new Error(added.error);
    }
    const shifted = ['@@ -1,4 +1,3 @@', ' one', '-zero', '-two', '+nine', ' four', ''].join('\n');
    const fetchFile = vi.fn().mockResolvedValue(fileResult(shifted));
    const [deletedResult, addedResult] = await verify({
      comments: [
        { id: 'deleted', anchor: deleted.anchor, text: 'feedback deleted' },
        { id: 'added', anchor: added.anchor, text: 'feedback added' },
      ],
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(deletedResult?.status).toBe('applied');
    expect(addedResult).toEqual({ status: 'unapplied' });
  });

  it('marks a multi-line quote unapplied when its lines span two hunks', async () => {
    const multiLine = {
      id: 'multi',
      anchor: {
        capture: capture(),
        path: 'src/app.ts',
        range: { side: 'additions' as const, startLine: 2, endLine: 3 },
        quote: {
          source: 'saved-patch' as const,
          lines: [
            { lineNumber: 2, kind: 'addition' as const, text: 'zero\n' },
            { lineNumber: 3, kind: 'addition' as const, text: 'three\n' },
          ],
        },
      },
      text: 'multi-line feedback',
    };
    const splitPatch = [
      '@@ -1,1 +1,2 @@',
      ' one',
      '+zero',
      '@@ -2,1 +3,2 @@',
      '+three',
      ' four',
      '',
    ].join('\n');
    const fetchFile = vi.fn().mockResolvedValue(fileResult(splitPatch));
    const [result] = await verify({
      comments: [multiLine],
      snapshotValue: bumpedSnapshot(),
      fetchFile,
    });
    expect(result).toEqual({ status: 'unapplied' });
  });

  it('leaves comments unverified when the file read fails, stalls, or is stale', async () => {
    const comments = [verifiedComment('one')];
    const snapshotValue = bumpedSnapshot();
    const failing = vi.fn().mockRejectedValue(new Error('offline'));
    const stale = vi.fn().mockResolvedValue({ status: 'stale', currentRevision: 5 });
    const omitted = vi.fn().mockResolvedValue({
      status: 'omitted',
      file: {
        schemaVersion: 1,
        revision: 5,
        path: 'src/app.ts',
        diff: { status: 'omitted', reason: 'too_large' },
        content: { status: 'unavailable', reason: 'too_large' },
      },
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    });
    const wrongRevision = vi.fn().mockResolvedValue(fileResult(BUMPED_PATCH, 6));

    const results = await Promise.all(
      [failing, stale, omitted, wrongRevision].map(fetchFile =>
        verify({ comments, snapshotValue, fetchFile })
      )
    );
    for (const result of results) {
      expect(result).toEqual([{ status: 'unverified' }]);
    }
  });

  it('re-anchors comments with only the shared worktree review API available to mobile', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/worktree-review', async importOriginal => {
      const original = await importOriginal<Record<string, unknown>>();
      const mobileApi = { ...original };
      delete mobileApi.rebaseWorktreeReviewCommentsFromPatch;
      return mobileApi;
    });
    try {
      const mobileReview = await import('@/lib/session-changes-review');
      const fetchFile = vi.fn().mockResolvedValue(fileResult(BUMPED_PATCH));
      const [result] = await mobileReview.verifySessionChangesComments({
        comments: [verifiedComment('one')],
        snapshot: bumpedSnapshot(),
        userId: 'user-one',
        organizationId: undefined,
        cloudAgentSessionId: SOURCE_SESSION,
        worktreeId: 'worktree_11111111-1111-4111-8111-111111111111',
        fetchFile,
      });
      expect(result?.status).toBe('applied');
      if (result?.status !== 'applied') {
        return;
      }
      expect(result.comment.anchor.capture.revision).toBe(5);
      expect(result.comment.anchor.range).toEqual({
        side: 'additions',
        startLine: 3,
        endLine: 3,
      });
    } finally {
      vi.doUnmock('@kilocode/app-shared/worktree-review');
      vi.resetModules();
    }
  });
});

describe('sessionChangesAnchorForLine', () => {
  const noNewline = String.raw`\ No newline at end of file`;
  const NO_NEWLINE_PATCH = ['@@ -1,1 +1,1 @@', '-old', noNewline, '+new', noNewline, ''].join('\n');
  const NO_NEWLINE_CONTEXT_PATCH = ['@@ -1,1 +1,1 @@', ' same', noNewline, ''].join('\n');
  const CRLF_PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\r\n');
  const STALE_PATCH = PATCH.replace('+three', '+other');

  it('matches shared patch anchors for parsed rows and EOF lines', () => {
    const patches = [PATCH, NO_NEWLINE_PATCH, NO_NEWLINE_CONTEXT_PATCH];
    for (const patch of patches) {
      const parsed = parsePatch(patch);
      for (const hunk of parsed.hunks) {
        for (const parsedLine of hunk.lines) {
          const quoteLine = sessionChangesQuoteLineFromParsedLine(parsedLine);
          expect(quoteLine).not.toBeNull();
          if (quoteLine === null) {
            throw new Error('expected a quote line');
          }
          const line = sessionChangesReviewLineForParsedLine(parsedLine);
          if (line === null) {
            throw new Error('expected a review line');
          }
          const actual = sessionChangesAnchorForLine({
            capture: capture(),
            path: file.path,
            patch,
            line,
            quoteLine: { patch, line: quoteLine },
          });
          const expected = createWorktreeReviewAnchorFromPatch({
            capture: capture(),
            path: file.path,
            patch,
            line,
          });
          expect(actual).toEqual(expected.ok ? { ok: true, anchor: expected.value } : expected);
        }
      }
    }
  });

  it('maps parsed rows to their review side and canonical lookup key', () => {
    expect(
      sessionChangesReviewLineForParsedLine({
        type: 'del',
        oldLine: 4,
        newLine: 9,
        text: 'old',
        noNewlineAtEndOfFile: false,
      })
    ).toEqual({ side: 'deletions', lineNumber: 4 });
    expect(
      sessionChangesReviewLineForParsedLine({
        type: 'add',
        newLine: 7,
        text: 'new',
        noNewlineAtEndOfFile: false,
      })
    ).toEqual({ side: 'additions', lineNumber: 7 });
    expect(
      sessionChangesReviewLineForParsedLine({
        type: 'context',
        oldLine: 3,
        newLine: 8,
        text: 'same',
        noNewlineAtEndOfFile: false,
      })
    ).toEqual({ side: 'additions', lineNumber: 8 });
    expect(sessionChangesReviewLineKey('deletions', 4)).toBe('deletions:4');
    expect(sessionChangesReviewLineKey('additions', 8)).toBe('additions:8');
  });

  it('builds the same quote lines as the raw patch index and skips CRLF parsed rows', () => {
    const parsedIndex = sessionChangesQuoteLinesForParsedPatch(PATCH, parsePatch(PATCH));
    const rawIndex = sessionChangesQuoteLineIndexFromPatch(PATCH);
    expect([...parsedIndex.keys()].sort()).toEqual([...rawIndex.keys()].sort());
    for (const [key, raw] of rawIndex) {
      expect(parsedIndex.get(key)).toEqual({ patch: PATCH, line: raw });
    }

    const crlfIndex = sessionChangesQuoteLinesForParsedPatch(CRLF_PATCH, parsePatch(CRLF_PATCH));
    expect(crlfIndex.size).toBe(0);
    const crlfRaw = sessionChangesQuoteLineIndexFromPatch(CRLF_PATCH).get('additions:2');
    expect(crlfRaw?.text).toBe('three\r\n');
    const line = { side: 'additions' as const, lineNumber: 2 };
    const crlfExpected = createWorktreeReviewAnchorFromPatch({
      capture: capture(),
      path: file.path,
      patch: CRLF_PATCH,
      line,
    });
    const crlfRawActual = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: CRLF_PATCH,
      line,
      quoteLine: crlfRaw === undefined ? undefined : { patch: CRLF_PATCH, line: crlfRaw },
    });
    expect(crlfRawActual).toEqual(
      crlfExpected.ok ? { ok: true, anchor: crlfExpected.value } : crlfExpected
    );
    const parsedCrlfLine = parsePatch(CRLF_PATCH).hunks[0]?.lines.find(
      parsedLine => parsedLine.newLine === 2
    );
    const parsedCrlfQuote =
      parsedCrlfLine === undefined ? null : sessionChangesQuoteLineFromParsedLine(parsedCrlfLine);
    expect(parsedCrlfQuote?.text).toBe('three\n');
    const crlfParsedActual = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: CRLF_PATCH,
      line,
      quoteLine:
        parsedCrlfQuote === null ? undefined : { patch: CRLF_PATCH, line: parsedCrlfQuote },
    });
    expect(crlfParsedActual).toEqual(
      crlfExpected.ok ? { ok: true, anchor: crlfExpected.value } : crlfExpected
    );
  });

  it('anchors from a pre-parsed quote line without reparsing the patch', async () => {
    vi.resetModules();
    const parseSpy = vi.fn();
    vi.doMock('@kilocode/app-shared/worktree-review', async importOriginal => {
      const original = await importOriginal<typeof AppSharedWorktreeReview>();
      return {
        ...original,
        createWorktreeReviewAnchorFromPatch: (
          input: Parameters<typeof original.createWorktreeReviewAnchorFromPatch>[0]
        ) => {
          parseSpy(input);
          return original.createWorktreeReviewAnchorFromPatch(input);
        },
      };
    });
    try {
      const mobileReview = await import('@/lib/session-changes-review');
      const line = { side: 'additions' as const, lineNumber: 2 };
      const quoteLine = {
        patch: PATCH,
        line: { lineNumber: 2, kind: 'addition' as const, text: 'three\n' },
      };
      const anchored = mobileReview.sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line,
        quoteLine,
      });
      expect(anchored.ok).toBe(true);
      if (!anchored.ok) {
        return;
      }
      expect(parseSpy).not.toHaveBeenCalled();

      const fallback = mobileReview.sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line,
      });
      expect(fallback.ok).toBe(true);
      expect(parseSpy).toHaveBeenCalledTimes(1);

      const stale = mobileReview.sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line,
        quoteLine: {
          patch: STALE_PATCH,
          line: { lineNumber: 2, kind: 'addition' as const, text: 'stale\n' },
        },
      });
      expect(stale).toEqual({ ok: true, anchor: anchored.anchor });
      expect(parseSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('@kilocode/app-shared/worktree-review');
      vi.resetModules();
    }
  });

  it('keeps validation errors identical for pre-parsed quote lines', () => {
    const line = { side: 'additions' as const, lineNumber: 2 };
    const quoteLine = {
      patch: PATCH,
      line: { lineNumber: 2, kind: 'addition' as const, text: 'three\n' },
    };
    const invalidCapture = { ...capture(), userId: '' };
    const invalidPath = '';
    const invalidLine = { side: 'additions' as const, lineNumber: 0 };

    const captureResult = sessionChangesAnchorForLine({
      capture: invalidCapture,
      path: file.path,
      patch: PATCH,
      line,
      quoteLine,
    });
    const expectedCapture = createWorktreeReviewAnchorFromPatch({
      capture: invalidCapture,
      path: file.path,
      patch: PATCH,
      line,
    });
    expect(captureResult).toEqual(
      expectedCapture.ok ? { ok: true, anchor: expectedCapture.value } : expectedCapture
    );

    const pathResult = sessionChangesAnchorForLine({
      capture: capture(),
      path: invalidPath,
      patch: PATCH,
      line,
      quoteLine,
    });
    const expectedPath = createWorktreeReviewAnchorFromPatch({
      capture: capture(),
      path: invalidPath,
      patch: PATCH,
      line,
    });
    expect(pathResult).toEqual(
      expectedPath.ok ? { ok: true, anchor: expectedPath.value } : expectedPath
    );

    const lineResult = sessionChangesAnchorForLine({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: invalidLine,
      quoteLine: { ...quoteLine, line: { ...quoteLine.line, lineNumber: 0 } },
    });
    const expectedLine = createWorktreeReviewAnchorFromPatch({
      capture: capture(),
      path: file.path,
      patch: PATCH,
      line: invalidLine,
    });
    expect(lineResult).toEqual(
      expectedLine.ok ? { ok: true, anchor: expectedLine.value } : expectedLine
    );

    expect(
      sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line,
        quoteLine: { patch: PATCH, line: { lineNumber: 2, kind: 'deletion', text: 'two\n' } },
      })
    ).toEqual({
      ok: false,
      error: 'The selected lines are not fully available in this saved diff.',
    });
    expect(
      sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line: { side: 'deletions', lineNumber: 2 },
        quoteLine: { patch: PATCH, line: { lineNumber: 2, kind: 'addition', text: 'three\n' } },
      })
    ).toEqual({
      ok: false,
      error: 'The selected lines are not fully available in this saved diff.',
    });
    expect(
      sessionChangesAnchorForLine({
        capture: capture(),
        path: file.path,
        patch: PATCH,
        line,
        quoteLine: { patch: PATCH, line: { lineNumber: 2, kind: 'addition', text: 'bad\nline\n' } },
      })
    ).toEqual({
      ok: false,
      error: 'The selected lines are not fully available in this saved diff.',
    });
  });
});

type ListedSessionForTest = Parameters<
  typeof sessionChangesReviewDestinations
>[0]['sessions'][number];
type DestinationForTest = Parameters<
  typeof validateSessionChangesReviewDestination
>[0]['destination'];
type RuntimeRowForTest = Parameters<
  typeof validateSessionChangesReviewDestination
>[0]['runtimeRow'];

function listedForTest(overrides: Record<string, unknown> = {}): ListedSessionForTest {
  return {
    session_id: 'ses_source',
    title: 'Source chat',
    organization_id: null,
    cloud_agent_worktree_id: 'worktree_11111111-1111-4111-8111-111111111111',
    cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000001',
    created_on_platform: 'cloud-agent-web',
    parent_session_id: null,
    ...overrides,
  } as unknown as ListedSessionForTest;
}

const TARGET_DESTINATION: DestinationForTest = {
  sessionId: 'ses_target',
  cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000002',
  title: 'Target chat',
};

function runtimeRowForTest(overrides: Record<string, unknown> = {}): RuntimeRowForTest {
  return {
    session_id: 'ses_target',
    organization_id: null,
    cloud_agent_worktree_id: 'worktree_11111111-1111-4111-8111-111111111111',
    cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000002',
    created_on_platform: 'cloud-agent-web',
    runtimeState: {
      sessionId: 'workspace_00000000-0000-4000-8000-000000000002',
      kiloSessionId: 'ses_target',
      userId: 'user-one',
      mode: 'code',
      model: 'kilo/target',
      variant: 'high',
      runtimeAgents: [],
    },
    ...overrides,
  } as unknown as RuntimeRowForTest;
}

describe('session changes review destinations', () => {
  const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';

  it('keeps only eligible root Cloud Agent chats and puts the current chat first', () => {
    const source = listedForTest({ session_id: 'ses_source', title: 'Source chat' });
    const sibling = listedForTest({
      session_id: 'ses_sibling',
      title: 'Sibling chat',
      cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000003',
    });
    const destinations = sessionChangesReviewDestinations({
      sessions: [
        listedForTest({ session_id: 'ses_other_org', organization_id: 'org-one' }),
        listedForTest({ session_id: 'ses_child', parent_session_id: 'ses_source' }),
        listedForTest({ session_id: 'ses_mobile', created_on_platform: 'mobile' }),
        listedForTest({ session_id: 'ses_legacy', cloud_agent_session_id: 'legacy_agent' }),
        listedForTest({
          session_id: 'ses_other_worktree',
          cloud_agent_worktree_id: 'worktree_other',
        }),
        sibling,
        source,
      ],
      current: {
        sessionId: 'ses_source',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        organizationId: undefined,
        worktreeId,
        title: 'Source chat',
        createdOnPlatform: 'cloud-agent-web',
      },
      organizationId: undefined,
      worktreeId,
    });
    expect(destinations.map(destination => destination.sessionId)).toEqual([
      'ses_source',
      'ses_sibling',
    ]);
    expect(destinations[1]).toEqual({
      sessionId: 'ses_sibling',
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000003',
      title: 'Sibling chat',
    });
  });

  it('keeps the current chat selectable when it is not on a loaded list page', () => {
    const destinations = sessionChangesReviewDestinations({
      sessions: [],
      current: {
        sessionId: 'ses_source',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        worktreeId,
        organizationId: undefined,
        title: null,
        createdOnPlatform: 'cloud-agent-web',
      },
      organizationId: undefined,
      worktreeId,
    });
    expect(destinations).toEqual([
      {
        sessionId: 'ses_source',
        cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
        title: 'ses_source',
      },
    ]);
  });

  it('uses the destination runtime agent model pin and rejects missing configuration', () => {
    expect(
      resolveSessionChangesReviewDestinationConfiguration({
        mode: 'build',
        model: 'kilo/base',
        variant: 'high',
        runtimeAgents: [{ slug: 'code', model: 'kilo/pinned', variant: 'low' }],
      })
    ).toEqual({ ok: true, mode: 'code', model: 'kilo/pinned', variant: 'low' });
    expect(
      resolveSessionChangesReviewDestinationConfiguration({ mode: 'code', model: '  ' })
    ).toEqual({ ok: false });
    expect(
      resolveSessionChangesReviewDestinationConfiguration({ mode: 'custom', model: 'kilo/x' })
    ).toEqual({ ok: false });
    expect(
      resolveSessionChangesReviewDestinationConfiguration({
        mode: 'custom',
        model: 'kilo/x',
        runtimeAgents: [{ slug: 'custom', model: 'kilo/pinned' }],
      })
    ).toEqual({ ok: true, mode: 'custom', model: 'kilo/pinned', variant: undefined });
  });

  it('validates the refreshed destination identity and configuration before send', () => {
    const session = listedForTest({
      session_id: 'ses_target',
      title: 'Target chat',
      cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000002',
    });
    expect(
      validateSessionChangesReviewDestination({
        session,
        destination: TARGET_DESTINATION,
        runtimeRow: runtimeRowForTest(),
        organizationId: undefined,
        userId: 'user-one',
        worktreeId,
      })
    ).toEqual({
      ok: true,
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000002',
      configuration: { mode: 'code', model: 'kilo/target', variant: 'high' },
    });
    expect(
      validateSessionChangesReviewDestination({
        session: listedForTest({
          session_id: 'ses_target',
          cloud_agent_session_id: 'workspace_00000000-0000-4000-8000-000000000009',
        }),
        destination: TARGET_DESTINATION,
        runtimeRow: runtimeRowForTest(),
        organizationId: undefined,
        userId: 'user-one',
        worktreeId,
      })
    ).toEqual({ ok: false, reason: 'unavailable' });
    expect(
      validateSessionChangesReviewDestination({
        session,
        destination: TARGET_DESTINATION,
        runtimeRow: runtimeRowForTest({
          runtimeState: {
            sessionId: 'workspace_00000000-0000-4000-8000-000000000002',
            kiloSessionId: 'ses_target',
            mode: 'code',
            model: '',
          },
        }),
        organizationId: undefined,
        userId: 'user-one',
        worktreeId,
      })
    ).toEqual({ ok: false, reason: 'configuration' });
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
