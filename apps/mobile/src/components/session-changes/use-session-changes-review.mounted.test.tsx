/* eslint-disable max-lines -- background verification, unapplied blocking, retry and send-time re-verification share one hook harness. */
import { createElement, useState } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesReview } from '@/components/session-changes/use-session-changes-review';
import {
  buildSessionChangesReviewPrompt,
  EMPTY_SESSION_CHANGES_DRAFT,
  sessionChangesAnchorForLine,
  sessionChangesCaptureForFile,
  type SessionChangesDraft,
  type SessionChangesFilePatch,
  type SessionChangesFileResult,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';
import type * as SessionChangesReviewModule from '@/lib/session-changes-review';

const requests = vi.hoisted(() => ({
  getWorktreeFile: vi.fn(),
  sendMessage: vi.fn(),
}));

const messageIds = vi.hoisted(() => ({ generate: vi.fn(() => 'msg-fresh') }));

vi.mock('@kilocode/cloud-agent-sdk/message-id', () => ({
  generateMessageId: messageIds.generate,
}));

const quoteIndex = vi.hoisted(() => ({ calls: vi.fn() }));

vi.mock('@/lib/session-changes-review', async importOriginal => {
  const original = await importOriginal<typeof SessionChangesReviewModule>();
  return {
    ...original,
    sessionChangesQuoteLineIndexFromPatch: (patch: string) => {
      quoteIndex.calls(patch);
      return original.sessionChangesQuoteLineIndexFromPatch(patch);
    },
  };
});

vi.mock('@/lib/trpc', () => {
  const cloud = {
    getWorktreeFile: { query: requests.getWorktreeFile },
    sendMessage: { mutate: requests.sendMessage },
  };
  return {
    trpcClient: { cloudAgentNext: cloud, organizations: { cloudAgentNext: cloud } },
  };
});

const dialogs = vi.hoisted(() => ({ confirm: vi.fn() }));

vi.mock('expo-crypto', () => ({ randomUUID: () => 'generated-comment-id' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: dialogs.confirm, dialog: null }),
}));
vi.mock('@/components/agents/mode-normalize', () => ({
  normalizeAgentMode: (mode: string) => mode,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const SOURCE_SESSION = 'workspace_00000000-0000-4000-8000-000000000000';
const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
const BUMPED_PATCH = ['@@ -1,2 +1,4 @@', ' one', '+zero', '-two', '+three', ' four', ''].join('\n');
const CHANGED_PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+other', ' four', ''].join('\n');

const OLD_SNAPSHOT: SessionChangesSnapshot = {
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

const BUMPED_SNAPSHOT: SessionChangesSnapshot = {
  ...OLD_SNAPSHOT,
  capturedAt: '2026-11-12T11:30:00.000Z',
  revision: 5,
  files: OLD_SNAPSHOT.files.map(file => ({ ...file, revision: 5 })),
};

const NEXT_SNAPSHOT: SessionChangesSnapshot = {
  ...OLD_SNAPSHOT,
  capturedAt: '2026-11-12T12:45:00.000Z',
  revision: 6,
  files: OLD_SNAPSHOT.files.map(file => ({ ...file, revision: 6 })),
};

function oldCapture() {
  const capture = sessionChangesCaptureForFile({
    userId: 'user-one',
    organizationId: undefined,
    cloudAgentSessionId: SOURCE_SESSION,
    worktreeId: WORKTREE_ID,
    snapshot: OLD_SNAPSHOT,
    file: { path: 'src/app.ts' },
  });
  if (capture === null) {
    throw new Error('expected a capture');
  }
  return capture;
}

function oldDraft(): SessionChangesDraft {
  const anchored = sessionChangesAnchorForLine({
    capture: oldCapture(),
    path: 'src/app.ts',
    patch: PATCH,
    line: { side: 'additions', lineNumber: 2 },
  });
  if (!anchored.ok) {
    throw new Error(anchored.error);
  }
  return {
    comments: [
      { id: 'comment-one', anchor: anchored.anchor, text: 'first comment' },
      { id: 'comment-two', anchor: anchored.anchor, text: 'second comment' },
    ],
  };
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
    capturedAt: OLD_SNAPSHOT.capturedAt,
    comparison: OLD_SNAPSHOT.comparison,
  };
}

function deferredFileResult() {
  const deferred = Promise.withResolvers<SessionChangesFileResult>();
  return { promise: deferred.promise, resolve: deferred.resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    // eslint-disable-next-line no-await-in-loop -- each step resumes one awaited verification frame
    await Promise.resolve();
  }
}

type HookResult = ReturnType<typeof useSessionChangesReview>;
type ReviewContext = {
  openFile: SessionChangesSnapshot['files'][number] | null;
  patchState: SessionChangesFilePatch | null;
  capture: ReturnType<typeof oldCapture> | null;
};
type Holder = {
  current: HookResult | null;
  draft: SessionChangesDraft | null;
  rejectClear: boolean;
  setDraft: (draft: SessionChangesDraft) => Promise<boolean>;
  setSnapshot: (snapshot: SessionChangesSnapshot) => void;
  setOrganizationId: (organizationId: string | undefined) => void;
  setReviewContext: (context: ReviewContext) => void;
};

function Probe({ holder, initialDraft }: { holder: Holder; initialDraft: SessionChangesDraft }) {
  const [draft, setDraftState] = useState(initialDraft);
  const setDraft = (nextDraft: SessionChangesDraft): Promise<boolean> => {
    if (holder.rejectClear && nextDraft.comments.length === 0) {
      return Promise.resolve(false);
    }
    setDraftState(nextDraft);
    return Promise.resolve(true);
  };
  const [snapshot, setSnapshot] = useState<SessionChangesSnapshot | null>(OLD_SNAPSHOT);
  const [organizationId, setOrganizationId] = useState<string | undefined>(undefined);
  const [reviewContext, setReviewContextState] = useState<ReviewContext>({
    openFile: null,
    patchState: null,
    capture: null,
  });
  holder.draft = draft;
  holder.setDraft = setDraft;
  holder.setSnapshot = setSnapshot;
  holder.setOrganizationId = setOrganizationId;
  holder.setReviewContext = setReviewContextState;
  holder.current = useSessionChangesReview({
    draft,
    setDraft,
    snapshot,
    cloudAgentSessionId: SOURCE_SESSION,
    organizationId,
    userId: 'user-one',
    worktreeId: WORKTREE_ID,
    mode: 'code',
    model: 'kilo/model',
    variant: undefined,
    openFile: reviewContext.openFile,
    patchState: reviewContext.patchState,
    capture: reviewContext.capture,
    commentsForFile: [],
  });
  return null;
}

function current(holder: Holder): HookResult {
  const value = holder.current;
  if (value === null) {
    throw new Error('hook did not render');
  }
  return value;
}

function currentDraft(holder: Holder): SessionChangesDraft {
  const value = holder.draft;
  if (value === null) {
    throw new Error('draft did not render');
  }
  return value;
}

async function mount(initialDraft: SessionChangesDraft) {
  const holder: Holder = {
    current: null,
    draft: null,
    rejectClear: false,
    setDraft: () => Promise.resolve(true),
    setSnapshot: () => undefined,
    setOrganizationId: () => undefined,
    setReviewContext: () => undefined,
  };
  const mounted = await renderWithProviders(createElement(Probe, { holder, initialDraft }));
  return { holder, ...mounted };
}

function refreshSnapshot(holder: Holder, snapshot: SessionChangesSnapshot): void {
  act(() => {
    holder.setSnapshot(snapshot);
  });
}

function reviewContextFor(patch: string): ReviewContext {
  const openFile = OLD_SNAPSHOT.files[0];
  if (openFile === undefined) {
    throw new Error('expected a snapshot file');
  }
  return { openFile, patchState: { status: 'available', patch }, capture: oldCapture() };
}

function setReviewContext(holder: Holder, context: ReviewContext): void {
  act(() => {
    holder.setReviewContext(context);
  });
}

beforeEach(() => {
  requests.getWorktreeFile.mockReset();
  requests.sendMessage.mockReset();
  requests.sendMessage.mockResolvedValue({});
  dialogs.confirm.mockReset();
  quoteIndex.calls.mockReset();
  messageIds.generate.mockClear();
  messageIds.generate.mockReturnValue('msg-fresh');
});

function openWithPreparsedQuote(
  holder: Holder,
  quoteLine: NonNullable<Parameters<HookResult['openComment']>[0]['quoteLine']>
): void {
  act(() => {
    current(holder).openComment({ side: 'additions', lineNumber: 2, quoteLine });
  });
}

describe('useSessionChangesReview comment anchoring', () => {
  it('uses a pre-parsed quote line from the current patch when tapping a line', async () => {
    const { holder, unmount } = await mount(EMPTY_SESSION_CHANGES_DRAFT);
    try {
      setReviewContext(holder, reviewContextFor(PATCH));
      openWithPreparsedQuote(holder, {
        patch: PATCH,
        line: { lineNumber: 2, kind: 'addition', text: 'three\n' },
      });
      expect(current(holder).commentTarget?.anchor.quote.lines).toEqual([
        { lineNumber: 2, kind: 'addition', text: 'three\n' },
      ]);
      expect(quoteIndex.calls).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('ignores a quote line from another patch and resolves the current one', async () => {
    const { holder, unmount } = await mount(EMPTY_SESSION_CHANGES_DRAFT);
    try {
      setReviewContext(holder, reviewContextFor(PATCH));
      openWithPreparsedQuote(holder, {
        patch: CHANGED_PATCH,
        line: { lineNumber: 2, kind: 'addition', text: 'other\n' },
      });
      expect(current(holder).commentTarget?.anchor.quote.lines[0]?.text).toBe('three\n');
      expect(quoteIndex.calls).toHaveBeenCalledTimes(1);
      expect(quoteIndex.calls).toHaveBeenCalledWith(PATCH);
    } finally {
      unmount();
    }
  });

  it('caches the patch quote index and invalidates it for new or unavailable patches', async () => {
    const { holder, unmount } = await mount(EMPTY_SESSION_CHANGES_DRAFT);
    try {
      setReviewContext(holder, reviewContextFor(PATCH));
      act(() => {
        current(holder).openComment({ side: 'additions', lineNumber: 2 });
      });
      expect(current(holder).commentTarget?.anchor.quote.lines[0]?.text).toBe('three\n');
      expect(quoteIndex.calls).toHaveBeenCalledTimes(1);

      act(() => {
        current(holder).openComment({ side: 'additions', lineNumber: 2 });
      });
      expect(quoteIndex.calls).toHaveBeenCalledTimes(1);

      act(() => {
        current(holder).cancelComment();
      });
      setReviewContext(holder, {
        ...reviewContextFor(PATCH),
        patchState: { status: 'unavailable', reason: 'binary' },
      });
      act(() => {
        current(holder).openComment({ side: 'additions', lineNumber: 2 });
      });
      expect(current(holder).commentTarget).toBeNull();
      expect(quoteIndex.calls).toHaveBeenCalledTimes(1);

      setReviewContext(holder, reviewContextFor(PATCH));
      act(() => {
        current(holder).openComment({ side: 'additions', lineNumber: 2 });
      });
      expect(current(holder).commentTarget?.anchor.quote.lines[0]?.text).toBe('three\n');
      expect(quoteIndex.calls).toHaveBeenCalledTimes(2);

      setReviewContext(holder, reviewContextFor(CHANGED_PATCH));
      act(() => {
        current(holder).openComment({ side: 'additions', lineNumber: 2 });
      });
      expect(current(holder).commentTarget?.anchor.quote.lines[0]?.text).toBe('other\n');
      expect(quoteIndex.calls).toHaveBeenCalledTimes(3);
      expect(quoteIndex.calls).toHaveBeenNthCalledWith(1, PATCH);
      expect(quoteIndex.calls).toHaveBeenNthCalledWith(2, PATCH);
      expect(quoteIndex.calls).toHaveBeenNthCalledWith(3, CHANGED_PATCH);
    } finally {
      unmount();
    }
  });
});

describe('useSessionChangesReview draft clearing', () => {
  it('keeps the last comment when removing it cannot clear the stored draft', async () => {
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      await act(async () => {
        current(holder).removeComment('comment-one');
        await flushMicrotasks();
      });
      expect(currentDraft(holder).comments.map(comment => comment.id)).toEqual(['comment-two']);
      holder.rejectClear = true;
      await act(async () => {
        current(holder).removeComment('comment-two');
        await flushMicrotasks();
      });
      expect(current(holder).sendError).toBe('agentChat.newSession.discardFailed');
      expect(currentDraft(holder).comments.map(comment => comment.id)).toEqual(['comment-two']);
    } finally {
      unmount();
    }
  });

  it('keeps the sent review visible and surfaces failure when clearing the draft fails', async () => {
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      holder.rejectClear = true;
      act(() => {
        current(holder).setReviewOpen(true);
      });
      await act(async () => {
        await current(holder).sendReview();
        await flushMicrotasks();
      });
      await waitFor(() => requests.sendMessage.mock.calls.length === 1);
      await waitFor(() => current(holder).sendError === 'agentChat.newSession.discardFailed');
      expect(current(holder).sent).toBe(false);
      expect(current(holder).reviewOpen).toBe(true);
      expect(currentDraft(holder).comments).toEqual(draft.comments);
      expect(currentDraft(holder).pendingSend?.messageId).toBe('msg-fresh');
    } finally {
      unmount();
    }
  });

  it('keeps the review open and surfaces failure when clearing the draft fails', async () => {
    dialogs.confirm.mockImplementation((options: { onConfirm: () => void }) => {
      options.onConfirm();
    });
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      holder.rejectClear = true;
      act(() => {
        current(holder).setReviewOpen(true);
      });
      await act(async () => {
        current(holder).discardReview();
        await flushMicrotasks();
      });
      expect(current(holder).sendError).toBe('agentChat.newSession.discardFailed');
      expect(currentDraft(holder)).toEqual(draft);
      expect(current(holder).reviewOpen).toBe(true);
    } finally {
      unmount();
    }
  });
});

describe('useSessionChangesReview send identity', () => {
  it('reuses the persisted pending send id after a remount', async () => {
    const draft = oldDraft();
    const built = buildSessionChangesReviewPrompt(draft);
    if (!built.ok) {
      throw new Error(built.error);
    }
    const restored = {
      ...draft,
      pendingSend: { prompt: built.prompt, messageId: 'msg-restored' },
    };
    requests.sendMessage.mockResolvedValue({});
    const { holder, unmount } = await mount(restored);
    try {
      refreshSnapshot(holder, OLD_SNAPSHOT);
      await act(async () => {
        await current(holder).sendReview();
      });
      await waitFor(() => requests.sendMessage.mock.calls.length === 1);
      const input = requests.sendMessage.mock.calls[0]?.[0] as { messageId: string };
      expect(input.messageId).toBe('msg-restored');
      expect(messageIds.generate).not.toHaveBeenCalled();
      await waitFor(() => currentDraft(holder).comments.length === 0);
    } finally {
      unmount();
    }
  });
});

describe('useSessionChangesReview verification', () => {
  it('re-anchors stale comments in the background and groups their reads', async () => {
    requests.getWorktreeFile.mockResolvedValue(fileResult(BUMPED_PATCH));
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() =>
        currentDraft(holder).comments.every(comment => comment.anchor.capture.revision === 5)
      );

      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(1);
      expect(requests.getWorktreeFile).toHaveBeenCalledWith({
        cloudAgentSessionId: SOURCE_SESSION,
        path: 'src/app.ts',
        expectedRevision: 5,
      });
      for (const comment of currentDraft(holder).comments) {
        expect(comment.anchor.range).toEqual({ side: 'additions', startLine: 3, endLine: 3 });
      }
      expect(current(holder).commentStatuses.size).toBe(0);
    } finally {
      unmount();
    }
  });

  it('marks a comment unapplied when its quote no longer applies and blocks sending', async () => {
    requests.getWorktreeFile.mockResolvedValue(fileResult(CHANGED_PATCH));
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(
        () =>
          current(holder).commentStatuses.get('comment-one') === 'unapplied' &&
          current(holder).commentStatuses.get('comment-two') === 'unapplied'
      );

      await act(async () => {
        await current(holder).sendReview();
      });
      await waitFor(
        () => current(holder).sendError === 'agentChat.sessionChanges.commentsNotApplied'
      );
      expect(requests.sendMessage).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('keeps a failed verification retryable and re-anchors on retry', async () => {
    requests.getWorktreeFile.mockRejectedValueOnce(new Error('offline'));
    requests.getWorktreeFile.mockResolvedValue(fileResult(BUMPED_PATCH));
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => current(holder).commentStatuses.get('comment-one') === 'unverified');

      await act(() => {
        current(holder).retryVerification();
      });
      await waitFor(() =>
        currentDraft(holder).comments.every(comment => comment.anchor.capture.revision === 5)
      );
      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(2);
      expect(current(holder).commentStatuses.size).toBe(0);
    } finally {
      unmount();
    }
  });

  it('re-verifies before sending and sends the re-anchored comment', async () => {
    requests.getWorktreeFile.mockRejectedValueOnce(new Error('offline'));
    requests.getWorktreeFile.mockResolvedValue(fileResult(BUMPED_PATCH));
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => current(holder).commentStatuses.get('comment-one') === 'unverified');

      await act(async () => {
        await current(holder).sendReview();
      });
      await waitFor(() => requests.sendMessage.mock.calls.length === 1);
      const input = requests.sendMessage.mock.calls[0]?.[0] as {
        payload: { prompt: string };
      };
      expect(input.payload.prompt).toContain('"startLine": 3');
      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(2);
      await waitFor(() => currentDraft(holder).comments.length === 0);
    } finally {
      unmount();
    }
  });

  it('blocks sending while verification still cannot complete', async () => {
    requests.getWorktreeFile.mockRejectedValue(new Error('offline'));
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => current(holder).commentStatuses.get('comment-one') === 'unverified');
      await act(async () => {
        await current(holder).sendReview();
      });
      await waitFor(
        () => current(holder).sendError === 'agentChat.sessionChanges.commentsUnverified'
      );
      expect(requests.sendMessage).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('keeps send verification alive when a background refresh supersedes it', async () => {
    const background = deferredFileResult();
    const send = deferredFileResult();
    const laterBackground = deferredFileResult();
    requests.getWorktreeFile
      .mockReturnValueOnce(background.promise)
      .mockReturnValueOnce(send.promise)
      .mockReturnValue(laterBackground.promise);
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 1);

      let sendPromise = Promise.resolve();
      await act(async () => {
        sendPromise = current(holder).sendReview();
        await flushMicrotasks();
      });
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 2);

      await act(async () => {
        current(holder).setReviewOpen(true);
        await flushMicrotasks();
      });
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 3);

      await act(async () => {
        send.resolve(fileResult(BUMPED_PATCH));
        await sendPromise;
      });
      await waitFor(() => requests.sendMessage.mock.calls.length === 1);
      const input = requests.sendMessage.mock.calls[0]?.[0] as {
        payload: { prompt: string };
      };
      expect(input.payload.prompt).toContain('"startLine": 3');
      await waitFor(() => currentDraft(holder).comments.length === 0);
      expect(current(holder).sendError).toBeUndefined();
    } finally {
      unmount();
    }
  });

  it('invalidates in-flight verification when the session scope changes', async () => {
    const pending = deferredFileResult();
    requests.getWorktreeFile.mockReturnValue(pending.promise);
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 1);

      act(() => {
        holder.setOrganizationId('org_other');
      });
      await waitFor(
        () =>
          current(holder).commentStatuses.get('comment-one') === 'unverified' &&
          current(holder).commentStatuses.get('comment-two') === 'unverified'
      );

      await act(async () => {
        pending.resolve(fileResult(BUMPED_PATCH));
        await flushMicrotasks();
      });
      expect(
        currentDraft(holder).comments.every(comment => comment.anchor.capture.revision === 4)
      ).toBe(true);
      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
    }
  });

  it('invalidates send verification when the snapshot revision changes mid-check', async () => {
    const background = deferredFileResult();
    const send = deferredFileResult();
    const laterBackground = deferredFileResult();
    requests.getWorktreeFile
      .mockReturnValueOnce(background.promise)
      .mockReturnValueOnce(send.promise)
      .mockReturnValue(laterBackground.promise);
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 1);

      let sendPromise = Promise.resolve();
      await act(async () => {
        sendPromise = current(holder).sendReview();
        await flushMicrotasks();
      });
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 2);

      refreshSnapshot(holder, NEXT_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 3);

      await act(async () => {
        send.resolve(fileResult(BUMPED_PATCH));
        await sendPromise;
      });
      expect(requests.sendMessage).not.toHaveBeenCalled();
      expect(
        currentDraft(holder).comments.every(comment => comment.anchor.capture.revision === 4)
      ).toBe(true);
      expect(current(holder).sendError).toBe('agentChat.sessionChanges.commentsUnverified');
    } finally {
      unmount();
    }
  });

  it('keeps a removal queued while background verification is pending', async () => {
    const pending = deferredFileResult();
    requests.getWorktreeFile.mockReturnValueOnce(pending.promise);
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 1);

      await act(async () => {
        current(holder).removeComment('comment-two');
        pending.resolve(fileResult(BUMPED_PATCH));
        await flushMicrotasks();
      });
      await waitFor(
        () =>
          currentDraft(holder).comments.length === 1 &&
          currentDraft(holder).comments[0]?.anchor.capture.revision === 5
      );
      expect(currentDraft(holder).comments[0]?.id).toBe('comment-one');
    } finally {
      unmount();
    }
  });

  it('does not resurrect comments discarded while verification is pending', async () => {
    const pending = deferredFileResult();
    requests.getWorktreeFile.mockReturnValueOnce(pending.promise);
    dialogs.confirm.mockImplementation((options: { onConfirm: () => void }) => {
      options.onConfirm();
    });
    const draft = oldDraft();
    const { holder, unmount } = await mount(draft);
    try {
      refreshSnapshot(holder, BUMPED_SNAPSHOT);
      await waitFor(() => requests.getWorktreeFile.mock.calls.length === 1);

      await act(async () => {
        current(holder).discardReview();
        pending.resolve(fileResult(BUMPED_PATCH));
        await flushMicrotasks();
      });
      await waitFor(() => currentDraft(holder).comments.length === 0);
      expect(current(holder).commentStatuses.size).toBe(0);
    } finally {
      unmount();
    }
  });
});
