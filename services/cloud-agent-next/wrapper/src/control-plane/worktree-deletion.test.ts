import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ControlPlaneWorktreeDeletionRequestFrame,
  ControlPlaneWrapperFrame,
} from '../../../src/shared/control-plane-protocol.js';
import {
  assertNoSymlinks,
  createWorktreeKiloCleanupClient,
  deleteWorktree,
  prepareWorktreeDeletion,
  removeWorktreeDirectory,
  type WorktreeKiloCleanupClient,
} from '../control/delete-worktree.js';
import {
  forgetSessionObligations,
  readSessionObligations,
  rememberSessionObligations,
} from '../kilo-api.js';
import { resetSessionDirectoryState } from '../control/session-directories.js';
import {
  resetDirectoryOperationState,
  runDirectoryOperation,
} from '../control/worktree-operations.js';
import {
  createWorktreeGitExecutor,
  invalidateChangesRemoteRefreshCache,
  refreshChangesRemotes,
} from '../control/worktree-git-operations.js';
import { worktreeDeletePayloadSchema } from '../../../src/shared/sandbox-control-protocol.js';
import {
  controlDiagnosticFieldsSchema,
  type ControlDiagnosticFields,
} from '../../../src/shared/control-diagnostics.js';
import {
  createControlPlaneWorktreeDeletion,
  type ControlPlaneWorktreeDeletionDeps,
} from './worktree-deletion.js';

const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111' as const;
const directory = `/workspace/oauth-user/worktrees/${worktreeId}`;
const sessionId = (index: number) => `ses_${String(index).padStart(26, '0')}`;

function deletionRequest(
  type: 'worktree.prepareDeletion' | 'worktree.delete',
  requestId: string,
  sessionIds: string[] = [sessionId(0)]
): ControlPlaneWorktreeDeletionRequestFrame {
  return { type, requestId, payload: { worktreeId, directory, sessionIds } };
}

afterEach(() => {
  resetDirectoryOperationState();
  resetSessionDirectoryState();
  invalidateChangesRemoteRefreshCache(directory);
});

function fixture() {
  const sessions = new Map<string, { id: string; directory: string }>();
  const retired: string[] = [];
  const client: WorktreeKiloCleanupClient = {
    listSessionIds: async dir =>
      [...sessions.values()]
        .filter(session => session.directory === dir)
        .map(session => session.id),
    getSession: async (_dir, id) => sessions.get(id) ?? null,
    children: async () => [],
    abortSession: async () => undefined,
    stopSessionProcesses: async () => undefined,
    deleteSession: async (_dir, id) => {
      sessions.delete(id);
    },
    closeTerminals: async () => undefined,
    disposeDirectory: async () => undefined,
  };
  return { sessions, retired, client };
}

function harness(overrides: Partial<ControlPlaneWorktreeDeletionDeps> = {}) {
  const frames: ControlPlaneWrapperFrame[] = [];
  const f = fixture();
  const adapter = createControlPlaneWorktreeDeletion({
    emit: frame => frames.push(frame),
    clients: () => [f.client],
    retireDirectory: async dir => {
      f.retired.push(dir);
    },
    ...overrides,
  });
  return { adapter, frames, fixture: f };
}

function deferred() {
  return Promise.withResolvers<void>();
}

describe('worktree changes refresh cache invalidation', () => {
  test('evicts entries cached while the deletion fence was draining', async () => {
    const f = fixture();
    const refreshStarted = deferred();
    const releaseRefresh = deferred();
    const refreshCached = deferred();
    const activeGate = deferred();
    let fetchCalls = 0;
    const executor = createWorktreeGitExecutor({
      directory,
      allowUnseparatedIdentityForTest: true,
      now: () => 1_000,
      runGit: async args => {
        if (!args.includes('fetch')) throw new Error(`unexpected git ${args.join(' ')}`);
        fetchCalls += 1;
        if (fetchCalls === 1) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });

    const active = runDirectoryOperation(directory, async () => {
      await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
      refreshCached.resolve();
      await activeGate.promise;
    });
    await refreshStarted.promise;

    const preparation = prepareWorktreeDeletion(
      { worktreeId, directory, sessionIds: [] },
      { clients: [f.client], assertDirectory: async () => undefined }
    );
    releaseRefresh.resolve();
    await refreshCached.promise;
    expect(fetchCalls).toBe(1);

    activeGate.resolve();
    await active;
    await preparation;
    await refreshChangesRemotes(executor, { baseRef: 'origin/main' });
    expect(fetchCalls).toBe(2);
  });
});

describe('worktree cleanup timing', () => {
  test.each([false, true])('retains aggregate timing fields on failure=%s', async fail => {
    const f = fixture();
    f.sessions.set(sessionId(0), { id: sessionId(0), directory });
    const diagnostics: ControlDiagnosticFields[] = [];
    const run = deleteWorktree(
      { worktreeId, directory, sessionIds: [sessionId(0)] },
      {
        clients: [f.client],
        onDiagnostic: (_event, fields) =>
          diagnostics.push(controlDiagnosticFieldsSchema.parse(fields)),
        assertDirectory: async () => undefined,
        removeDirectory: async () => {
          if (fail) throw new Error('filesystem unavailable');
        },
      }
    );
    if (fail) {
      const error = await run.then(
        () => null,
        error => error
      );
      expect(error).toEqual(new Error('filesystem unavailable'));
    } else await run;
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({
      operation: 'worktree.prepareDeletion',
      manifestDiscoveryMs: expect.any(Number),
      sessionAbortMs: expect.any(Number),
    });
    expect(diagnostics[1]).toMatchObject({
      operation: 'worktree.delete',
      phase: fail ? 'failed' : 'completed',
      ok: !fail,
      processCleanupMs: expect.any(Number),
      terminalCleanupMs: expect.any(Number),
      sessionDeleteMs: expect.any(Number),
      sessionDeleteConfirmationMs: expect.any(Number),
      directoryDisposeMs: expect.any(Number),
      runtimeRetirementMs: expect.any(Number),
      directoryValidationMs: expect.any(Number),
      directoryRemovalMs: expect.any(Number),
    });
    if (fail) expect(diagnostics[1].rootDetachMs).toBeUndefined();
    else expect(diagnostics[1].rootDetachMs).toBeGreaterThanOrEqual(0);
  });
});

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

async function expectConflict(promise: Promise<unknown>): Promise<void> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe('Worktree session directory conflict');
}

function batchedDeletionFixture(count: number) {
  const f = fixture();
  const ids = Array.from({ length: count }, (_, index) => sessionId(index));
  const lookups = ids.map(deferred);
  const lookupStarted = ids.map(deferred);
  const stops = ids.map(deferred);
  const stopStarted = ids.map(deferred);
  const deletions = ids.map(deferred);
  const deletionStarted = ids.map(deferred);
  const events: string[] = [];
  const reads = new Map<string, number>();
  let activeLookups = 0;
  let activeStops = 0;
  let activeDeletions = 0;
  let maxLookups = 0;
  let maxStops = 0;
  let maxDeletions = 0;
  let lookupCount = 0;
  let stopCount = 0;
  let deletionCount = 0;
  for (const id of ids) f.sessions.set(id, { id, directory });
  const client: WorktreeKiloCleanupClient = {
    ...f.client,
    getSession: async (dir, id) => {
      const read = (reads.get(id) ?? 0) + 1;
      reads.set(id, read);
      if (read === 1) {
        const index = ids.indexOf(id);
        activeLookups++;
        lookupCount++;
        maxLookups = Math.max(maxLookups, activeLookups);
        lookupStarted[index].resolve();
        try {
          await lookups[index].promise;
        } finally {
          activeLookups--;
        }
      }
      return f.client.getSession(dir, id);
    },
    abortSession: async (_dir, id) => {
      events.push(`abort:${id}`);
    },
    children: async (_dir, id) => {
      events.push(`children:${id}`);
      return [];
    },
    stopSessionProcesses: async (_dir, id) => {
      const index = ids.indexOf(id);
      activeStops++;
      stopCount++;
      maxStops = Math.max(maxStops, activeStops);
      stopStarted[index].resolve();
      try {
        await stops[index].promise;
      } finally {
        activeStops--;
      }
    },
    closeTerminals: async () => {
      events.push('terminals');
    },
    deleteSession: async (dir, id) => {
      events.push(`delete:${id}`);
      const index = ids.indexOf(id);
      activeDeletions++;
      deletionCount++;
      maxDeletions = Math.max(maxDeletions, activeDeletions);
      deletionStarted[index].resolve();
      try {
        await deletions[index].promise;
      } finally {
        activeDeletions--;
      }
      await f.client.deleteSession(dir, id);
    },
    disposeDirectory: async () => {
      events.push('dispose');
    },
  };
  const run = () =>
    deleteWorktree(
      { worktreeId, directory, sessionIds: ids },
      {
        clients: [client],
        assertDirectory: async () => {
          events.push('validate');
        },
        detachTerminals: async () => {
          events.push('detachTerminals');
        },
        retireDirectory: async () => {
          events.push('retire');
        },
        removeDirectory: async () => {
          events.push('remove');
        },
      }
    );
  return {
    ids,
    lookups,
    lookupStarted,
    stops,
    stopStarted,
    deletions,
    deletionStarted,
    events,
    run,
    maxLookups: () => maxLookups,
    maxStops: () => maxStops,
    maxDeletions: () => maxDeletions,
    lookupCount: () => lookupCount,
    stopCount: () => stopCount,
    deletionCount: () => deletionCount,
  };
}

describe('direct worktree deletion batches', () => {
  test('bounds discovery, process, and deletion batches at eight with barriers', async () => {
    const f = batchedDeletionFixture(17);
    const result = f.run();
    await f.lookupStarted[7].promise;
    await flushMicrotasks();
    expect(f.events).toEqual(['validate']);
    for (const offset of [0, 8, 16]) {
      const end = Math.min(offset + 8, f.ids.length);
      const batch = f.ids.slice(offset, end);
      await f.lookupStarted[end - 1].promise;
      for (let index = end - 1; index > offset; index--) f.lookups[index].resolve();
      await flushMicrotasks();
      expect(f.maxLookups()).toBe(8);
      expect(f.lookupCount()).toBe(end);
      expect(f.events.filter(event => event.startsWith('abort:'))).toEqual(
        f.ids.slice(0, offset).map(id => `abort:${id}`)
      );
      expect(f.events).not.toContain('terminals');
      f.lookups[offset].resolve();
      await flushMicrotasks();
      expect(f.events.filter(event => batch.some(id => event.endsWith(`:${id}`)))).toEqual([
        ...batch.map(id => `abort:${id}`),
        ...batch.map(id => `children:${id}`),
      ]);
    }
    await f.stopStarted[7].promise;
    for (const offset of [0, 8, 16]) {
      const end = Math.min(offset + 8, f.ids.length);
      await f.stopStarted[end - 1].promise;
      for (let index = end - 1; index > offset; index--) f.stops[index].resolve();
      await flushMicrotasks();
      expect(f.maxStops()).toBe(8);
      expect(f.stopCount()).toBe(end);
      expect(f.events).not.toContain('detachTerminals');
      expect(f.events).not.toContain('remove');
      f.stops[offset].resolve();
      await flushMicrotasks();
    }
    await f.deletionStarted[7].promise;
    for (const offset of [0, 8, 16]) {
      const end = Math.min(offset + 8, f.ids.length);
      await f.deletionStarted[end - 1].promise;
      for (let index = end - 1; index > offset; index--) f.deletions[index].resolve();
      await flushMicrotasks();
      expect(f.maxDeletions()).toBe(8);
      expect(f.deletionCount()).toBe(end);
      expect(f.events).not.toContain('dispose');
      f.deletions[offset].resolve();
      await flushMicrotasks();
    }
    expect(await result).toEqual({ deleted: true, sessionIds: f.ids });
    const discoveryEvents = [0, 8, 16].flatMap(offset => {
      const batch = f.ids.slice(offset, offset + 8);
      return [...batch.map(id => `abort:${id}`), ...batch.map(id => `children:${id}`)];
    });
    expect(f.events).toEqual([
      'validate',
      ...discoveryEvents,
      'detachTerminals',
      'terminals',
      ...f.ids.map(id => `delete:${id}`),
      'dispose',
      'retire',
      'validate',
      'remove',
    ]);
  });

  test('reuses discovered owners and confirms each session once per client', async () => {
    const f = fixture();
    const ids = [sessionId(0), sessionId(1), sessionId(2)];
    for (const id of ids) f.sessions.set(id, { id, directory });
    const lookups = new Map<string, number>();
    const events: string[] = [];
    const clients = [0, 1].map(clientIndex => {
      const client: WorktreeKiloCleanupClient = {
        ...f.client,
        getSession: async (dir, id) => {
          const key = `${clientIndex}:${id}`;
          lookups.set(key, (lookups.get(key) ?? 0) + 1);
          events.push(`get:${clientIndex}:${id}`);
          return f.client.getSession(dir, id);
        },
        stopSessionProcesses: async (_dir, id) => {
          events.push(`stop:${id}`);
        },
        deleteSession: async (dir, id) => {
          events.push(`delete:${id}`);
          await f.client.deleteSession(dir, id);
        },
        closeTerminals: async () => undefined,
        disposeDirectory: async () => undefined,
      };
      return client;
    });
    await deleteWorktree(
      { worktreeId, directory, sessionIds: ids },
      {
        clients,
        assertDirectory: async () => undefined,
        removeDirectory: async () => undefined,
      }
    );
    expect([...lookups.values()]).toEqual(Array.from({ length: ids.length * 2 }, () => 2));
    const firstStop = events.indexOf(`stop:${ids[0]}`);
    expect(events.slice(0, firstStop).filter(event => event.startsWith('get:'))).toHaveLength(
      ids.length * 2
    );
  });

  test('reuses listing metadata without discovery getSession calls while checking children', async () => {
    const f = fixture();
    const parent = sessionId(0);
    const child = sessionId(1);
    for (const id of [parent, child]) f.sessions.set(id, { id, directory });
    const getSessionCalls: string[] = [];
    const childrenCalls: string[] = [];
    const deleted: string[] = [];
    let listCalls = 0;
    const client: WorktreeKiloCleanupClient = {
      ...f.client,
      listSessions: async dir => {
        listCalls += 1;
        expect(dir).toBe(directory);
        return [
          { id: parent, directory },
          { id: child, directory, parentID: parent },
        ];
      },
      getSession: async (dir, id) => {
        getSessionCalls.push(id);
        return f.client.getSession(dir, id);
      },
      children: async (_dir, id, listing) => {
        childrenCalls.push(id);
        if (!listing) throw new Error('children queried without its listing snapshot');
        return listing
          .filter(session => session.parentID === id)
          .map(session => ({ id: session.id, directory: session.directory }));
      },
      deleteSession: async (dir, id) => {
        deleted.push(id);
        await f.client.deleteSession(dir, id);
      },
    };
    const result = await deleteWorktree(
      { worktreeId, directory, sessionIds: [parent, child] },
      {
        clients: [client],
        assertDirectory: async () => undefined,
        removeDirectory: async () => undefined,
      }
    );
    expect(result).toEqual({ deleted: true, sessionIds: [parent, child] });
    expect(listCalls).toBe(1);
    expect(childrenCalls.sort()).toEqual([parent, child].sort());
    // Only post-delete confirmations read each owned session.
    expect(getSessionCalls.sort()).toEqual([parent, child].sort());
    expect(deleted).toEqual([child, parent]);
  });

  test('rejects cross-directory children reported for listed parents', async () => {
    const parent = sessionId(0);
    const child = sessionId(1);
    const otherDirectory = `/workspace/other/worktrees/${worktreeId}`;
    const client: WorktreeKiloCleanupClient = {
      ...fixture().client,
      listSessions: async () => [{ id: parent, directory }],
      children: async (_dir, id) =>
        id === parent ? [{ id: child, directory: otherDirectory }] : [],
    };
    let error: unknown;
    try {
      await prepareWorktreeDeletion(
        { worktreeId, directory, sessionIds: [parent] },
        { clients: [client], assertDirectory: async () => undefined }
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toEqual(new Error('Worktree child directory conflict'));
  });

  test('orders listed parents after unlisted children selected for deletion', async () => {
    const f = fixture();
    const parent = sessionId(0);
    const child = sessionId(1);
    for (const id of [parent, child]) f.sessions.set(id, { id, directory });
    const deleted: string[] = [];
    const client: WorktreeKiloCleanupClient = {
      ...f.client,
      listSessions: async () => [{ id: parent, directory }],
      children: async (_dir, id) => (id === parent ? [{ id: child, directory }] : []),
      deleteSession: async (dir, id) => {
        deleted.push(id);
        await f.client.deleteSession(dir, id);
      },
    };
    const result = await deleteWorktree(
      { worktreeId, directory, sessionIds: [parent, child] },
      {
        clients: [client],
        assertDirectory: async () => undefined,
        removeDirectory: async () => undefined,
      }
    );
    expect(result).toEqual({ deleted: true, sessionIds: [parent, child] });
    expect(deleted).toEqual([child, parent]);
  });

  test('falls back to getSession and children for sessions absent from the listing', async () => {
    const listed = sessionId(0);
    const unlisted = sessionId(1);
    const child = sessionId(2);
    const sessions = new Map([
      [unlisted, { id: unlisted, directory }],
      [child, { id: child, directory }],
    ]);
    const getCalls: string[] = [];
    const childrenCalls: string[] = [];
    const client: WorktreeKiloCleanupClient = {
      listSessionIds: async () => [listed],
      listSessions: async () => [{ id: listed, directory }],
      getSession: async (_dir, id) => {
        getCalls.push(id);
        return sessions.get(id) ?? null;
      },
      children: async (_dir, id) => {
        childrenCalls.push(id);
        return id === unlisted ? [{ id: child, directory }] : [];
      },
      abortSession: async () => undefined,
      stopSessionProcesses: async () => undefined,
      deleteSession: async () => undefined,
      closeTerminals: async () => undefined,
      disposeDirectory: async () => undefined,
    };
    const result = await prepareWorktreeDeletion(
      { worktreeId, directory, sessionIds: [listed, unlisted] },
      { clients: [client], assertDirectory: async () => undefined }
    );
    expect(result).toEqual([listed, unlisted, child]);
    expect(getCalls).toEqual([unlisted, child]);
    expect(childrenCalls).toEqual([listed, unlisted, child]);
  });

  test('rejects listed session directory conflicts before aborting or deleting', async () => {
    const id = sessionId(0);
    const otherDirectory = `/workspace/other/worktrees/${worktreeId}`;
    const calls: string[] = [];
    const client: WorktreeKiloCleanupClient = {
      listSessionIds: async () => [id],
      listSessions: async () => [{ id, directory: otherDirectory }],
      getSession: async () => {
        calls.push('get');
        return { id, directory };
      },
      children: async () => {
        calls.push('children');
        return [];
      },
      abortSession: async () => {
        calls.push('abort');
      },
      stopSessionProcesses: async () => {
        calls.push('stop');
      },
      deleteSession: async () => {
        calls.push('delete');
      },
      closeTerminals: async () => {
        calls.push('terminals');
      },
      disposeDirectory: async () => {
        calls.push('dispose');
      },
    };
    await expectConflict(
      prepareWorktreeDeletion(
        { worktreeId, directory, sessionIds: [id] },
        { clients: [client], assertDirectory: async () => undefined }
      )
    );
    await expectConflict(
      deleteWorktree(
        { worktreeId, directory, sessionIds: [id] },
        {
          clients: [client],
          assertDirectory: async () => undefined,
          removeDirectory: async () => undefined,
        }
      )
    );
    expect(calls).toEqual([]);
  });

  test('never lets a matching duplicate listing entry hide a conflicting directory', async () => {
    const id = sessionId(0);
    const otherDirectory = `/workspace/other/worktrees/${worktreeId}`;
    for (const sessions of [
      [
        { id, directory },
        { id, directory: otherDirectory },
      ],
      [
        { id, directory: otherDirectory },
        { id, directory },
      ],
    ]) {
      const calls: string[] = [];
      const client: WorktreeKiloCleanupClient = {
        listSessionIds: async () => [id],
        listSessions: async () => sessions,
        getSession: async () => null,
        children: async () => [],
        abortSession: async () => {
          calls.push('abort');
        },
        stopSessionProcesses: async () => {
          calls.push('stop');
        },
        deleteSession: async () => {
          calls.push('delete');
        },
        closeTerminals: async () => undefined,
        disposeDirectory: async () => undefined,
      };
      await expectConflict(
        deleteWorktree(
          { worktreeId, directory, sessionIds: [id] },
          {
            clients: [client],
            assertDirectory: async () => undefined,
            removeDirectory: async () => undefined,
          }
        )
      );
      expect(calls).toEqual([]);
    }
  });

  test('deletes children before parents even when both are listed', async () => {
    const f = fixture();
    const child = sessionId(0);
    const parent = sessionId(1);
    for (const id of [child, parent]) f.sessions.set(id, { id, directory });
    const started = deferred();
    const release = deferred();
    const events: string[] = [];
    const client: WorktreeKiloCleanupClient = {
      ...f.client,
      children: async (_dir, id) => (id === parent ? [{ id: child, directory }] : []),
      deleteSession: async (dir, id) => {
        events.push(`start:${id}`);
        started.resolve();
        if (id === child) await release.promise;
        events.push(`end:${id}`);
        await f.client.deleteSession(dir, id);
      },
    };
    const run = deleteWorktree(
      { worktreeId, directory, sessionIds: [child, parent] },
      {
        clients: [client],
        assertDirectory: async () => undefined,
        removeDirectory: async () => undefined,
      }
    );
    try {
      await started.promise;
      await flushMicrotasks();
      expect(events).toEqual([`start:${child}`]);
    } finally {
      release.resolve();
    }
    expect(await run).toEqual({ deleted: true, sessionIds: [child, parent] });
    expect(events).toEqual([`start:${child}`, `end:${child}`, `start:${parent}`, `end:${parent}`]);
  });

  test('terminates safely when reported children form a cycle', async () => {
    const f = fixture();
    const first = sessionId(0);
    const second = sessionId(1);
    for (const id of [first, second]) f.sessions.set(id, { id, directory });
    const deleted: string[] = [];
    const client: WorktreeKiloCleanupClient = {
      ...f.client,
      children: async (_dir, id) => [{ id: id === first ? second : first, directory }],
      deleteSession: async (dir, id) => {
        deleted.push(id);
        await f.client.deleteSession(dir, id);
      },
    };
    const result = await deleteWorktree(
      { worktreeId, directory, sessionIds: [first, second] },
      {
        clients: [client],
        assertDirectory: async () => undefined,
        removeDirectory: async () => undefined,
      }
    );
    expect(result).toEqual({ deleted: true, sessionIds: [first, second] });
    expect(deleted.sort()).toEqual([first, second]);
  });

  for (const phase of ['discovery', 'process'] as const) {
    test(`${phase} failure also waits for sibling owners of the same session`, async () => {
      const f = fixture();
      const id = sessionId(0);
      f.sessions.set(id, { id, directory });
      const gates = [deferred(), deferred()];
      const started = [deferred(), deferred()];
      const events: string[] = [];
      const failure = new Error(`${phase} owner failed`);
      const clients = gates.map((gate, index): WorktreeKiloCleanupClient => {
        let reads = 0;
        return {
          ...f.client,
          getSession: async (dir, session) => {
            if (++reads === 1 && phase === 'discovery') {
              started[index].resolve();
              await gate.promise;
            }
            return f.client.getSession(dir, session);
          },
          stopSessionProcesses: async () => {
            started[index].resolve();
            await gate.promise;
          },
          closeTerminals: async () => {
            events.push('terminals');
          },
          deleteSession: async () => {
            events.push('delete');
          },
          disposeDirectory: async () => {
            events.push('dispose');
          },
        };
      });
      let settled = false;
      const result = deleteWorktree(
        { worktreeId, directory, sessionIds: [id] },
        {
          clients,
          assertDirectory: async () => undefined,
          removeDirectory: async () => {
            events.push('remove');
          },
        }
      ).then(
        () => {
          settled = true;
          return null;
        },
        error => {
          settled = true;
          return error;
        }
      );
      await Promise.all(started.map(signal => signal.promise));
      gates[0].reject(failure);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(events).toEqual([]);
      gates[1].resolve();
      expect(await result).toBe(failure);
      expect(events).toEqual([]);
    });

    test(`${phase} failure waits for batch siblings and prevents later cleanup and removal`, async () => {
      const f = batchedDeletionFixture(9);
      let settled = false;
      const failure = new Error(`${phase} failed`);
      const result = f.run().then(
        () => {
          settled = true;
          return null;
        },
        error => {
          settled = true;
          return error;
        }
      );
      await f.lookupStarted[7].promise;
      if (phase === 'process') {
        for (const lookup of f.lookups) lookup.resolve();
        await f.stopStarted[7].promise;
      }
      const gates = phase === 'discovery' ? f.lookups : f.stops;
      gates[0].reject(failure);
      for (const gate of gates.slice(1, 7)) gate.resolve();
      await gates[0].promise.catch(() => undefined);
      await flushMicrotasks();
      expect(settled).toBe(false);
      expect(phase === 'discovery' ? f.lookupCount() : f.stopCount()).toBe(8);
      expect(f.events).not.toContain('detachTerminals');
      expect(f.events).not.toContain('remove');
      gates[7].resolve();
      expect(await result).toBe(failure);
      expect(phase === 'discovery' ? f.lookupCount() : f.stopCount()).toBe(8);
      expect(f.maxLookups()).toBe(8);
      expect(f.maxStops()).toBe(phase === 'process' ? 8 : 0);
      expect(f.events.some(event => event.startsWith('delete:'))).toBe(false);
      expect(f.events).not.toContain('dispose');
      expect(f.events).not.toContain('retire');
      expect(f.events).not.toContain('remove');
    });
  }
});

describe('control-plane wrapper worktree deletion (R2)', () => {
  test('answers a prepareDeletion with the discovered session manifest', async () => {
    const { adapter, frames, fixture: f } = harness();
    f.sessions.set(sessionId(0), { id: sessionId(0), directory });
    f.sessions.set(sessionId(1), { id: sessionId(1), directory });

    await adapter.handle(deletionRequest('worktree.prepareDeletion', 'req-prep', [sessionId(0)]));

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-prep',
        ok: true,
        result: { prepared: true, sessionIds: [sessionId(0), sessionId(1)] },
      },
    ]);
  });

  test('answers a delete with the confirmed manifest and retires the runtime', async () => {
    const { adapter, frames, fixture: f } = harness();
    f.sessions.set(sessionId(0), { id: sessionId(0), directory });

    await adapter.handle(deletionRequest('worktree.delete', 'req-del'));

    expect(f.retired).toEqual([directory]);
    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-del',
        ok: true,
        result: { deleted: true, sessionIds: [sessionId(0)] },
      },
    ]);
  });

  test('detaches directory terminals before deleting', async () => {
    const detached: string[] = [];
    const { adapter, fixture: f } = harness({
      detachTerminals: async dir => {
        detached.push(dir);
      },
    });
    f.sessions.set(sessionId(0), { id: sessionId(0), directory });

    await adapter.handle(deletionRequest('worktree.delete', 'req-terms'));

    expect(detached).toEqual([directory]);
  });

  test('reports a failed cleanup as a retryable not_ready result', async () => {
    const { adapter, frames } = harness({
      clients: () => {
        throw new Error('Kilo cleanup is unavailable');
      },
    });

    await adapter.handle(deletionRequest('worktree.delete', 'req-fail'));

    expect(frames).toEqual([
      {
        type: 'worktree.result',
        requestId: 'req-fail',
        ok: false,
        error: { code: 'not_ready', message: 'Kilo cleanup is unavailable', retryable: true },
      },
    ]);
  });

  test('rejects an invalid worktree directory without touching Kilo', async () => {
    const { adapter, frames } = harness();

    await adapter.handle({
      type: 'worktree.prepareDeletion',
      requestId: 'req-invalid',
      payload: { worktreeId, directory: '/etc', sessionIds: [sessionId(0)] },
    });

    expect(frames).toMatchObject([
      { type: 'worktree.result', requestId: 'req-invalid', ok: false, error: { retryable: true } },
    ]);
  });

  test('accepts legacy-shaped session ids and rejects wrong-length ids in the manifest', () => {
    const payload = (id: string) => ({ worktreeId, directory, sessionIds: [id] });

    expect(worktreeDeletePayloadSchema.safeParse(payload(`ses_${'z'.repeat(26)}`)).success).toBe(
      true
    );
    expect(worktreeDeletePayloadSchema.safeParse(payload(`ses_${'z'.repeat(25)}`)).success).toBe(
      false
    );
    expect(worktreeDeletePayloadSchema.safeParse(payload(`ses_${'z'.repeat(27)}`)).success).toBe(
      false
    );
  });
});

function startCleanupStub() {
  const deleted = new Set<string>();
  const sessions = new Map<string, string>();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const target = /^\/session\/([^/]+)(\/[a-z]+)?$/.exec(url.pathname);
      if (url.pathname === '/api/session' && request.method === 'GET') {
        return Response.json({ data: [], cursor: {} });
      }
      if (target && request.method === 'GET' && target[2] === '/children') {
        return Response.json([]);
      }
      if (target && request.method === 'GET') {
        const id = decodeURIComponent(target[1]);
        const sessionDirectory = sessions.get(id);
        if (deleted.has(id) || sessionDirectory === undefined) {
          return Response.json(
            { _tag: 'SessionNotFoundError', sessionID: id, message: 'not found' },
            { status: 404 }
          );
        }
        return Response.json({ id, directory: sessionDirectory });
      }
      if (target && target[2] === '/abort' && request.method === 'POST') {
        return Response.json(true);
      }
      if (url.pathname === '/pty' && request.method === 'GET') {
        return Response.json([]);
      }
      if (url.pathname === '/instance/dispose' && request.method === 'POST') {
        return Response.json(true);
      }
      if (/^\/background-process\/session\/[^/]+\/stop$/.test(url.pathname)) {
        return Response.json(true);
      }
      if (target && request.method === 'DELETE') {
        deleted.add(decodeURIComponent(target[1]));
        return Response.json(true);
      }
      return new Response(null, { status: 404 });
    },
  });
  return {
    server,
    sessions,
    deleted,
    client: createWorktreeKiloCleanupClient({ url: server.url.toString() }),
  };
}

test('lists worktree session metadata from paginated session responses', async () => {
  const first = sessionId(0);
  const second = sessionId(1);
  const conflicting = `/workspace/other/worktrees/${worktreeId}`;
  let listRequests = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/api/session' && request.method === 'GET') {
        listRequests += 1;
        const cursor = url.searchParams.get('cursor');
        if (!cursor) {
          return Response.json({
            data: [{ id: first, location: { directory }, time: { created: 1, updated: 1 } }],
            cursor: { next: 'page-2' },
          });
        }
        if (cursor === 'page-2') {
          return Response.json({
            data: [
              {
                id: first,
                location: { directory: conflicting },
                time: { created: 1, updated: 1 },
              },
              {
                id: second,
                location: { directory },
                parentID: first,
                time: { created: 1, updated: 1 },
              },
            ],
            cursor: { next: null },
          });
        }
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const client = createWorktreeKiloCleanupClient({ url: server.url.toString() });
    expect(await client.listSessions?.(directory)).toEqual([
      { id: first, directory },
      { id: first, directory: conflicting },
      { id: second, directory, parentID: first },
    ]);
    expect(await client.listSessionIds(directory)).toEqual([first, second]);
    expect(listRequests).toBe(4);
  } finally {
    await server.stop(true);
  }
});

describe('pinned worktree directory removal', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function tempRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-removal-')));
    roots.push(root);
    return root;
  }

  function worktreePath(root: string): string {
    return join(root, 'workspace', 'oauth-user', 'worktrees', worktreeId);
  }

  async function expectInvalidWorktreeDirectory(operation: Promise<void>): Promise<void> {
    try {
      await operation;
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('Invalid worktree directory');
      return;
    }
    throw new Error('Expected Invalid worktree directory');
  }

  test('removes nested contents without following an internal symlink', async () => {
    const root = tempRoot();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const worktree = worktreePath(root);
    mkdirSync(join(worktree, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(worktree, 'nested', 'deep', 'file.txt'), 'data');
    symlinkSync(outside, join(worktree, 'linked-directory'));

    await assertNoSymlinks(worktree);
    await removeWorktreeDirectory(worktree);

    expect(existsSync(worktree)).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  test('rejects a symlinked ancestor without touching its target', async () => {
    const root = tempRoot();
    const realParent = join(root, 'real-worktrees');
    const worktree = join(realParent, worktreeId);
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'keep.txt'), 'keep');
    const linkedParent = join(root, 'workspace', 'oauth-user', 'worktrees');
    mkdirSync(join(root, 'workspace', 'oauth-user'), { recursive: true });
    symlinkSync(realParent, linkedParent);

    await expectInvalidWorktreeDirectory(assertNoSymlinks(join(linkedParent, worktreeId)));
    await expectInvalidWorktreeDirectory(removeWorktreeDirectory(join(linkedParent, worktreeId)));
    expect(readFileSync(join(worktree, 'keep.txt'), 'utf8')).toBe('keep');
  });

  test('rejects a symlinked worktree leaf without touching its target', async () => {
    const root = tempRoot();
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const worktree = worktreePath(root);
    mkdirSync(join(root, 'workspace', 'oauth-user', 'worktrees'), { recursive: true });
    symlinkSync(outside, worktree);

    await expectInvalidWorktreeDirectory(assertNoSymlinks(worktree));
    await expectInvalidWorktreeDirectory(removeWorktreeDirectory(worktree));
    expect(lstatSync(worktree).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  test('rejects a non-directory worktree leaf without removing it', async () => {
    const root = tempRoot();
    const worktree = worktreePath(root);
    mkdirSync(join(root, 'workspace', 'oauth-user', 'worktrees'), { recursive: true });
    writeFileSync(worktree, 'not a directory');

    await expectInvalidWorktreeDirectory(assertNoSymlinks(worktree));
    await expectInvalidWorktreeDirectory(removeWorktreeDirectory(worktree));
    expect(readFileSync(worktree, 'utf8')).toBe('not a directory');
  });

  test('returns cleanly for a missing worktree directory', async () => {
    const root = tempRoot();
    const missing = worktreePath(root);

    await assertNoSymlinks(missing);
    await removeWorktreeDirectory(missing);
  });
});

describe('worktree deletion clears the session ruleset marker', () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  test('deleting the worktree removes the marker of its session', async () => {
    const id = sessionId(0);
    const permission = [{ permission: 'edit', pattern: '*', action: 'deny' as const }];
    // Outstanding markers live under $HOME, so the test owns their directory.
    const home = mkdtempSync(join(tmpdir(), 'worktree-delete-home-'));
    homes.push(home);
    const originalHome = process.env.HOME;
    process.env.HOME = home;
    const stub = startCleanupStub();
    stub.sessions.set(id, directory);
    try {
      await rememberSessionObligations(id, { permission });
      expect(await readSessionObligations(id)).toEqual({ permission });

      await deleteWorktree(
        { worktreeId, directory, sessionIds: [id] },
        { clients: [stub.client], removeDirectory: async () => undefined }
      );

      expect(stub.deleted.has(id)).toBe(true);
      expect(await readSessionObligations(id)).toBeUndefined();
    } finally {
      await stub.server.stop(true);
      await forgetSessionObligations(id).catch(() => undefined);
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    'a marker that cannot be removed does not fail the deletion',
    async () => {
      const id = sessionId(1);
      const permission = [{ permission: 'edit', pattern: '*', action: 'deny' as const }];
      const home = mkdtempSync(join(tmpdir(), 'worktree-delete-home-'));
      homes.push(home);
      const rulesets = join(home, '.kilo-control', 'rulesets');
      const originalHome = process.env.HOME;
      process.env.HOME = home;
      let readOnly = false;
      const stub = startCleanupStub();
      stub.sessions.set(id, directory);
      try {
        await rememberSessionObligations(id, { permission });
        chmodSync(rulesets, 0o500);
        readOnly = true;

        const result = await deleteWorktree(
          { worktreeId, directory, sessionIds: [id] },
          { clients: [stub.client], removeDirectory: async () => undefined }
        );

        expect(result).toEqual({ deleted: true, sessionIds: [id] });
        expect(stub.deleted.has(id)).toBe(true);
        expect(await readSessionObligations(id)).toEqual({ permission });
      } finally {
        if (readOnly) chmodSync(rulesets, 0o700);
        await stub.server.stop(true);
        await forgetSessionObligations(id).catch(() => undefined);
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
      }
    }
  );
});
