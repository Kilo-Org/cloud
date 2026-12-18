import { describe, expect, it, vi } from 'vitest';
import {
  worktreeFileIdentity,
  worktreeFileRecordSchema,
  type WorktreeChangesFile,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  createWorktreeChanges,
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
  type WorktreeChangesContext,
} from './worktree-changes.js';

const context: WorktreeChangesContext = {
  session: { sessionId: 'workspace_test', kiloSessionId: 'kilo_test', directory: '/app' },
  ownerId: 'user_test',
  sandboxId: 'sandbox_test',
  provider: 'cloudflare',
  repository: { type: 'github', source: 'test/repo' },
  baseRef: 'refs/remotes/origin/main',
};
const comparison = { baseRef: context.baseRef, head: 'b'.repeat(40), mergeBase: 'a'.repeat(40) };

function file(scope?: WorktreeChangesFile['scope'], path = 'same.txt'): WorktreeChangesFile {
  return {
    path,
    ...(scope === undefined ? {} : { scope }),
    status: 'modified',
    additions: 1,
    deletions: 1,
    tracked: true,
    binary: false,
    countsComplete: true,
  };
}

function record(summary: WorktreeChangesFile, revision: number, text: string): WorktreeFileRecord {
  return {
    schemaVersion: 1,
    revision,
    path: summary.path,
    ...(summary.scope === undefined ? {} : { scope: summary.scope }),
    diff: { status: 'available', patch: text },
    content: { status: 'available', source: 'current', text },
  };
}

function fixture() {
  const values = new Map<string, unknown>();
  const calls = {
    get: [] as string[],
    put: [] as string[],
    delete: [] as string[],
    list: [] as string[],
  };
  let summaries = [file('uncommitted'), file('against-base-branch')];
  let texts = ['working', 'committed'];
  let invalidRecords = false;
  let omittedRecords = false;
  let recovery: WorktreeRecovery | undefined;
  const manager = createWorktreeChanges({
    storage: {
      kv: {
        get: key => {
          calls.get.push(key);
          return values.get(key);
        },
        put: (key, value) => {
          calls.put.push(key);
          values.set(key, value);
        },
        delete: key => {
          calls.delete.push(key);
          return values.delete(key);
        },
        list: ({ prefix }) => {
          calls.list.push(prefix);
          return [...values].filter(([key]) => key.startsWith(prefix));
        },
      },
      transactionSync: callback => callback(),
    },
    readContext: async () => context,
    requestCapture: async (_context, { revision }) => ({
      ok: true,
      result: {
        summary: { revision, comparison, files: summaries, truncated: false },
        files: summaries.map((summary, index) => {
          const saved = record(
            invalidRecords ? file(undefined, summary.path) : summary,
            revision,
            texts[index]
          );
          return omittedRecords
            ? {
                ...saved,
                diff: { status: 'omitted' as const, reason: 'binary' as const },
                content: { status: 'unavailable' as const, reason: 'binary' as const },
              }
            : saved;
        }),
        ...(recovery === undefined ? {} : { recovery }),
      },
    }),
    waitUntil: () => undefined,
  });
  return {
    manager,
    values,
    calls,
    resetCalls: () => {
      calls.get.length = 0;
      calls.put.length = 0;
      calls.delete.length = 0;
      calls.list.length = 0;
    },
    setRecovery: (next: WorktreeRecovery | undefined) => {
      recovery = next;
    },
    update: (files: WorktreeChangesFile[], content: string[], invalid = false) => {
      summaries = files;
      texts = content;
      invalidRecords = invalid;
    },
    omitPayloads: (next: boolean) => {
      omittedRecords = next;
    },
  };
}

describe('scoped worktree snapshot persistence', () => {
  it('persists and reads each scope independently and reuses only its unchanged revision', async () => {
    const { manager, values, update } = fixture();
    const initial = await manager.refresh();
    expect(initial.status).toBe('refreshed');
    expect(initial.snapshot?.files.map(file => file.revision)).toEqual([1, 1]);
    expect(values.size).toBe(3);
    for (const [scope, text] of [
      ['uncommitted', 'working'],
      ['against-base-branch', 'committed'],
    ] as const) {
      expect(manager.getFile({ path: 'same.txt', scope, expectedRevision: 1 })).toMatchObject({
        status: 'available',
        file: { scope, content: { text } },
      });
    }
    expect(manager.getFile({ path: 'same.txt', expectedRevision: 1 })).toEqual({
      status: 'no_longer_listed',
      currentRevision: 1,
    });
    update([file('uncommitted'), file('against-base-branch')], ['changed working', 'committed']);
    const refreshed = await manager.refresh();
    expect(refreshed.snapshot?.files.map(file => file.revision)).toEqual([2, 1]);
    expect(
      manager.getFile({ path: 'same.txt', scope: 'uncommitted', expectedRevision: 1 })
    ).toEqual({
      status: 'stale',
      currentRevision: 2,
    });
    expect(
      manager.getFile({ path: 'same.txt', scope: 'against-base-branch', expectedRevision: 1 })
        .status
    ).toBe('available');
    update([file('against-base-branch')], ['committed']);
    await manager.refresh();
    expect(
      manager.getFile({ path: 'same.txt', scope: 'uncommitted', expectedRevision: 2 })
    ).toEqual({
      status: 'no_longer_listed',
      currentRevision: 3,
    });
    expect(values.has(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file('uncommitted'))}`)).toBe(
      false
    );
    expect(values.size).toBe(2);
  });

  it('retains absent-scope records without falling back for an explicit scoped read or reusing their revision', async () => {
    const { manager, values, update } = fixture();
    update([file()], ['combined']);
    await manager.refresh();
    expect(values.has(`${WORKTREE_FILE_PREFIX}same.txt`)).toBe(true);
    expect(manager.getFile({ path: 'same.txt', expectedRevision: 1 }).status).toBe('available');
    for (const scope of ['uncommitted', 'against-base-branch']) {
      expect(manager.getFile({ path: 'same.txt', scope, expectedRevision: 1 })).toEqual({
        status: 'no_longer_listed',
        currentRevision: 1,
      });
    }
    update([file('uncommitted')], ['combined']);
    const refreshed = await manager.refresh();
    expect(refreshed.snapshot?.files[0].revision).toBe(2);
    expect(values.has(`${WORKTREE_FILE_PREFIX}same.txt`)).toBe(false);
  });

  it('rejects a stored record with a mismatched scope even at the requested path and revision', async () => {
    const { manager, values } = fixture();
    await manager.refresh();
    values.set(
      `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file('uncommitted'))}`,
      record(file(), 1, 'combined')
    );
    expect(
      manager.getFile({ path: 'same.txt', scope: 'uncommitted', expectedRevision: 1 })
    ).toEqual({
      status: 'not_captured',
    });
  });

  it('rejects duplicate scoped summaries and mismatched captures without replacing the saved snapshot', async () => {
    const { manager, values, update } = fixture();
    const initial = await manager.refresh();
    const previous = new Map(values);
    update([file('uncommitted'), file('uncommitted')], ['first', 'second']);
    expect(await manager.refresh()).toEqual({ status: 'failed', snapshot: initial.snapshot });
    expect(values).toEqual(previous);
    update([file('uncommitted')], ['first'], true);
    expect(await manager.refresh()).toEqual({ status: 'failed', snapshot: initial.snapshot });
    expect(values).toEqual(previous);
  });

  it('does not derive partial layered recovery from scoped snapshots without net recovery', async () => {
    const { manager } = fixture();
    await manager.refresh();
    expect(manager.recovery()).toBeUndefined();
  });

  it('carries the saved scoped snapshot and bound net recovery for the shared seed', async () => {
    const { manager, setRecovery } = fixture();
    const recovery: WorktreeRecovery = {
      files: [{ path: 'same.txt', status: 'modified', patch: 'net' }],
    };
    setRecovery(recovery);
    await manager.refresh();
    expect(manager.saved()).toMatchObject({ snapshot: { revision: 1 }, recovery });
    expect(
      manager
        .saved()
        ?.files.map(file => file.scope)
        .sort()
    ).toEqual(['against-base-branch', 'uncommitted']);
    setRecovery(undefined);
    await manager.refresh();
    expect(manager.saved()?.recovery).toBeUndefined();
  });

  it('persists bounded net recovery independently from display records and binds it to the saved revision', async () => {
    const { manager, values, setRecovery } = fixture();
    const recovery: WorktreeRecovery = {
      files: [{ path: 'same.txt', status: 'modified', patch: 'A to C'.repeat(20_000) }],
    };
    setRecovery(recovery);
    await manager.refresh();
    expect(manager.recovery()).toEqual(recovery);
    expect(values.get(WORKTREE_RECOVERY_KEY)).toEqual({ revision: 1, recovery });
    values.set(WORKTREE_RECOVERY_KEY, { revision: 2, recovery });
    expect(manager.recovery()).toBeUndefined();
    await manager.refresh();
    expect(manager.recovery()).toEqual(recovery);
    setRecovery(undefined);
    await manager.refresh();
    expect(values.has(WORKTREE_RECOVERY_KEY)).toBe(false);
    expect(manager.recovery()).toBeUndefined();
  });

  it('returns no recovery for cancelling edits with an empty saved net so remote checkout still uses ingest fallback', async () => {
    const { manager, values, setRecovery } = fixture();
    setRecovery({ files: [] });
    await manager.refresh();
    expect((await manager.get()).snapshot?.files).toHaveLength(2);
    expect(values.get(WORKTREE_RECOVERY_KEY)).toEqual({ revision: 1, recovery: { files: [] } });
    expect(manager.recovery()).toBeUndefined();
  });

  it('retains net recovery after a failed capture and deletes it when purged', async () => {
    const { manager, values, setRecovery, update } = fixture();
    const recovery: WorktreeRecovery = {
      files: [{ path: 'same.txt', status: 'modified', patch: 'net' }],
    };
    setRecovery(recovery);
    await manager.refresh();
    update([file('uncommitted')], ['invalid'], true);
    expect((await manager.refresh()).status).toBe('failed');
    expect(manager.recovery()).toEqual(recovery);
    manager.purge();
    expect(values.size).toBe(0);
  });

  it('cannot collide scoped storage keys with legal legacy file paths', async () => {
    const { manager, values, update } = fixture();
    const scoped = file('uncommitted');
    const legacy = file(undefined, 'uncommitted:same.txt');
    update([scoped, legacy], ['scoped', 'legacy']);
    await manager.refresh();
    expect(values.size).toBe(3);
    expect(manager.getFile({ path: legacy.path, expectedRevision: 1 })).toMatchObject({
      file: { content: { text: 'legacy' } },
    });
    expect(
      manager.getFile({ path: scoped.path, scope: scoped.scope, expectedRevision: 1 })
    ).toMatchObject({ file: { content: { text: 'scoped' } } });
    expect(values.has(WORKTREE_CHANGES_KEY)).toBe(true);
  });
});

describe('batched worktree record storage access', () => {
  it('scans stored records once and skips rewriting unchanged file records during capture', async () => {
    const { manager, values, calls, resetCalls } = fixture();
    await manager.refresh();
    resetCalls();

    const refreshed = await manager.refresh();

    expect(refreshed.status).toBe('refreshed');
    expect(refreshed.snapshot?.revision).toBe(2);
    expect(refreshed.snapshot?.files.map(file => file.revision)).toEqual([1, 1]);
    expect(calls.get.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(calls.list.filter(prefix => prefix === WORKTREE_FILE_PREFIX)).toHaveLength(1);
    expect(calls.put.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(values.size).toBe(3);
  });

  it('validates each existing file record once per capture instead of re-parsing it for the skip decision', async () => {
    const { manager, values, resetCalls } = fixture();
    await manager.refresh();
    resetCalls();
    const parse = vi.spyOn(worktreeFileRecordSchema, 'safeParse');
    try {
      const refreshed = await manager.refresh();

      expect(refreshed.status).toBe('refreshed');
      expect(parse).toHaveBeenCalledTimes(2);
      expect(values.size).toBe(3);
    } finally {
      parse.mockRestore();
    }
  });

  it('loads bulk read paths with one prefix scan and no per-file gets', async () => {
    const { manager, calls, resetCalls } = fixture();
    await manager.refresh();
    resetCalls();

    manager.savedStates();
    expect(calls.get.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(calls.list.filter(prefix => prefix === WORKTREE_FILE_PREFIX)).toHaveLength(1);

    resetCalls();
    manager.saved();
    expect(calls.get.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(calls.list.filter(prefix => prefix === WORKTREE_FILE_PREFIX)).toHaveLength(1);
  });

  it('reuses validated records when saved() computes fallback recovery with one prefix scan', async () => {
    const { manager, calls, resetCalls, update } = fixture();
    update([file()], ['combined']);
    await manager.refresh();
    resetCalls();

    const saved = manager.saved();

    expect(saved?.recovery?.files).toEqual([
      { path: 'same.txt', status: 'modified', patch: 'combined' },
    ]);
    expect(calls.get.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(calls.list.filter(prefix => prefix === WORKTREE_FILE_PREFIX)).toHaveLength(1);
  });
});

describe('saved workspace change states', () => {
  it('projects diff and content availability without returning payloads', async () => {
    const { manager } = fixture();
    await manager.refresh();

    const { snapshot, states } = manager.savedStates();

    expect(snapshot?.revision).toBe(1);
    expect(states).toEqual([
      {
        path: 'same.txt',
        scope: 'uncommitted',
        revision: 1,
        diff: { status: 'available' },
        content: { status: 'available', source: 'current' },
      },
      {
        path: 'same.txt',
        scope: 'against-base-branch',
        revision: 1,
        diff: { status: 'available' },
        content: { status: 'available', source: 'current' },
      },
    ]);
  });

  it('keeps an omitted payload explicit instead of reporting an empty diff', async () => {
    const { manager, omitPayloads } = fixture();
    omitPayloads(true);
    await manager.refresh();

    const { states } = manager.savedStates();

    expect(states).toHaveLength(2);
    for (const state of states) {
      expect(state.diff).toEqual({ status: 'omitted', reason: 'binary' });
      expect(state.content).toEqual({ status: 'unavailable', reason: 'binary' });
    }
  });

  it('reports a missing record instead of a successful empty record', async () => {
    const { manager, values } = fixture();
    await manager.refresh();
    values.delete(`${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file('uncommitted'))}`);

    const { states } = manager.savedStates();

    expect(states).toHaveLength(2);
    expect(states[0]).toMatchObject({
      scope: 'uncommitted',
      diff: { status: 'omitted', reason: 'inconsistent' },
      content: { status: 'unavailable', reason: 'inconsistent' },
    });
    expect(states[1]).toMatchObject({
      scope: 'against-base-branch',
      diff: { status: 'available' },
    });
  });

  it('returns no snapshot when nothing has been captured', () => {
    const { manager } = fixture();
    expect(manager.savedStates()).toEqual({ snapshot: null, states: [] });
  });
});
