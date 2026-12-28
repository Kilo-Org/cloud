import { createElement, useState } from 'react';
import { act } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesFile } from '@/components/session-changes/use-session-changes-file';
import {
  EMPTY_SESSION_CHANGES_DRAFT,
  type SessionChangesDraft,
  type SessionChangesFile,
  type SessionChangesFileResult,
  type SessionChangesSnapshot,
} from '@/lib/session-changes-review';

const requests = vi.hoisted(() => ({
  getWorktreeFile: vi.fn(),
}));

vi.mock('@/lib/trpc', () => {
  const cloud = {
    getWorktreeFile: { query: requests.getWorktreeFile },
  };
  return {
    trpcClient: { cloudAgentNext: cloud, organizations: { cloudAgentNext: cloud } },
  };
});

const SOURCE_SESSION = 'workspace_00000000-0000-4000-8000-000000000000';
const PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+three', ' four', ''].join('\n');
const NEXT_PATCH = ['@@ -1,2 +1,4 @@', ' one', '+zero', '-two', '+three', ' four', ''].join('\n');
const OTHER_PATCH = ['@@ -1,2 +1,3 @@', ' one', '-two', '+other', ' four', ''].join('\n');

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
    {
      path: 'src/other.ts',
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

function sessionChangesFilePatch(
  path: string,
  patch: string,
  revision: number
): SessionChangesFileResult {
  return {
    status: 'available',
    file: {
      schemaVersion: 1,
      revision,
      path,
      diff: { status: 'available', patch },
      content: { status: 'unavailable', reason: 'too_large' },
    },
    capturedAt: SNAPSHOT.capturedAt,
    comparison: SNAPSHOT.comparison,
  };
}

type HookResult = ReturnType<typeof useSessionChangesFile>;
type Holder = {
  current: HookResult | null;
  setTick: (tick: number) => void;
  setSnapshot: (snapshot: SessionChangesSnapshot) => void;
  setOpenFile: (file: SessionChangesFile | null) => void;
  setDraft: (draft: SessionChangesDraft) => void;
};

function Probe({ holder }: { holder: Holder }) {
  const [, setTick] = useState(0);
  const [snapshot, setSnapshot] = useState<SessionChangesSnapshot | null>(SNAPSHOT);
  const [openFile, setOpenFile] = useState<SessionChangesFile | null>(SNAPSHOT.files[0] ?? null);
  const [draft, setDraft] = useState<SessionChangesDraft>(EMPTY_SESSION_CHANGES_DRAFT);
  holder.setTick = setTick;
  holder.setSnapshot = setSnapshot;
  holder.setOpenFile = setOpenFile;
  holder.setDraft = setDraft;
  holder.current = useSessionChangesFile({
    openFile,
    snapshot,
    changesKey: ['session', SOURCE_SESSION],
    cloudAgentSessionId: SOURCE_SESSION,
    organizationId: undefined,
    userId: 'user-one',
    worktreeId: 'worktree-one',
    draft,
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

async function mount() {
  const holder: Holder = {
    current: null,
    setTick: () => undefined,
    setSnapshot: () => undefined,
    setOpenFile: () => undefined,
    setDraft: () => undefined,
  };
  const mounted = await renderWithProviders(createElement(Probe, { holder }));
  await waitFor(() => current(holder).patchState?.status === 'available');
  return { holder, ...mounted };
}

beforeEach(() => {
  requests.getWorktreeFile.mockReset();
});

describe('useSessionChangesFile patchState', () => {
  it('keeps patchState identity across unrelated renders', async () => {
    requests.getWorktreeFile.mockResolvedValue(sessionChangesFilePatch('src/app.ts', PATCH, 4));
    const { holder, unmount } = await mount();
    try {
      const first = current(holder).patchState;
      expect(first).toEqual({ status: 'available', patch: PATCH });

      act(() => {
        holder.setDraft({ comments: [] });
      });
      expect(current(holder).patchState).toBe(first);

      act(() => {
        holder.setTick(1);
      });
      expect(current(holder).patchState).toBe(first);
      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
    }
  });

  it('updates patchState when the snapshot revision or opened file changes', async () => {
    requests.getWorktreeFile
      .mockResolvedValueOnce(sessionChangesFilePatch('src/app.ts', PATCH, 4))
      .mockResolvedValueOnce(sessionChangesFilePatch('src/app.ts', NEXT_PATCH, 5))
      .mockResolvedValueOnce(sessionChangesFilePatch('src/other.ts', OTHER_PATCH, 5));
    const { holder, unmount } = await mount();
    try {
      const first = current(holder).patchState;

      const bumped: SessionChangesSnapshot = {
        ...SNAPSHOT,
        revision: 5,
        files: SNAPSHOT.files.map(file => {
          const updated = structuredClone(file);
          updated.revision = 5;
          return updated;
        }),
      };
      act(() => {
        holder.setSnapshot(bumped);
      });
      await waitFor(() => {
        const value = current(holder).patchState;
        return value?.status === 'available' && value.patch === NEXT_PATCH;
      });
      const second = current(holder).patchState;
      expect(second).not.toBe(first);

      act(() => {
        holder.setOpenFile(bumped.files[1] ?? null);
      });
      await waitFor(() => {
        const value = current(holder).patchState;
        return value?.status === 'available' && value.patch === OTHER_PATCH;
      });
      expect(current(holder).patchState).not.toBe(second);
      expect(requests.getWorktreeFile).toHaveBeenCalledTimes(3);
    } finally {
      unmount();
    }
  });
});
