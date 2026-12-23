import { createElement, type Dispatch, type SetStateAction, useMemo, useState } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type SessionChangesDraft,
  type SessionChangesFileResult,
  type SessionChangesSnapshot,
  sessionChangesStaleCommentIds,
} from '@/lib/session-changes-review';
import { type WorktreeReviewComment } from '@kilocode/app-shared/worktree-review';

import { useSessionChangesReview } from './use-session-changes-review';

const requests = vi.hoisted(() => ({
  getWorktreeFile: vi.fn(),
}));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'generated-id' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/lib/trpc', () => {
  const cloud = {
    getWorktreeFile: { query: requests.getWorktreeFile },
    sendMessage: { mutate: vi.fn() },
  };
  return {
    trpcClient: { cloudAgentNext: cloud, organizations: { cloudAgentNext: cloud } },
  };
});

const SESSION_ID = 'workspace_00000000-0000-4000-8000-000000000000';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

const REFRESHED_PATCH = [
  '@@ -1,3 +1,4 @@',
  ' one',
  '+inserted',
  '-two',
  '+three',
  ' four',
  '',
].join('\n');

function snapshot(revision: number, capturedAt: string): SessionChangesSnapshot {
  return {
    schemaVersion: 2,
    capturedAt,
    revision,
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
        revision,
      },
    ],
  };
}

const OLD_SNAPSHOT = snapshot(4, '2026-11-12T10:00:00.000Z');
const NEW_SNAPSHOT = snapshot(5, '2026-11-12T11:00:00.000Z');

const OLD_COMMENT: WorktreeReviewComment = {
  id: 'comment-one',
  anchor: {
    capture: {
      userId: 'user-one',
      organizationId: undefined,
      workspaceScope: `worktree:${WORKTREE_ID}`,
      sourceCloudAgentSessionId: SESSION_ID,
      revision: 4,
      capturedAt: OLD_SNAPSHOT.capturedAt,
      comparison: OLD_SNAPSHOT.comparison,
    },
    path: 'src/app.ts',
    range: { side: 'additions', startLine: 2, endLine: 2 },
    quote: {
      source: 'saved-patch',
      lines: [{ lineNumber: 2, kind: 'addition', text: 'three\n' }],
    },
  },
  text: 'Keep this line.',
};

function refreshedFile(): SessionChangesFileResult {
  return {
    status: 'available',
    file: {
      schemaVersion: 1,
      revision: 5,
      path: 'src/app.ts',
      diff: { status: 'available', patch: REFRESHED_PATCH },
      content: { status: 'unavailable', reason: 'too_large' },
    },
    capturedAt: NEW_SNAPSHOT.capturedAt,
    comparison: NEW_SNAPSHOT.comparison,
  };
}

type HookResult = ReturnType<typeof useSessionChangesReview>;

type ProbeState = {
  draft: SessionChangesDraft;
  setDraft: Dispatch<SetStateAction<SessionChangesDraft>>;
  review: HookResult;
  staleCommentIds: ReadonlySet<string>;
};

function Probe({
  holder,
  initialDraft,
  activeSnapshot,
}: {
  holder: { current: ProbeState | null };
  initialDraft: SessionChangesDraft;
  activeSnapshot: SessionChangesSnapshot;
}) {
  const [draft, setDraft] = useState(initialDraft);
  const staleCommentIds = useMemo(
    () =>
      sessionChangesStaleCommentIds({
        draft,
        snapshot: activeSnapshot,
        userId: 'user-one',
        organizationId: undefined,
        cloudAgentSessionId: SESSION_ID,
        worktreeId: WORKTREE_ID,
      }),
    [draft, activeSnapshot]
  );
  const review = useSessionChangesReview({
    draft,
    setDraft,
    cloudAgentSessionId: SESSION_ID,
    organizationId: undefined,
    userId: 'user-one',
    worktreeId: WORKTREE_ID,
    snapshot: activeSnapshot,
    mode: 'code',
    model: 'kilo/x',
    variant: undefined,
    openFile: null,
    patchState: null,
    capture: null,
    commentsForFile: [],
    staleCommentIds,
  });
  holder.current = { draft, setDraft, review, staleCommentIds };
  return null;
}

function current(holder: { current: ProbeState | null }): ProbeState {
  const value = holder.current;
  if (!value) {
    throw new Error('probe did not render');
  }
  return value;
}

let unmount: (() => void) | undefined = undefined;

afterEach(() => {
  unmount?.();
  unmount = undefined;
  requests.getWorktreeFile.mockReset();
});

async function mount(initialDraft?: SessionChangesDraft) {
  const holder: { current: ProbeState | null } = { current: null };
  const mounted = await renderWithProviders(
    createElement(Probe, {
      holder,
      initialDraft: initialDraft ?? { comments: [OLD_COMMENT] },
      activeSnapshot: NEW_SNAPSHOT,
    })
  );
  unmount = mounted.unmount;
  return holder;
}

describe('useSessionChangesReview background verification', () => {
  it('re-anchors a matching stale comment into the draft and clears the send block', async () => {
    const pending = Promise.withResolvers<SessionChangesFileResult>();
    requests.getWorktreeFile.mockReturnValue(pending.promise);
    const holder = await mount();
    expect(current(holder).staleCommentIds.size).toBe(1);

    await act(async () => {
      pending.resolve(refreshedFile());
      await Promise.resolve();
    });
    await waitFor(() => current(holder).staleCommentIds.size === 0);

    expect(requests.getWorktreeFile).toHaveBeenCalledTimes(1);
    expect(requests.getWorktreeFile).toHaveBeenCalledWith({
      cloudAgentSessionId: SESSION_ID,
      path: 'src/app.ts',
      expectedRevision: 5,
    });
    const updated = current(holder).draft.comments[0];
    expect(updated?.anchor.capture.revision).toBe(5);
    expect(updated?.anchor.range).toEqual({ side: 'additions', startLine: 3, endLine: 3 });
    expect(updated?.text).toBe('Keep this line.');
  });

  it('enters the retryable unverified state on a failed fetch and verifies on retry', async () => {
    requests.getWorktreeFile
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(refreshedFile());
    const holder = await mount();

    await waitFor(() => current(holder).review.verification.status === 'unverified');
    expect(current(holder).staleCommentIds.size).toBe(1);
    expect(current(holder).draft.comments[0]?.anchor.capture.revision).toBe(4);

    await act(async () => {
      current(holder).review.retryVerification();
      await Promise.resolve();
    });
    await waitFor(() => current(holder).staleCommentIds.size === 0);

    expect(requests.getWorktreeFile).toHaveBeenCalledTimes(2);
    expect(current(holder).draft.comments[0]?.anchor.capture.revision).toBe(5);
  });

  it('preserves a concurrent text edit while applying a completed re-anchor', async () => {
    const pending = Promise.withResolvers<SessionChangesFileResult>();
    requests.getWorktreeFile.mockReturnValue(pending.promise);
    const holder = await mount();
    await waitFor(() => current(holder).review.verification.status === 'verifying');

    await act(async () => {
      current(holder).setDraft({
        comments: [{ ...OLD_COMMENT, text: 'Edited while verifying.' }],
      });
      await Promise.resolve();
    });
    await act(async () => {
      pending.resolve(refreshedFile());
      await Promise.resolve();
    });
    await waitFor(() => current(holder).staleCommentIds.size === 0);

    expect(current(holder).draft.comments[0]?.text).toBe('Edited while verifying.');
    expect(current(holder).draft.comments[0]?.anchor.capture.revision).toBe(5);
  });

  it('does not apply a stale response after the comment is removed', async () => {
    const pending = Promise.withResolvers<SessionChangesFileResult>();
    requests.getWorktreeFile.mockReturnValue(pending.promise);
    const holder = await mount();
    await waitFor(() => current(holder).review.verification.status === 'verifying');

    await act(async () => {
      current(holder).setDraft({ comments: [] });
      await Promise.resolve();
    });
    await act(async () => {
      pending.resolve(refreshedFile());
      await Promise.resolve();
    });

    expect(current(holder).draft.comments).toEqual([]);
    expect(current(holder).staleCommentIds.size).toBe(0);
  });
});
