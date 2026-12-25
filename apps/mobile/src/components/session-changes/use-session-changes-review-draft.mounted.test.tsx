/* eslint-disable max-lines -- persistence, hydration fence, retention and flush cases share one KV harness. */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */

import { createElement } from 'react';

import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesReviewDraft } from '@/components/session-changes/use-session-changes-review-draft';
import { forgetShapeMismatchesForTests } from '@/lib/persist/draft-read-report';
import {
  draftScope,
  resetDraftTimersForTests,
  sessionChangesReviewDraftKey,
} from '@/lib/persist/drafts';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesSnapshot,
  sessionChangesWorkspaceScope,
} from '@/lib/session-changes-review';
import {
  createPersistedSessionChangesReviewDraft,
  SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS,
} from '@/lib/session-changes-review-draft';
import {
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from '@kilocode/app-shared/worktree-review';

const kvStore = new Map<string, { scope: string; k: string; v: string; updatedAt: number }>();
let nextUpdatedAt = 1;

const heldGet = vi.hoisted(() => ({
  pending: null as { promise: Promise<void>; release: () => void } | null,
}));

const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn((value: unknown) => value instanceof Error),
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  setItem: vi.fn(async (_scope: string, _k: string, _v: string): Promise<void> => undefined),
  removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
  listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
  listEntryValues: vi.fn(
    async (_scope: string): Promise<{ k: string; v: string; updatedAt: number }[]> => []
  ),
}));

const appState = vi.hoisted(() => ({ listeners: [] as ((state: string) => void)[] }));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);
vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));
vi.mock('react-native', () => ({
  AppState: {
    addEventListener: vi.fn((event: string, listener: (state: string) => void) => {
      if (event === 'change') {
        appState.listeners.push(listener);
      }
      return {
        remove: () => {
          const index = appState.listeners.indexOf(listener);
          if (index !== -1) {
            appState.listeners.splice(index, 1);
          }
        },
      };
    }),
  },
}));

const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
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

type HarnessProps = {
  userId: string | undefined;
  organizationId: string | undefined;
  cloudAgentSessionId: string | null;
  worktreeId: string | null | undefined;
};

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

function holdNextStoredRead(): () => void {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  heldGet.pending = {
    promise,
    release: () => {
      resolve(undefined);
    },
  };
  return () => {
    resolve(undefined);
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- each step resumes one awaited chain frame
    await Promise.resolve();
  }
}

function captureFor(organizationId: string | undefined): WorktreeReviewCapture {
  const capture = sessionChangesCaptureForFile({
    userId: USER_ID,
    organizationId,
    cloudAgentSessionId: CLOUD_SESSION_ID,
    worktreeId: WORKTREE_ID,
    snapshot: SNAPSHOT,
    file: { path: 'src/app.ts' },
  });
  if (capture === null) {
    throw new Error('expected a capture');
  }
  return capture;
}

function draftFor(
  capture: WorktreeReviewCapture,
  id = 'comment-one',
  text = 'rename this'
): SessionChangesDraft {
  const anchored = sessionChangesAnchorForLine({
    capture,
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  const comment: WorktreeReviewComment = { id, anchor: anchored.anchor, text };
  return { comments: [comment] };
}

function scopeFor(organizationId: string | undefined) {
  return {
    userId: USER_ID,
    organizationId,
    workspaceScope: sessionChangesWorkspaceScope({
      cloudAgentSessionId: CLOUD_SESSION_ID,
      worktreeId: WORKTREE_ID,
    }),
    sourceCloudAgentSessionId: CLOUD_SESSION_ID,
  };
}

function seedStoredDraft({
  organizationId,
  draft,
  savedAt = Date.now(),
  scope = scopeFor(organizationId),
}: {
  organizationId: string | undefined;
  draft: SessionChangesDraft;
  savedAt?: number;
  scope?: {
    userId: string;
    organizationId: string | undefined;
    workspaceScope: string;
    sourceCloudAgentSessionId: string;
  };
}) {
  const key = sessionChangesReviewDraftKey(
    organizationId,
    scope.workspaceScope,
    scope.sourceCloudAgentSessionId
  );
  const scopeName = draftScope(USER_ID);
  const persisted = createPersistedSessionChangesReviewDraft(draft, scope, savedAt);
  const serialized = JSON.stringify(persisted);
  kvStore.set(storageKey(scopeName, key), {
    scope: scopeName,
    k: key,
    v: serialized,
    updatedAt: nextUpdatedAt,
  });
  nextUpdatedAt += 1;
  return { scope: scopeName, key, serialized };
}

const latest: { controller: ReturnType<typeof useSessionChangesReviewDraft> | null } = {
  controller: null,
};

function Harness(props: HarnessProps) {
  latest.controller = useSessionChangesReviewDraft(props);
  return null;
}

function controller(): ReturnType<typeof useSessionChangesReviewDraft> {
  if (latest.controller === null) {
    throw new Error('harness has not mounted');
  }
  return latest.controller;
}

function mountDraft(props: HarnessProps) {
  latest.controller = null;
  return renderWithProviders(createElement(Harness, props));
}

const ORG_PROPS: HarnessProps = {
  userId: USER_ID,
  organizationId: ORGANIZATION_ID,
  cloudAgentSessionId: CLOUD_SESSION_ID,
  worktreeId: WORKTREE_ID,
};

beforeEach(() => {
  vi.clearAllMocks();
  kvStore.clear();
  nextUpdatedAt = 1;
  heldGet.pending = null;
  appState.listeners.length = 0;
  latest.controller = null;
  resetDraftTimersForTests();
  forgetShapeMismatchesForTests();
  kvMock.getItem.mockImplementation(async (scope, k) => {
    const value = kvStore.get(storageKey(scope, k))?.v ?? null;
    const held = heldGet.pending;
    if (held !== null) {
      heldGet.pending = null;
      await held.promise;
    }
    return value;
  });
  kvMock.setItem.mockImplementation(async (scope, k, v) => {
    kvStore.set(storageKey(scope, k), { scope, k, v, updatedAt: nextUpdatedAt });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.listEntries.mockImplementation(async scope =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt)
      .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.listEntryValues.mockImplementation(async scope =>
    [...kvStore.values()]
      .filter(entry => entry.scope === scope)
      .toSorted((a, b) => a.updatedAt - b.updatedAt)
      .map(entry => ({ k: entry.k, v: entry.v, updatedAt: entry.updatedAt }))
  );
});

afterEach(() => {
  resetDraftTimersForTests();
});

describe('useSessionChangesReviewDraft persistence', () => {
  it('persists comments across unmount and remount', async () => {
    const draft = draftFor(captureFor(ORGANIZATION_ID));
    const first = await mountDraft(ORG_PROPS);
    act(() => {
      void controller().setDraft(draft);
    });
    first.unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(kvStore.size).toBe(1);

    const second = await mountDraft(ORG_PROPS);
    await waitFor(() => controller().draft.comments.length === 1);
    expect(controller().draft).toEqual(draft);
    second.unmount();
  });

  it('does not clear a stored draft before hydration settles and restores it', async () => {
    const storedDraft = draftFor(captureFor(ORGANIZATION_ID), 'comment-stored');
    seedStoredDraft({ organizationId: ORGANIZATION_ID, draft: storedDraft });
    const release = holdNextStoredRead();

    const mounted = await mountDraft(ORG_PROPS);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);

    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await waitFor(() => controller().draft.comments.length === 1);
    expect(controller().draft).toEqual(storedDraft);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('keeps a local write made while hydration is still loading', async () => {
    const oldDraft = draftFor(captureFor(ORGANIZATION_ID), 'comment-old');
    const seeded = seedStoredDraft({ organizationId: ORGANIZATION_ID, draft: oldDraft });
    const release = holdNextStoredRead();

    const mounted = await mountDraft(ORG_PROPS);
    const freshDraft = draftFor(captureFor(ORGANIZATION_ID), 'comment-new');
    act(() => {
      void controller().setDraft(freshDraft);
    });
    expect(controller().draft).toEqual(freshDraft);

    await act(async () => {
      release();
      await flushMicrotasks();
    });
    expect(controller().draft).toEqual(freshDraft);
    expect(controller().draft.comments.map(comment => comment.id)).toEqual(['comment-new']);

    mounted.unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    const stored = kvStore.get(storageKey(seeded.scope, seeded.key))?.v;
    expect(stored).toContain('comment-new');
    expect(stored).not.toContain('comment-old');
  });

  it('does not restore comments after an explicit clear while hydration is loading', async () => {
    const storedDraft = draftFor(captureFor(ORGANIZATION_ID), 'comment-stored');
    seedStoredDraft({ organizationId: ORGANIZATION_ID, draft: storedDraft });
    const release = holdNextStoredRead();

    const mounted = await mountDraft(ORG_PROPS);
    act(() => {
      void controller().setDraft(EMPTY_SESSION_CHANGES_DRAFT);
    });
    await waitFor(() => kvStore.size === 0);
    await act(async () => {
      release();
      await flushMicrotasks();
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    expect(kvStore.size).toBe(0);
    mounted.unmount();
  });

  it('clears an expired stored draft and never restores it', async () => {
    const storedDraft = draftFor(captureFor(ORGANIZATION_ID), 'comment-expired');
    const seeded = seedStoredDraft({
      organizationId: ORGANIZATION_ID,
      draft: storedDraft,
      savedAt: Date.now() - SESSION_CHANGES_REVIEW_DRAFT_RETENTION_MS - 1,
    });

    const mounted = await mountDraft(ORG_PROPS);
    await waitFor(() => kvStore.size === 0);
    expect(kvMock.removeItem).toHaveBeenCalledWith(seeded.scope, seeded.key);
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    mounted.unmount();
  });

  it('clears a scope-mismatched stored draft and never restores it', async () => {
    const foreignDraft = draftFor(captureFor(undefined), 'comment-foreign');
    const seeded = seedStoredDraft({
      organizationId: ORGANIZATION_ID,
      draft: foreignDraft,
      scope: scopeFor(ORGANIZATION_ID),
    });

    const mounted = await mountDraft(ORG_PROPS);
    await waitFor(() => kvStore.size === 0);
    expect(kvMock.removeItem).toHaveBeenCalledWith(seeded.scope, seeded.key);
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    mounted.unmount();
  });

  it('clears an empty stored draft', async () => {
    const seeded = seedStoredDraft({
      organizationId: ORGANIZATION_ID,
      draft: EMPTY_SESSION_CHANGES_DRAFT,
    });

    const mounted = await mountDraft(ORG_PROPS);
    await waitFor(() => kvStore.size === 0);
    expect(kvMock.removeItem).toHaveBeenCalledWith(seeded.scope, seeded.key);
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    mounted.unmount();
  });

  it('keeps sibling sessions on the same worktree on separate drafts', async () => {
    const draft = draftFor(captureFor(ORGANIZATION_ID));
    const first = await mountDraft(ORG_PROPS);
    act(() => {
      void controller().setDraft(draft);
    });
    first.unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(kvStore.size).toBe(1);

    const sibling = await mountDraft({
      ...ORG_PROPS,
      cloudAgentSessionId: 'workspace_22222222-2222-4222-8222-222222222222',
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(controller().draft).toEqual(EMPTY_SESSION_CHANGES_DRAFT);
    sibling.unmount();
  });

  it('persists a review draft larger than the generic 64 KB cap', async () => {
    const base = draftFor(captureFor(ORGANIZATION_ID));
    const comment = base.comments[0];
    if (comment === undefined) {
      throw new Error('expected a comment');
    }
    const draft: SessionChangesDraft = {
      comments: Array.from({ length: 20 }, (_, index) => ({
        ...comment,
        id: `comment-${index}`,
        text: 'x'.repeat(4_000),
      })),
    };
    const first = await mountDraft(ORG_PROPS);
    act(() => {
      void controller().setDraft(draft);
    });
    first.unmount();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(kvStore.size).toBe(1);

    const second = await mountDraft(ORG_PROPS);
    await waitFor(() => controller().draft.comments.length === 20);
    expect(controller().draft).toEqual(draft);
    second.unmount();
  });

  it('persists a pending send identity before setDraft resolves', async () => {
    const draft: SessionChangesDraft = {
      ...draftFor(captureFor(ORGANIZATION_ID)),
      pendingSend: { prompt: 'review prompt', messageId: 'msg-durable' },
    };
    const mounted = await mountDraft(ORG_PROPS);
    await act(async () => {
      await controller().setDraft(draft);
    });
    expect(kvStore.size).toBe(1);
    expect([...kvStore.values()][0]?.v).toContain('msg-durable');
    mounted.unmount();
  });

  it('keeps the draft and surfaces failure when clearing the stored entry fails', async () => {
    const draft = draftFor(captureFor(ORGANIZATION_ID));
    const mounted = await mountDraft(ORG_PROPS);
    act(() => {
      void controller().setDraft(draft);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    kvMock.removeItem.mockRejectedValueOnce(new Error('kv down'));
    let cleared = true;
    await act(async () => {
      cleared = await controller().setDraft(EMPTY_SESSION_CHANGES_DRAFT);
      await flushMicrotasks();
    });
    expect(cleared).toBe(false);
    expect(controller().draft).toEqual(draft);
    mounted.unmount();
  });

  it('flushes a pending write when the app leaves active state', async () => {
    const mounted = await mountDraft(ORG_PROPS);
    const draft = draftFor(captureFor(ORGANIZATION_ID), 'comment-background');
    act(() => {
      void controller().setDraft(draft);
    });
    expect(kvStore.size).toBe(0);
    expect(appState.listeners).toHaveLength(1);

    act(() => {
      for (const listener of appState.listeners) {
        listener('background');
      }
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(kvStore.size).toBe(1);
    expect([...kvStore.values()][0]?.v).toContain('comment-background');
    mounted.unmount();
  });
});
