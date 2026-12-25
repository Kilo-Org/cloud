/* eslint-disable max-lines -- hydration, persistence, clearing, scope isolation and stale-load fencing share one fake store */
import { createElement, useState } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesDraft } from '@/components/session-changes/use-session-changes-draft';
import { sessionChangesReviewDraftKey } from '@/lib/persist/drafts';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';
import {
  createPersistedSessionChangesReviewDraft,
  EMPTY_SESSION_CHANGES_DRAFT,
  SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS,
  SESSION_CHANGES_REVIEW_DRAFT_VERSION,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';

const store = vi.hoisted(() => {
  const entries = new Map<string, string>();
  let gate: { promise: Promise<undefined>; resolve: (value: undefined) => void } | null = null;
  const storageKey = (userId: string, entityKey: string) => `${userId}\u0000${entityKey}`;
  const saveDraft = vi.fn((userId: string, entityKey: string, value: unknown) => {
    entries.set(storageKey(userId, entityKey), JSON.stringify(value));
  });
  const loadDraft = vi.fn(
    async (
      userId: string,
      entityKey: string,
      isValid: (value: unknown) => boolean
    ): Promise<unknown> => {
      const raw = entries.get(storageKey(userId, entityKey));
      if (raw === undefined) {
        return null;
      }
      const parsed: unknown = JSON.parse(raw);
      if (gate !== null) {
        const pending = gate;
        gate = null;
        await pending.promise;
      }
      return isValid(parsed) ? parsed : null;
    }
  );
  const clearDraft = vi.fn((userId: string, entityKey: string) => {
    entries.delete(storageKey(userId, entityKey));
    return Promise.resolve(true);
  });
  return {
    entries,
    saveDraft,
    loadDraft,
    clearDraft,
    sessionChangesReviewDraftKey: (organizationId: string | undefined, workspaceScope: string) => {
      const accountScope = organizationId ? `org:${organizationId}` : 'personal';
      return `session-changes-review:${accountScope}:${workspaceScope}`;
    },
    holdNextLoad() {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      gate = { promise, resolve };
      return () => {
        resolve(undefined);
      };
    },
    seed(userId: string, entityKey: string, value: unknown) {
      entries.set(storageKey(userId, entityKey), JSON.stringify(value));
    },
    raw(userId: string, entityKey: string) {
      return entries.get(storageKey(userId, entityKey));
    },
    reset() {
      entries.clear();
      gate = null;
      saveDraft.mockClear();
      loadDraft.mockClear();
      clearDraft.mockClear();
    },
  };
});

vi.mock('@/lib/persist/drafts', () => ({
  saveDraft: store.saveDraft,
  loadDraft: store.loadDraft,
  clearDraft: store.clearDraft,
  sessionChangesReviewDraftKey: store.sessionChangesReviewDraftKey,
}));

vi.mock('@/lib/persist/use-draft-flush', () => ({
  useDraftFlushOnBackground: vi.fn(),
}));

const USER_ID = 'user-one';
const SOURCE_SESSION = 'workspace_00000000-0000-4000-8000-000000000000';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');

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

function commentFor(
  organizationId: string | undefined,
  id = 'comment-one',
  text = 'first comment'
) {
  const capture = sessionChangesCaptureForFile({
    userId: USER_ID,
    organizationId,
    cloudAgentSessionId: SOURCE_SESSION,
    worktreeId: WORKTREE_ID,
    snapshot: SNAPSHOT,
    file: { path: 'src/app.ts' },
  });
  if (capture === null) {
    throw new Error('expected a capture');
  }
  const anchored = sessionChangesAnchorForLine({
    capture,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return { id, anchor: anchored.anchor, text };
}

function keyFor(organizationId: string | undefined): string {
  return sessionChangesReviewDraftKey(organizationId, `worktree:${WORKTREE_ID}`);
}

type Scope = { userId: string | undefined; organizationId: string | undefined };

type Holder = {
  draft: SessionChangesDraft;
  hydrated: boolean;
  restoreNonce: number;
  clearPersistedDraft: () => void;
  setDraft: (draft: SessionChangesDraft) => void;
  setScope: (scope: Scope) => void;
};

function Probe({
  holder,
  initialDraft,
  initialScope,
}: {
  holder: Holder;
  initialDraft: SessionChangesDraft;
  initialScope: Scope;
}) {
  const [draft, setDraft] = useState<SessionChangesDraft>(initialDraft);
  const [scope, setScope] = useState<Scope>(initialScope);
  const persistence = useSessionChangesDraft({
    draft,
    setDraft,
    userId: scope.userId,
    organizationId: scope.organizationId,
    worktreeId: WORKTREE_ID,
    cloudAgentSessionId: SOURCE_SESSION,
  });
  holder.draft = draft;
  holder.hydrated = persistence.hydrated;
  holder.restoreNonce = persistence.restoreNonce;
  holder.clearPersistedDraft = persistence.clearPersistedDraft;
  holder.setDraft = setDraft;
  holder.setScope = setScope;
  return null;
}

const DEFAULT_SCOPE: Scope = { userId: USER_ID, organizationId: undefined };

async function mount(
  initialDraft: SessionChangesDraft = EMPTY_SESSION_CHANGES_DRAFT,
  initialScope: Scope = DEFAULT_SCOPE
) {
  const holder: Holder = {
    draft: initialDraft,
    hydrated: false,
    restoreNonce: 0,
    clearPersistedDraft: () => undefined,
    setDraft: () => undefined,
    setScope: () => undefined,
  };
  const mounted = await renderWithProviders(
    createElement(Probe, { holder, initialDraft, initialScope })
  );
  return { holder, ...mounted };
}

function changeDraft(holder: Holder, draft: SessionChangesDraft): void {
  act(() => {
    holder.setDraft(draft);
  });
}

beforeEach(() => {
  store.reset();
  vi.mocked(useDraftFlushOnBackground).mockClear();
});

describe('useSessionChangesDraft', () => {
  it('persists comments and restores them after a remount', async () => {
    const comment = commentFor(undefined);
    const first = await mount();
    try {
      await waitFor(() => first.holder.hydrated);
      expect(useDraftFlushOnBackground).toHaveBeenCalledWith(USER_ID, keyFor(undefined), true);
      changeDraft(first.holder, { comments: [comment] });
      await waitFor(() => store.entries.size === 1);

      const raw = store.raw(USER_ID, keyFor(undefined));
      const stored = JSON.parse(raw ?? 'null') as { version: number; comments: unknown[] };
      expect(stored.version).toBe(SESSION_CHANGES_REVIEW_DRAFT_VERSION);
      expect(stored.comments).toHaveLength(1);
    } finally {
      first.unmount();
    }

    const second = await mount();
    try {
      await waitFor(() => second.holder.draft.comments.length === 1);
      expect(second.holder.draft.comments[0]?.id).toBe('comment-one');
      expect(second.holder.draft.comments[0]?.text).toBe('first comment');
    } finally {
      second.unmount();
    }
  });

  it('does not overwrite a stored draft with the pre-hydration empty state', async () => {
    const comment = commentFor(undefined);
    store.seed(
      USER_ID,
      keyFor(undefined),
      createPersistedSessionChangesReviewDraft({ comments: [comment] }, Date.now())
    );
    const release = store.holdNextLoad();
    const mounted = await mount();
    try {
      expect(mounted.holder.hydrated).toBe(false);
      expect(store.saveDraft).not.toHaveBeenCalled();
      expect(store.clearDraft).not.toHaveBeenCalled();

      await act(async () => {
        release();
        await Promise.resolve();
      });
      await waitFor(() => mounted.holder.draft.comments.length === 1);
      expect(store.saveDraft).not.toHaveBeenCalled();
      expect(store.clearDraft).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it('discards and clears an expired stored draft', async () => {
    const comment = commentFor(undefined);
    store.seed(
      USER_ID,
      keyFor(undefined),
      createPersistedSessionChangesReviewDraft(
        { comments: [comment] },
        Date.now() - SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS - 1_000
      )
    );
    const mounted = await mount();
    try {
      await waitFor(() => mounted.holder.hydrated);
      await waitFor(() => store.clearDraft.mock.calls.length > 0);
      expect(mounted.holder.draft.comments).toHaveLength(0);
      expect(store.raw(USER_ID, keyFor(undefined))).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });

  it('ignores a stale load and clears storage when cleared before hydration settles', async () => {
    const comment = commentFor(undefined);
    store.seed(
      USER_ID,
      keyFor(undefined),
      createPersistedSessionChangesReviewDraft({ comments: [comment] }, Date.now())
    );
    const release = store.holdNextLoad();
    const mounted = await mount();
    try {
      act(() => {
        mounted.holder.clearPersistedDraft();
      });
      await waitFor(() => store.clearDraft.mock.calls.length > 0);
      await act(async () => {
        release();
        await Promise.resolve();
      });
      await waitFor(() => mounted.holder.hydrated);
      expect(mounted.holder.draft.comments).toHaveLength(0);
      expect(store.raw(USER_ID, keyFor(undefined))).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });

  it('keeps personal and organization scopes isolated and reloads on scope change', async () => {
    const personal = commentFor(undefined, 'personal-comment', 'personal feedback');
    const organization = commentFor('org-1', 'org-comment', 'organization feedback');
    store.seed(
      USER_ID,
      keyFor(undefined),
      createPersistedSessionChangesReviewDraft({ comments: [personal] }, Date.now())
    );
    store.seed(
      USER_ID,
      keyFor('org-1'),
      createPersistedSessionChangesReviewDraft({ comments: [organization] }, Date.now())
    );
    const mounted = await mount();
    try {
      await waitFor(() => mounted.holder.draft.comments[0]?.id === 'personal-comment');
      act(() => {
        mounted.holder.setScope({ userId: USER_ID, organizationId: 'org-1' });
      });
      await waitFor(() => mounted.holder.draft.comments[0]?.id === 'org-comment');
      expect(mounted.holder.draft.comments).toHaveLength(1);
      expect(store.saveDraft).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it('clears the stored draft when the settled draft becomes empty', async () => {
    const comment = commentFor(undefined);
    const mounted = await mount();
    try {
      await waitFor(() => mounted.holder.hydrated);
      changeDraft(mounted.holder, { comments: [comment] });
      await waitFor(() => store.entries.size === 1);

      changeDraft(mounted.holder, EMPTY_SESSION_CHANGES_DRAFT);
      await waitFor(() => store.clearDraft.mock.calls.length > 0);
      expect(store.raw(USER_ID, keyFor(undefined))).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });
});
