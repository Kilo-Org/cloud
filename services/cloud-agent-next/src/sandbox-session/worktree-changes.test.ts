import { describe, expect, it, vi } from 'vitest';
import {
  worktreeFileIdentity,
  type WorktreeChangesFile,
  type WorktreeFileRecord,
  type WorktreeRecovery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  MAX_WORKTREE_CHANGES_BYTES,
  MAX_WORKTREE_FILE_BYTES,
  jsonUtf8ByteLength,
  worktreeFileRecordJsonByteLength,
} from '../shared/worktree-changes-wire.js';
import {
  classifyWorktreeChangesEvent,
  createWorktreeChanges,
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
  WORKTREE_STATES_KEY,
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

function record(
  summary: WorktreeChangesFile,
  revision: number,
  text: string,
  contentText: string = text
): WorktreeFileRecord {
  return {
    schemaVersion: 1,
    revision,
    path: summary.path,
    ...(summary.scope === undefined ? {} : { scope: summary.scope }),
    diff: { status: 'available', patch: text },
    content: { status: 'available', source: 'current', text: contentText },
  };
}

function fixture() {
  const values = new Map<string, unknown>();
  let kvReads = 0;
  let kvLists = 0;
  let transactions = 0;
  const puts: string[] = [];
  let failNextTransactionCommit = false;
  let summaries = [file('uncommitted'), file('against-base-branch')];
  let texts = ['working', 'committed'];
  let contentTexts: string[] | undefined;
  let invalidRecords = false;
  let omittedRecords = false;
  let recovery: WorktreeRecovery | undefined;
  let captureFailure: { code: string; message: string; retryable: boolean } | undefined;
  let onCapture: (() => void | Promise<void>) | undefined;
  let transactionMiddleware: <T>(callback: () => T) => T = callback => callback();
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
      transactionSync: <T>(callback: () => T) => {
        transactions++;
        const before = new Map(values);
        const restore = () => {
          values.clear();
          for (const [key, value] of before) values.set(key, value);
        };
        let result: T;
        try {
          result = transactionMiddleware(callback);
        } catch (error) {
          restore();
          throw error;
        }
        if (failNextTransactionCommit) {
          failNextTransactionCommit = false;
          restore();
          throw new Error('transaction commit failed');
        }
        return result;
      },
    },
    readContext: async () => context,
    requestCapture: async (_context, { revision }) => {
      await onCapture?.();
      if (captureFailure) return { ok: false, ...captureFailure };
      return {
        ok: true,
        result: {
          summary: { revision, comparison, files: summaries, truncated: false },
          files: summaries.map((summary, index) => {
            const saved = record(
              invalidRecords ? file(undefined, summary.path) : summary,
              revision,
              texts[index],
              contentTexts?.[index]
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
      };
    },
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
    update: (
      files: WorktreeChangesFile[],
      content: string[],
      invalid = false,
      contents?: string[]
    ) => {
      summaries = files;
      texts = content;
      contentTexts = contents;
      invalidRecords = invalid;
    },
    omitPayloads: (next: boolean) => {
      omittedRecords = next;
    },
    failCapture: (code = 'failed') => {
      captureFailure = { code, message: 'capture failed', retryable: true };
    },
    setOnCapture: (next: (() => void | Promise<void>) | undefined) => {
      onCapture = next;
    },
    withTransactionMiddleware: (middleware: (callback: () => unknown) => unknown) => {
      transactionMiddleware = middleware as <U>(callback: () => U) => U;
    },
    kvReads: () => kvReads,
    kvLists: () => kvLists,
    transactions: () => transactions,
    puts,
    failNextTransactionCommit: () => {
      failNextTransactionCommit = true;
    },
  };
}

describe('scoped worktree snapshot persistence', () => {
  it('persists and reads each scope independently and reuses only its unchanged revision', async () => {
    const { manager, values, update } = fixture();
    const initial = await manager.refresh();
    expect(initial.status).toBe('refreshed');
    expect(initial.snapshot?.files.map(file => file.revision)).toEqual([1, 1]);
    expect(values.size).toBe(4);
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
    expect(values.size).toBe(3);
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

  it('bounds derived recovery patches exactly at the byte budget without a saved recovery', async () => {
    const path = `${'p'.repeat(512)}.txt`;
    const baseFiles = [{ path, status: 'modified' as const }];
    const remaining = MAX_WORKTREE_CHANGES_BYTES - jsonUtf8ByteLength({ files: baseFiles });
    const frameBytes = 9 + 2;
    const exactPatch = 'a'.repeat(remaining - frameBytes);

    const exact = fixture();
    exact.update([file(undefined, path)], [exactPatch], false, ['x']);
    await exact.manager.refresh();
    expect(exact.manager.recovery()?.files[0].patch).toBe(exactPatch);

    const over = fixture();
    over.update([file(undefined, path)], [`${exactPatch}a`], false, ['x']);
    await over.manager.refresh();
    expect(over.manager.recovery()?.files[0].patch).toBeUndefined();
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
    expect(values.size).toBe(4);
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

  it('returns bundled states with the trailing refresh snapshot', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture } = controlledFixture();
    const first = manager.refresh();
    await waitForFirstCapture();
    const second = manager.refresh({ includeChangeStates: true });
    releaseFirstCapture();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(secondResult.snapshot?.revision).toBe(2);
    expect(secondResult.snapshot?.files[0]?.revision).toBe(2);
    expect(secondResult.states).toEqual([
      expect.objectContaining({
        path: 'same.txt',
        scope: 'uncommitted',
        revision: 2,
      }),
    ]);
    expect(firstResult.snapshot?.revision).toBe(2);
    expect(firstResult).not.toHaveProperty('states');
  });

  it('omits bundled states when a trailing capture did not request them', async () => {
    const { manager, waitForFirstCapture, releaseFirstCapture } = controlledFixture();
    const first = manager.refresh({ includeChangeStates: true });
    await waitForFirstCapture();
    const second = manager.refresh();
    releaseFirstCapture();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.status).toBe('refreshed');
    expect(firstResult.snapshot?.revision).toBe(2);
    expect(firstResult).not.toHaveProperty('states');
    expect(secondResult).toEqual(firstResult);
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
  it('bundles states matching the refreshed snapshot when requested', async () => {
    const { manager, update } = fixture();
    update([file(undefined, 'first.txt')], ['first']);

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.status).toBe('refreshed');
    expect(result.states).toEqual([
      {
        path: 'first.txt',
        revision: 1,
        diff: { status: 'available' },
        content: { status: 'available', source: 'current' },
      },
    ]);
    expect(manager.savedStates()).toEqual({
      snapshot: result.snapshot,
      states: result.states,
    });
  });

  it('does not read or return states for an ordinary refresh', async () => {
    const { manager, kvLists } = fixture();
    const before = kvLists();

    const result = await manager.refresh();

    expect(result).not.toHaveProperty('states');
    expect(kvLists() - before).toBe(1);
  });

  it('reuses precomputed states on refresh without rescanning stored file records', async () => {
    const { manager, update, kvLists, values } = fixture();
    const files = Array.from({ length: 64 }, (_, index) => file(undefined, `file-${index}.txt`));
    update(
      files,
      files.map((_, index) => `text ${index}`)
    );
    const before = kvLists();

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.status).toBe('refreshed');
    expect(result.states).toHaveLength(files.length);
    expect(kvLists() - before).toBe(1);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({
      revision: result.snapshot?.revision,
      states: result.states,
    });
  });

  it.each(['failed', 'not_ready'] as const)(
    'serves %s refresh change states from the compact projection without scanning file records',
    async code => {
      const { manager, update, kvLists, failCapture } = fixture();
      update([file(undefined, 'a.txt')], ['a']);
      const first = await manager.refresh({ includeChangeStates: true });
      failCapture(code);
      const before = kvLists();

      const result = await manager.refresh({ includeChangeStates: true });

      expect(result.status).toBe(code === 'not_ready' ? 'offline' : 'failed');
      expect(result.snapshot?.revision).toBe(1);
      expect(result.states).toEqual(first.states);
      expect(kvLists() - before).toBe(0);
    }
  );

  it('backfills a stale projection on failed refresh while preserving a newer projection', async () => {
    const { manager, update, values, failCapture } = fixture();
    update([file(undefined, 'a.txt')], ['a']);
    const first = await manager.refresh({ includeChangeStates: true });
    failCapture('failed');

    values.set(WORKTREE_STATES_KEY, { revision: 0, states: [] });
    const backfilled = await manager.refresh({ includeChangeStates: true });
    expect(backfilled.states).toEqual(first.states);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 1, states: first.states });

    values.set(WORKTREE_STATES_KEY, { revision: 2, states: [] });
    const preserved = await manager.refresh({ includeChangeStates: true });
    expect(preserved.states).toEqual(first.states);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 2, states: [] });
  });

  it('bundles an empty states array for an empty capture', async () => {
    const { manager, update } = fixture();
    update([], []);

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.snapshot?.files).toEqual([]);
    expect(result.states).toEqual([]);
  });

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
    values.delete(WORKTREE_STATES_KEY);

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
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 1, states });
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
    expect(puts).toEqual([WORKTREE_CHANGES_KEY, WORKTREE_STATES_KEY]);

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

  it('rewrites missing or malformed prior records instead of reusing their revision', async () => {
    const mutations = [
      (values: Map<string, unknown>, key: string) => values.delete(key),
      (values: Map<string, unknown>, key: string) =>
        values.set(key, { ...(values.get(key) as object), extra: true }),
      (values: Map<string, unknown>, key: string) =>
        values.set(key, {
          ...(values.get(key) as object),
          diff: { status: 'omitted', reason: 'binary', patch: 'hidden' },
        }),
      (values: Map<string, unknown>, key: string) =>
        values.set(key, {
          ...(values.get(key) as object),
          content: { status: 'unavailable', reason: 'binary', text: 'hidden' },
        }),
    ];
    for (const mutate of mutations) {
      const { manager, values, puts, update } = fixture();
      update([file(undefined, 'prior.txt')], ['payload']);
      await manager.refresh();
      const key = `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(file(undefined, 'prior.txt'))}`;
      mutate(values, key);

      puts.length = 0;
      const refreshed = await manager.refresh();

      expect(refreshed.status).toBe('refreshed');
      expect(refreshed.snapshot?.files.map(entry => entry.revision)).toEqual([2]);
      expect(puts).toContain(key);
    }
  });

  it('does not reuse a prior record whose serialized revision exceeds the file limit', async () => {
    const path = 'big.txt';
    const priorRevision = 999_999_999_999_999;
    const makeRecord = (revision: number, patch: string): WorktreeFileRecord => ({
      schemaVersion: 1,
      revision,
      path,
      diff: { status: 'available', patch },
      content: { status: 'available', source: 'current', text: 'y' },
    });
    const template = makeRecord(2, 'x');
    const padding = MAX_WORKTREE_FILE_BYTES - worktreeFileRecordJsonByteLength(template);
    const patch = `x${'x'.repeat(padding)}`;
    const capturedRecord = makeRecord(2, patch);
    expect(worktreeFileRecordJsonByteLength(capturedRecord)).toBe(MAX_WORKTREE_FILE_BYTES);
    const values = new Map<string, unknown>();
    const listed = {
      ...file(undefined, path),
      revision: priorRevision,
    };
    values.set(WORKTREE_CHANGES_KEY, {
      schemaVersion: 2,
      revision: 1,
      capturedAt: new Date().toISOString(),
      comparison,
      files: [listed],
      truncated: false,
    });
    const key = `${WORKTREE_FILE_PREFIX}${path}`;
    values.set(key, makeRecord(priorRevision, patch));
    const manager = createWorktreeChanges({
      storage: {
        kv: {
          get: keyValue => values.get(keyValue),
          put: (keyValue, value) => {
            values.set(keyValue, value);
          },
          delete: keyValue => values.delete(keyValue),
          list: ({ prefix }) => [...values].filter(([entry]) => entry.startsWith(prefix)),
        },
        transactionSync: callback => callback(),
      },
      readContext: async () => context,
      requestCapture: async (_context, { revision }) => ({
        ok: true,
        result: {
          summary: {
            revision,
            comparison,
            files: [file(undefined, path)],
            truncated: false,
          },
          files: [{ ...capturedRecord, revision }],
        },
      }),
      waitUntil: () => undefined,
    });

    const refreshed = await manager.refresh();

    expect(refreshed.status).toBe('refreshed');
    expect(refreshed.snapshot?.files[0]?.revision).toBe(2);
    expect(values.get(key)).toEqual(capturedRecord);
  });

  it('performs no payload validation byte walks inside the capture transaction', async () => {
    const { manager, update, withTransactionMiddleware } = fixture();
    update([file(undefined, 'large.txt')], ['x'.repeat(50_000)]);
    await manager.refresh();
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    let insideTransaction = 0;
    withTransactionMiddleware(callback => {
      const before = charCodeAt.mock.calls.length;
      try {
        return callback();
      } finally {
        insideTransaction += charCodeAt.mock.calls.length - before;
      }
    });
    try {
      charCodeAt.mockClear();
      expect((await manager.refresh()).status).toBe('refreshed');
      expect(insideTransaction).toBe(0);

      update([file(undefined, 'large.txt')], ['y'.repeat(50_000)]);
      expect((await manager.refresh()).status).toBe('refreshed');
      expect(insideTransaction).toBe(0);
    } finally {
      charCodeAt.mockRestore();
    }
  });

  it('reuses the compact state projection for repeated polls without scanning file records', async () => {
    const { manager, update, kvReads, kvLists, values } = fixture();
    const files = Array.from({ length: 64 }, (_, index) => file(undefined, `file-${index}.txt`));
    update(
      files,
      files.map((_, index) => `text ${index}`)
    );
    await manager.refresh();

    const beforeReads = kvReads();
    const beforeLists = kvLists();
    const first = manager.savedStates();
    const second = manager.savedStates();

    expect(first.states).toHaveLength(files.length);
    expect(second.states).toEqual(first.states);
    expect(kvLists() - beforeLists).toBe(0);
    expect(kvReads() - beforeReads).toBe(3);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 1, states: first.states });
  });

  it('derives and backfills a projection for legacy snapshots and replaces a stale projection', async () => {
    const { manager, values, update } = fixture();
    update([file(undefined, 'a.txt'), file(undefined, 'b.txt')], ['a', 'b']);
    await manager.refresh();
    const states = manager.savedStates().states;

    values.delete(WORKTREE_STATES_KEY);
    expect(manager.savedStates().states).toEqual(states);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 1, states });

    values.set(WORKTREE_STATES_KEY, { revision: 0, states: [] });
    expect(manager.savedStates().states).toEqual(states);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 1, states });

    values.set(WORKTREE_STATES_KEY, { revision: 2, states: [] });
    expect(manager.savedStates().states).toEqual(states);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({ revision: 2, states: [] });
  });

  it('replaces the persisted projection atomically when a capture replaces files', async () => {
    const { manager, values, update } = fixture();
    await manager.refresh();

    update([file('against-base-branch')], ['changed']);
    const refreshed = await manager.refresh();

    expect(refreshed.status).toBe('refreshed');
    expect(values.get(WORKTREE_STATES_KEY)).toEqual({
      revision: 2,
      states: [
        {
          path: 'same.txt',
          scope: 'against-base-branch',
          revision: 2,
          diff: { status: 'available' },
          content: { status: 'available', source: 'current' },
        },
      ],
    });
    expect(manager.savedStates().states).toEqual(
      (values.get(WORKTREE_STATES_KEY) as { states: unknown }).states
    );
  });

  it('keeps the previous snapshot, projection, and parsed cache after a failed capture transaction', async () => {
    const { manager, values, update, failNextTransactionCommit } = fixture();
    await manager.refresh();
    const previousSnapshot = structuredClone(values.get(WORKTREE_CHANGES_KEY));
    const previousProjection = structuredClone(values.get(WORKTREE_STATES_KEY));

    update([file('uncommitted'), file('against-base-branch')], ['changed', 'changed']);
    failNextTransactionCommit();
    expect((await manager.refresh()).status).toBe('failed');

    expect(values.get(WORKTREE_CHANGES_KEY)).toEqual(previousSnapshot);
    expect(values.get(WORKTREE_STATES_KEY)).toEqual(previousProjection);
    expect(manager.savedStates()).toMatchObject({ snapshot: { revision: 1 } });

    expect((await manager.refresh()).status).toBe('refreshed');
    expect(values.get(WORKTREE_STATES_KEY)).toMatchObject({ revision: 3 });
  });

  it('does not recreate the states projection when the snapshot is purged during a failed refresh', async () => {
    const { manager, values, setOnCapture, failCapture } = fixture();
    await manager.refresh();
    setOnCapture(() => {
      values.clear();
      failCapture('not_ready');
    });

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.status).toBe('offline');
    expect(result.snapshot?.revision).toBe(1);
    expect(values.has(WORKTREE_STATES_KEY)).toBe(false);
    expect(values.has(WORKTREE_CHANGES_KEY)).toBe(false);
  });

  it('does not recreate the states projection when suppressed during a failed refresh', async () => {
    const { manager, values, setOnCapture } = fixture();
    await manager.refresh();
    setOnCapture(() => {
      values.delete(WORKTREE_STATES_KEY);
      manager.suppress();
    });

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.status).toBe('failed');
    expect(result.snapshot?.revision).toBe(1);
    expect(values.has(WORKTREE_STATES_KEY)).toBe(false);
    expect(values.get(WORKTREE_CHANGES_KEY)).toMatchObject({ revision: 1 });
  });

  it('does not recreate the states projection at an old revision after the stored snapshot advances during a failed refresh', async () => {
    const { manager, values, setOnCapture, failCapture } = fixture();
    await manager.refresh();
    setOnCapture(() => {
      const stored = values.get(WORKTREE_CHANGES_KEY) as Record<string, unknown>;
      values.set(WORKTREE_CHANGES_KEY, { ...stored, revision: 2 });
      values.delete(WORKTREE_STATES_KEY);
      failCapture('failed');
    });

    const result = await manager.refresh({ includeChangeStates: true });

    expect(result.status).toBe('failed');
    expect(result.snapshot?.revision).toBe(1);
    expect(result.states).toHaveLength(2);
    expect(values.has(WORKTREE_STATES_KEY)).toBe(false);
    expect(values.get(WORKTREE_CHANGES_KEY)).toMatchObject({ revision: 2 });
  });

  it('serves no snapshot and does not repopulate storage after suppress and wipe', async () => {
    const { manager, values } = fixture();
    await manager.refresh();
    expect(manager.savedStates().snapshot?.revision).toBe(1);

    manager.suppress();
    expect(manager.saved()).toBeUndefined();
    expect(manager.savedStates()).toEqual({ snapshot: null, states: [] });
    expect(await manager.get()).toEqual({ snapshot: null });
    expect((await manager.refresh()).snapshot).toBeNull();

    values.clear();
    expect(manager.saved()).toBeUndefined();
    expect(manager.savedStates()).toEqual({ snapshot: null, states: [] });
    expect(await manager.get()).toEqual({ snapshot: null });
    expect((await manager.refresh()).snapshot).toBeNull();
    expect(values.has(WORKTREE_STATES_KEY)).toBe(false);
  });
});
