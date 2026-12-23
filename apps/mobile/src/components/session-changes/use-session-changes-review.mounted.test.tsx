import { createElement, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesReview } from '@/components/session-changes/use-session-changes-review';
import {
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesFileResult,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const mocks = vi.hoisted(() => ({
  getWorktreeFile: vi.fn(),
  sendMessage: vi.fn(),
}));

const dialogs = vi.hoisted(() => ({
  requests: [] as { onConfirm: () => void }[],
}));

vi.mock('@/lib/trpc', () => {
  const cloud = {
    getWorktreeFile: { query: mocks.getWorktreeFile },
    sendMessage: { mutate: mocks.sendMessage },
  };
  return {
    trpcClient: {
      cloudAgentNext: cloud,
      organizations: { cloudAgentNext: cloud },
    },
  };
});

vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: { onConfirm: () => void }) => {
      dialogs.requests.push(request);
    },
    dialog: null,
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'generated-comment-id' }));

const USER_ID = 'user-one';
const CLOUD_SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000000';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const PATH = 'src/app.ts';

const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
const NEXT_PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+other', ' four', ''].join('\n');

const BASE_SNAPSHOT: SessionChangesSnapshot = {
  schemaVersion: 2,
  capturedAt: '2026-11-12T10:00:00.000Z',
  revision: 4,
  comparison: { baseRef: 'main', mergeBase: 'a'.repeat(40), head: 'b'.repeat(40) },
  truncated: false,
  files: [
    {
      path: PATH,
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

const NEXT_SNAPSHOT: SessionChangesSnapshot = {
  ...BASE_SNAPSHOT,
  capturedAt: '2026-11-12T11:00:00.000Z',
  revision: 5,
  files: BASE_SNAPSHOT.files.map(file => ({ ...file, revision: 5 })),
};

function captureFor(snapshot: SessionChangesSnapshot) {
  const value = sessionChangesCaptureForFile({
    userId: USER_ID,
    organizationId: undefined,
    cloudAgentSessionId: CLOUD_SESSION_ID,
    worktreeId: WORKTREE_ID,
    snapshot,
    file: { path: PATH },
  });
  if (value === null) {
    throw new Error('expected a capture');
  }
  return value;
}

function staleDraft(): SessionChangesDraft {
  const anchored = sessionChangesAnchorForLine({
    capture: captureFor(BASE_SNAPSHOT),
    path: PATH,
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return {
    comments: [{ id: 'comment-1', anchor: anchored.anchor, text: 'Keep this line.' }],
  };
}

function fileResult(snapshot: SessionChangesSnapshot): SessionChangesFileResult {
  return {
    status: 'available',
    file: {
      schemaVersion: 1,
      revision: snapshot.revision,
      path: PATH,
      diff: { status: 'available', patch: NEXT_PATCH },
      content: { status: 'unavailable', reason: 'too_large' },
    },
    capturedAt: snapshot.capturedAt,
    comparison: snapshot.comparison,
  };
}

type HookResult = ReturnType<typeof useSessionChangesReview>;

type Holder = {
  current: { result: HookResult; draft: SessionChangesDraft } | null;
};

function Probe({
  holder,
  snapshot,
  initialDraft,
}: {
  holder: Holder;
  snapshot: SessionChangesSnapshot;
  initialDraft: SessionChangesDraft;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const result = useSessionChangesReview({
    draft,
    setDraft,
    cloudAgentSessionId: CLOUD_SESSION_ID,
    organizationId: undefined,
    mode: 'code',
    model: 'model',
    variant: undefined,
    openFile: snapshot.files[0] ?? null,
    patchState: { status: 'available', patch: NEXT_PATCH },
    capture: captureFor(snapshot),
    commentsForFile: draft.comments,
    snapshot,
    userId: USER_ID,
    worktreeId: WORKTREE_ID,
  });
  holder.current = { result, draft };
  return null;
}

function current(holder: Holder) {
  const value = holder.current;
  if (value === null) {
    throw new Error('probe did not render');
  }
  return value;
}

async function mount(snapshot: SessionChangesSnapshot, initialDraft: SessionChangesDraft) {
  const holder: Holder = { current: null };
  const rendered = await renderWithProviders(
    createElement(Probe, { holder, snapshot, initialDraft })
  );
  return { holder, rendered };
}

describe('useSessionChangesReview verification state', () => {
  beforeEach(() => {
    mocks.getWorktreeFile.mockReset();
    mocks.sendMessage.mockReset();
    dialogs.requests.length = 0;
  });

  it('clears an unapplied status when the comment is edited onto the current capture', async () => {
    mocks.getWorktreeFile.mockResolvedValue(fileResult(NEXT_SNAPSHOT));
    const draft = staleDraft();
    const { holder } = await mount(NEXT_SNAPSHOT, draft);
    await waitFor(() => current(holder).result.unappliedCommentIds.has('comment-1'));

    act(() => {
      current(holder).result.openComment({ side: 'additions', lineNumber: 2 });
    });
    expect(current(holder).result.commentTarget?.existingId).toBe('comment-1');

    act(() => {
      current(holder).result.submitComment('Updated text.');
    });
    const { result, draft: nextDraft } = current(holder);
    expect(result.unappliedCommentIds.has('comment-1')).toBe(false);
    expect(nextDraft.comments[0]?.anchor.capture.revision).toBe(5);
  });

  it('clears an unapplied status when the snapshot settles back to the comment capture', async () => {
    mocks.getWorktreeFile.mockResolvedValue(fileResult(NEXT_SNAPSHOT));
    const draft = staleDraft();
    const { holder, rendered } = await mount(NEXT_SNAPSHOT, draft);
    await waitFor(() => current(holder).result.unappliedCommentIds.has('comment-1'));

    act(() => {
      rendered.renderer.update(
        createElement(
          QueryClientProvider,
          { client: rendered.queryClient },
          createElement(Probe, { holder, snapshot: BASE_SNAPSHOT, initialDraft: draft })
        )
      );
    });
    expect(current(holder).result.unappliedCommentIds.has('comment-1')).toBe(false);
  });

  it('discards an in-flight send verification when the review is discarded', async () => {
    mocks.getWorktreeFile.mockResolvedValueOnce(fileResult(NEXT_SNAPSHOT));
    const draft = staleDraft();
    const { holder } = await mount(NEXT_SNAPSHOT, draft);
    await waitFor(() => current(holder).result.unappliedCommentIds.has('comment-1'));

    const pending = Promise.withResolvers<SessionChangesFileResult>();
    mocks.getWorktreeFile.mockReturnValueOnce(pending.promise);
    act(() => {
      current(holder).result.sendReview();
    });
    expect(current(holder).result.verifyingCommentIds.has('comment-1')).toBe(true);

    act(() => {
      current(holder).result.discardReview();
    });
    const request = dialogs.requests[0];
    if (request === undefined) {
      throw new Error('expected a confirm request');
    }
    act(() => {
      request.onConfirm();
    });
    await act(async () => {
      pending.resolve(fileResult(NEXT_SNAPSHOT));
      await pending.promise;
    });
    await act(async () => {
      await Promise.resolve();
    });

    const { result, draft: nextDraft } = current(holder);
    expect(result.sendError).toBeUndefined();
    expect(result.unappliedCommentIds.size).toBe(0);
    expect(nextDraft.comments).toHaveLength(0);
  });
});
