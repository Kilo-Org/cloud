import { describe, expect, it, vi } from 'vitest';
import {
  MAX_WORKTREE_CONTENT_BYTES,
  worktreeFileIdentity,
  type WorktreeChangesFile,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  getWorktreeMeasurementWorkCount,
  resetWorktreeMeasurementWorkCount,
} from '../shared/worktree-changes-wire.js';
import {
  classifyWorktreeChangesEvent,
  createWorktreeChanges,
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_READ_CACHE_TTL_MS,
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
  let kvReads = 0;
  let kvLists = 0;
  let transactions = 0;
  const puts: string[] = [];
  let summaries = [file('uncommitted'), file('against-base-branch')];
  let texts = ['working', 'committed'];
  let invalidRecords = false;
  let omittedRecords = false;
  let recovery: WorktreeRecovery | undefined;
  const waitUntilTasks: Promise<unknown>[] = [];
  const flush = async () => {
    while (waitUntilTasks.length > 0) {
      await Promise.all(waitUntilTasks.splice(0));
    }
  };
  const manager = createWorktreeChanges({
    storage: {
      kv: {
        get: key => {
          kvReads++;
          return values.get(key);
        },
        put: (key, value) => {
          puts.push(key);
          values.set(key, value);
        },
        delete: key => values.delete(key),
        list: ({ prefix }) => {
          kvLists++;
          return [...values].filter(([key]) => key.startsWith(prefix));
        },
      },
      transactionSync: callback => {
        transactions++;
        return callback();
      },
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
    waitUntil: promise => {
      waitUntilTasks.push(promise);
    },
  });
  return {
    manager,
    values,
    flush,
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
    kvReads: () => kvReads,
    kvLists: () => kvLists,
    transactions: () => transactions,
    puts,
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

  it('resolves the preferred listed entry inside one transaction when expectedRevision is omitted', async () => {
    const { manager, kvReads, transactions, update } = fixture();
    await manager.refresh();
    const readsBefore = kvReads();
    const transactionsBefore = transactions();
    expect(manager.getFile({ path: 'same.txt' })).toMatchObject({
      status: 'available',
      file: { scope: 'uncommitted', content: { text: 'working' }, revision: 1 },
    });
    expect(kvReads() - readsBefore).toBe(2);
    expect(transactions() - transactionsBefore).toBe(1);
    expect(manager.getFile({ path: 'same.txt', scope: 'against-base-branch' })).toMatchObject({
      status: 'available',
      file: { scope: 'against-base-branch', content: { text: 'committed' } },
    });
    expect(manager.getFile({ path: 'same.txt', scope: 'uncommitted' })).toMatchObject({
      status: 'available',
      file: { scope: 'uncommitted' },
    });
    update([file()], ['combined']);
    await manager.refresh();
    expect(manager.getFile({ path: 'same.txt' })).toMatchObject({
      status: 'available',
      file: { content: { text: 'combined' }, revision: 2 },
    });
    expect(manager.getFile({ path: 'same.txt', scope: 'uncommitted' })).toEqual({
      status: 'no_longer_listed',
      currentRevision: 2,
    });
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

function controlledFixture() {
  const values = new Map<string, unknown>();
  let calls = 0;
  const failingCaptures = new Set<number>();
  let markFirstCaptureStarted!: () => void;
  const firstCaptureStarted = new Promise<void>(resolve => {
    markFirstCaptureStarted = resolve;
  });
  let releaseFirstCapture!: () => void;
  const firstCaptureReleased = new Promise<void>(resolve => {
    releaseFirstCapture = resolve;
  });
  const manager = createWorktreeChanges({
    storage: {
      kv: {
        get: key => values.get(key),
        put: (key, value) => {
          values.set(key, value);
        },
        delete: key => values.delete(key),
        list: ({ prefix }) => [...values].filter(([key]) => key.startsWith(prefix)),
      },
      transactionSync: callback => callback(),
    },
    readContext: async () => context,
    requestCapture: async (_context, { revision }) => {
      const call = ++calls;
      if (call === 1) {
        markFirstCaptureStarted();
        await firstCaptureReleased;
      }
      if (failingCaptures.has(call)) {
        return { ok: false, code: 'failed', message: 'injected capture failure', retryable: true };
      }
      const files = [file('uncommitted')];
      return {
        ok: true,
        result: {
          summary: { revision, comparison, files, truncated: false },
          files: files.map(summary => record(summary, revision, `revision ${revision}`)),
        },
      };
    },
    waitUntil: () => {},
  });
  return {
    manager,
    waitForFirstCapture: () => firstCaptureStarted,
    releaseFirstCapture: () => releaseFirstCapture(),
    calls: () => calls,
    failCapture: (call: number) => {
      failingCaptures.add(call);
    },
  };
}

describe('concurrent worktree change capture scheduling', () => {
  it('runs a trailing capture when a refresh arrives during a failing in-flight capture', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture, calls, failCapture } =
      controlledFixture();
    failCapture(1);
    const first = manager.refresh();
    await waitForFirstCapture();
    const second = manager.refresh();
    releaseFirstCapture();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(calls()).toBe(2);
    expect(firstResult.status).toBe('refreshed');
    expect(secondResult.status).toBe('refreshed');
    expect(secondResult.snapshot?.revision).toBe(2);
  });

  it('resolves a concurrent refresh with the fresh generation after preparation advances mid-flight', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture, calls } = controlledFixture();
    const first = manager.refresh();
    await waitForFirstCapture();
    const preparation = manager.beginPreparation();
    manager.finishPreparation(preparation);
    const second = manager.refresh();
    releaseFirstCapture();

    const result = await second;
    const firstResult = await first;
    expect(calls()).toBe(2);
    expect(result.status).toBe('refreshed');
    expect(result.snapshot?.revision).toBe(2);
    expect(firstResult.status).toBe('refreshed');
    expect(firstResult.snapshot?.revision).toBe(2);
  });

  it('coalesces a burst of refresh and scheduled triggers into one trailing capture', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture, calls } = controlledFixture();
    const first = manager.refresh();
    await waitForFirstCapture();
    const burst = [manager.refresh(), manager.refresh(), manager.refresh(), manager.refresh()];
    manager.onEvent(context, 'kilo_test', 'session.worktree.changed', {});
    manager.onEvent(context, 'kilo_test', 'session.idle', {});
    releaseFirstCapture();

    const results = await Promise.all([first, ...burst]);
    expect(calls()).toBe(2);
    for (const result of results) {
      expect(result.status).toBe('refreshed');
      expect(result.snapshot?.revision).toBe(2);
    }
  });

  it('clears stale pending triggers when invalidated', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture, calls } = controlledFixture();
    const first = manager.refresh();
    await waitForFirstCapture();
    const second = manager.refresh();
    manager.beginPreparation();
    releaseFirstCapture();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(calls()).toBe(1);
    expect(firstResult.status).toBe('failed');
    expect(secondResult.status).toBe('failed');
  });
});

describe('worktree change event triggers', () => {
  it('classifies each trigger kind in one canonical place', () => {
    expect(classifyWorktreeChangesEvent('session.worktree.changed')).toBe('worktree-change');
    expect(classifyWorktreeChangesEvent('session.turn.close')).toBe('terminal');
    expect(classifyWorktreeChangesEvent('session.error')).toBe('terminal');
    expect(classifyWorktreeChangesEvent('session.message.outcome')).toBe('terminal');
    expect(classifyWorktreeChangesEvent('session.idle')).toBe('idle');
    expect(classifyWorktreeChangesEvent('session.status')).toBe('status');
    expect(classifyWorktreeChangesEvent('session.part.delta')).toBeNull();
  });

  it('does not consume a pending interruption on a worktree change', async () => {
    const { manager, flush } = fixture();
    manager.markInterrupted(context);

    manager.onEvent(context, 'kilo_test', 'session.worktree.changed', {});
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(1);

    manager.onEvent(context, 'kilo_test', 'session.idle', {});
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(2);

    manager.onEvent(context, 'kilo_test', 'session.idle', {});
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(2);
  });

  it('requires a valid nested idle status and matching context to settle an interruption', async () => {
    const { manager, flush } = fixture();
    manager.markInterrupted(context);

    manager.onEvent(context, 'kilo_test', 'session.status', { status: { type: 'busy' } });
    manager.onEvent(context, 'kilo_test', 'session.status', {});
    manager.onEvent(context, 'kilo_child', 'session.idle', {});
    manager.onEvent(context, undefined, 'session.idle', {});
    await flush();
    expect(manager.saved()).toBeUndefined();

    manager.onEvent(context, 'kilo_test', 'session.status', { status: { type: 'idle' } });
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(1);

    manager.onEvent(context, 'kilo_test', 'session.status', { status: { type: 'idle' } });
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(1);
  });

  it('schedules terminal outcomes without an interruption and clears one', async () => {
    const { manager, flush } = fixture();
    manager.markInterrupted(context);

    manager.onEvent(context, 'kilo_test', 'session.message.outcome', {});
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(1);

    manager.onEvent(context, 'kilo_test', 'session.idle', {});
    await flush();
    expect(manager.saved()?.snapshot.revision).toBe(1);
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

  it('loads all manifest file records with one KV prefix scan when deriving saved state and recovery', async () => {
    const { manager, update, kvReads, kvLists } = fixture();
    const files = Array.from({ length: 64 }, (_, index) => file(undefined, `file-${index}.txt`));
    update(
      files,
      files.map((_, index) => `text ${index}`)
    );
    await manager.refresh();

    const beforeReads = kvReads();
    const beforeLists = kvLists();
    const saved = manager.saved();

    expect(saved?.files).toHaveLength(files.length);
    expect(saved?.recovery?.files).toHaveLength(files.length);
    expect(kvReads() - beforeReads).toBe(2);
    expect(kvLists() - beforeLists).toBe(1);
  });

  it('skips rewriting verified unchanged file records during capture', async () => {
    const { manager, puts, omitPayloads } = fixture();
    await manager.refresh();
    expect(puts.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toHaveLength(2);

    puts.length = 0;
    const unchanged = await manager.refresh();
    expect(unchanged.status).toBe('refreshed');
    expect(puts.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);
    expect(puts).toEqual([WORKTREE_CHANGES_KEY]);

    puts.length = 0;
    await manager.refresh();
    expect(puts.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toEqual([]);

    puts.length = 0;
    omitPayloads(true);
    await manager.refresh();
    expect(puts.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toHaveLength(2);

    puts.length = 0;
    await manager.refresh();
    expect(puts.filter(key => key.startsWith(WORKTREE_FILE_PREFIX))).toHaveLength(2);
  });

  it('rewrites a corrupt stored file record even when the captured payload is unchanged', async () => {
    const { manager, values, puts } = fixture();
    await manager.refresh();
    const key = `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file('uncommitted'))}`;
    values.set(key, { schemaVersion: 1 });

    puts.length = 0;
    const refreshed = await manager.refresh();

    expect(refreshed.snapshot?.files.map(file => file.revision)).toEqual([2, 1]);
    expect(puts).toContain(key);
  });

  it('projects repeated saved states from verified records and protects cached values', async () => {
    const { manager, update, values } = fixture();
    const payload = 'x'.repeat(40_000);
    update([file(undefined, 'large.txt')], [payload]);
    await manager.refresh();

    const first = manager.savedStates();
    expect(first.states[0]).toMatchObject({
      path: 'large.txt',
      diff: { status: 'available' },
      content: { status: 'available', source: 'current' },
    });

    resetWorktreeMeasurementWorkCount();
    const second = manager.savedStates();
    expect(getWorktreeMeasurementWorkCount()).toBe(0);
    expect(second.states).toEqual(first.states);

    second.states[0]!.diff = { status: 'omitted', reason: 'binary' };
    expect(manager.savedStates().states[0]?.diff).toEqual({ status: 'available' });

    const key = `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file(undefined, 'large.txt'))}`;
    values.set(
      key,
      record(file(undefined, 'large.txt'), 1, 'y'.repeat(MAX_WORKTREE_CONTENT_BYTES))
    );
    resetWorktreeMeasurementWorkCount();
    expect(manager.savedStates().states[0]).toMatchObject({
      diff: { status: 'omitted', reason: 'inconsistent' },
      content: { status: 'unavailable', reason: 'inconsistent' },
    });
    expect(getWorktreeMeasurementWorkCount()).toBeGreaterThan(MAX_WORKTREE_CONTENT_BYTES);
  });

  it('reuses record projections across deserialized values for more than 256 files', async () => {
    const values = new Map<string, unknown>();
    const summaries = Array.from({ length: 300 }, (_, index) =>
      file(undefined, `file-${index}.txt`)
    );
    const manager = createWorktreeChanges({
      storage: {
        kv: {
          get: key => {
            const value = values.get(key);
            return value === undefined ? undefined : structuredClone(value);
          },
          put: (key, value) => {
            values.set(key, structuredClone(value));
          },
          delete: key => values.delete(key),
          list: ({ prefix }) =>
            [...values]
              .filter(([key]) => key.startsWith(prefix))
              .map(([key, value]): [string, unknown] => [key, structuredClone(value)]),
        },
        transactionSync: callback => callback(),
      },
      readContext: async () => context,
      requestCapture: async (_context, { revision }) => ({
        ok: true,
        result: {
          summary: { revision, comparison, files: summaries, truncated: false },
          files: summaries.map(summary => record(summary, revision, 'x')),
        },
      }),
      waitUntil: () => undefined,
    });
    const refreshed = await manager.refresh();
    expect(refreshed.snapshot?.files).toHaveLength(300);

    const first = manager.savedStates();
    expect(first.states).toHaveLength(300);

    resetWorktreeMeasurementWorkCount();
    const second = manager.savedStates();
    expect(getWorktreeMeasurementWorkCount()).toBe(0);
    expect(second.states).toEqual(first.states);
  });

  it('expires cached saved snapshots and record projections after the fixed TTL', async () => {
    const { manager, update } = fixture();
    update([file(undefined, 'large.txt')], ['x'.repeat(40_000)]);
    await manager.refresh();
    manager.savedStates();

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      resetWorktreeMeasurementWorkCount();
      manager.savedStates();
      expect(getWorktreeMeasurementWorkCount()).toBe(0);

      clock.mockReturnValue(now + WORKTREE_READ_CACHE_TTL_MS + 1);
      resetWorktreeMeasurementWorkCount();
      manager.savedStates();
      expect(getWorktreeMeasurementWorkCount()).toBeGreaterThan(40_000);
    } finally {
      clock.mockRestore();
    }
  });

  it('does not publish cached snapshot or state from a rolled-back capture transaction', async () => {
    const values = new Map<string, unknown>();
    let summaries = [file(undefined, 'a.txt')];
    let texts = ['v1'];
    let rollback = false;
    const manager = createWorktreeChanges({
      storage: {
        kv: {
          get: key => values.get(key),
          put: (key, value) => {
            values.set(key, value);
          },
          delete: key => values.delete(key),
          list: ({ prefix }) => [...values].filter(([key]) => key.startsWith(prefix)),
        },
        transactionSync: callback => {
          const backup = new Map(values);
          try {
            const result = callback();
            if (rollback) {
              values.clear();
              for (const [key, value] of backup) values.set(key, value);
              throw new Error('rolled back');
            }
            return result;
          } catch (error) {
            values.clear();
            for (const [key, value] of backup) values.set(key, value);
            throw error;
          }
        },
      },
      readContext: async () => context,
      requestCapture: async (_context, { revision }) => ({
        ok: true,
        result: {
          summary: { revision, comparison, files: summaries, truncated: false },
          files: summaries.map(summary => record(summary, revision, texts[0]!)),
        },
      }),
      waitUntil: () => undefined,
    });
    await manager.refresh();
    const before = manager.get();
    expect((await before).snapshot?.revision).toBe(1);
    const beforeSnapshot = (await before).snapshot;

    rollback = true;
    summaries = [file(undefined, 'a.txt')];
    texts = ['v2'];
    const failed = await manager.refresh();
    expect(failed.status).toBe('failed');
    expect((await manager.get()).snapshot).toEqual(beforeSnapshot);
    expect(manager.savedStates().states).toMatchObject([
      { path: 'a.txt', diff: { status: 'available' } },
    ]);
  });
});
