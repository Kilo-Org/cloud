import { describe, expect, it } from 'vitest';

import {
  createPersistedSessionChangesReviewDraft,
  isVersionedSessionChangesReviewDraftEnvelope,
  restoreSessionChangesReviewDraft,
  SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS,
} from '@/lib/session-changes-review-draft';
import {
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesSnapshot,
  sessionChangesWorkspaceScope,
} from '@/lib/session-changes-review';
import { type WorktreeReviewCapture } from '@kilocode/app-shared/worktree-review';

const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
const NOW = 1_800_000_000_000;
const USER_ID = 'user-one';
const ORGANIZATION_ID = 'org-one';
const CLOUD_SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000000';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

const SNAPSHOT: SessionChangesSnapshot = {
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

type ScopeInput = {
  userId?: string;
  organizationId: string | undefined;
  cloudAgentSessionId?: string;
  worktreeId?: string | null;
};

function expectedScope({
  userId = USER_ID,
  organizationId,
  cloudAgentSessionId = CLOUD_SESSION_ID,
  worktreeId = WORKTREE_ID,
}: ScopeInput) {
  return {
    userId,
    organizationId,
    workspaceScope: sessionChangesWorkspaceScope({ cloudAgentSessionId, worktreeId }),
    sourceCloudAgentSessionId: cloudAgentSessionId,
  };
}

function captureFor(input: ScopeInput): WorktreeReviewCapture {
  const capture = sessionChangesCaptureForFile({
    userId: input.userId ?? USER_ID,
    organizationId: input.organizationId,
    cloudAgentSessionId: input.cloudAgentSessionId ?? CLOUD_SESSION_ID,
    worktreeId: input.worktreeId === undefined ? WORKTREE_ID : input.worktreeId,
    snapshot: SNAPSHOT,
    file: { path: 'src/app.ts' },
  });
  if (capture === null) {
    throw new Error('expected a capture');
  }
  return capture;
}

function draftFor(capture: WorktreeReviewCapture, ids = ['comment-one']): SessionChangesDraft {
  const anchored = sessionChangesAnchorForLine({
    capture,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return {
    comments: ids.map(id => ({ id, anchor: anchored.anchor, text: `feedback ${id}` })),
  };
}

describe('session changes review draft scope', () => {
  it('uses the worktree scope when present and the session scope otherwise', () => {
    expect(
      sessionChangesWorkspaceScope({
        cloudAgentSessionId: CLOUD_SESSION_ID,
        worktreeId: WORKTREE_ID,
      })
    ).toBe(`worktree:${WORKTREE_ID}`);
    expect(
      sessionChangesWorkspaceScope({ cloudAgentSessionId: CLOUD_SESSION_ID, worktreeId: null })
    ).toBe(`session:${CLOUD_SESSION_ID}`);
    expect(expectedScope({ organizationId: ORGANIZATION_ID }).workspaceScope).toBe(
      captureFor({ organizationId: ORGANIZATION_ID }).workspaceScope
    );
  });
});

describe('session changes review draft round trip', () => {
  it('creates a versioned strict envelope and restores its comments', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const draft = draftFor(captureFor({ organizationId: ORGANIZATION_ID }), [
      'comment-one',
      'comment-two',
    ]);
    const persisted = createPersistedSessionChangesReviewDraft(draft, scope, NOW);

    expect(persisted).toEqual({
      version: 1,
      savedAt: NOW,
      scope: {
        userId: USER_ID,
        organizationId: ORGANIZATION_ID,
        workspaceScope: `worktree:${WORKTREE_ID}`,
        sourceCloudAgentSessionId: CLOUD_SESSION_ID,
      },
      comments: draft.comments,
    });
    expect(isVersionedSessionChangesReviewDraftEnvelope(persisted)).toBe(true);
    const serialized: unknown = structuredClone(persisted);
    expect(restoreSessionChangesReviewDraft(serialized, scope, NOW + 60_000)).toEqual({
      status: 'restore',
      draft,
    });
  });

  it('restores a personal session-workspace draft', () => {
    const input: ScopeInput = { organizationId: undefined, worktreeId: null };
    const scope = expectedScope(input);
    const draft = draftFor(captureFor(input));
    const persisted = createPersistedSessionChangesReviewDraft(draft, scope, NOW);

    expect(persisted).toEqual({
      version: 1,
      savedAt: NOW,
      scope: {
        userId: USER_ID,
        workspaceScope: `session:${CLOUD_SESSION_ID}`,
        sourceCloudAgentSessionId: CLOUD_SESSION_ID,
      },
      comments: draft.comments,
    });
    expect(restoreSessionChangesReviewDraft(persisted, scope, NOW + 1)).toEqual({
      status: 'restore',
      draft,
    });
  });

  it('discards an invalid envelope of this version', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor({ organizationId: ORGANIZATION_ID })),
      scope,
      NOW
    );
    const [comment] = persisted.comments;
    if (comment === undefined) {
      throw new Error('expected a comment');
    }

    expect(restoreSessionChangesReviewDraft({ ...persisted, extra: true }, scope, NOW)).toEqual({
      status: 'discard',
      reason: 'invalid',
    });
    expect(
      restoreSessionChangesReviewDraft(
        { ...persisted, comments: [{ ...comment, text: '' }] },
        scope,
        NOW
      )
    ).toEqual({ status: 'discard', reason: 'invalid' });
    expect(
      restoreSessionChangesReviewDraft({ ...persisted, comments: [comment, comment] }, scope, NOW)
    ).toEqual({ status: 'discard', reason: 'invalid' });
  });

  it('leaves another version envelope alone', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor({ organizationId: ORGANIZATION_ID })),
      scope,
      NOW
    );

    expect(isVersionedSessionChangesReviewDraftEnvelope({ ...persisted, version: 2 })).toBe(false);
    expect(restoreSessionChangesReviewDraft({ ...persisted, version: 2 }, scope, NOW)).toEqual({
      status: 'ignore',
    });
  });

  it('discards an empty stored draft', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft({ comments: [] }, scope, NOW);

    expect(restoreSessionChangesReviewDraft(persisted, scope, NOW)).toEqual({
      status: 'discard',
      reason: 'empty',
    });
  });

  it('discards a draft stored for another scope', () => {
    const personal = { organizationId: undefined };
    const organizational = { organizationId: ORGANIZATION_ID };
    const personalScope = expectedScope(personal);
    const orgScope = expectedScope(organizational);
    const personalPersisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor(personal)),
      personalScope,
      NOW
    );
    const orgPersisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor(organizational)),
      orgScope,
      NOW
    );

    expect(restoreSessionChangesReviewDraft(personalPersisted, orgScope, NOW)).toEqual({
      status: 'discard',
      reason: 'scope-mismatch',
    });
    expect(restoreSessionChangesReviewDraft(orgPersisted, personalScope, NOW)).toEqual({
      status: 'discard',
      reason: 'scope-mismatch',
    });
    expect(
      restoreSessionChangesReviewDraft(
        orgPersisted,
        { ...orgScope, workspaceScope: 'worktree:other' },
        NOW
      )
    ).toEqual({ status: 'discard', reason: 'scope-mismatch' });
    expect(
      restoreSessionChangesReviewDraft(orgPersisted, { ...orgScope, userId: 'user-two' }, NOW)
    ).toEqual({ status: 'discard', reason: 'scope-mismatch' });
  });

  it('discards a worktree draft stored by a sibling session', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor({ organizationId: ORGANIZATION_ID })),
      scope,
      NOW
    );

    expect(
      restoreSessionChangesReviewDraft(
        persisted,
        { ...scope, sourceCloudAgentSessionId: 'workspace_sibling' },
        NOW
      )
    ).toEqual({ status: 'discard', reason: 'scope-mismatch' });
  });

  it('round-trips the pending send identity with the draft', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const draft = {
      ...draftFor(captureFor({ organizationId: ORGANIZATION_ID })),
      pendingSend: { prompt: 'review prompt', messageId: 'msg-persisted' },
    };
    const persisted = createPersistedSessionChangesReviewDraft(draft, scope, NOW);

    expect(isVersionedSessionChangesReviewDraftEnvelope(persisted)).toBe(true);
    expect(restoreSessionChangesReviewDraft(persisted, scope, NOW)).toEqual({
      status: 'restore',
      draft,
    });
  });

  it('discards a draft whose comments belong to another scope', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor({ organizationId: undefined })),
      scope,
      NOW
    );

    expect(restoreSessionChangesReviewDraft(persisted, scope, NOW)).toEqual({
      status: 'discard',
      reason: 'scope-mismatch',
    });
  });

  it('enforces the 30-day retention window', () => {
    const scope = expectedScope({ organizationId: ORGANIZATION_ID });
    const persisted = createPersistedSessionChangesReviewDraft(
      draftFor(captureFor({ organizationId: ORGANIZATION_ID })),
      scope,
      NOW
    );

    expect(
      restoreSessionChangesReviewDraft(
        persisted,
        scope,
        NOW + SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS - 1
      ).status
    ).toBe('restore');
    expect(
      restoreSessionChangesReviewDraft(
        persisted,
        scope,
        NOW + SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS
      )
    ).toEqual({ status: 'discard', reason: 'expired' });
  });
});
