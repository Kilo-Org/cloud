import { describe, expect, it, vi } from 'vitest';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  WORKTREE_FILE_SCHEMA_VERSION,
  worktreeFileIdentity,
  type GetWorktreeChangesOutput,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { SessionEventQueries } from './event-queries.js';
import type { SessionMetadata } from '../../persistence/session-metadata.js';
import {
  classifyWorktreeChangesEvent,
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
} from '../../sandbox-session/worktree-changes.js';
import type { SharedWorktreeChangesInput } from '../sandbox/worktree-changes.js';
import {
  createControlPlaneWorktreeChanges,
  type SharedWorktreeChangesPeer,
} from './worktree-changes.js';

const SESSION_ID = 'workspace_test';
const WORKTREE_ID = 'worktree_test';

const metadata = {
  metadataSchemaVersion: 2,
  identity: { sessionId: SESSION_ID, userId: 'user_test' },
  auth: { kiloSessionId: 'kilo_test' },
  lifecycle: { version: 1, timestamp: 1 },
  repository: { type: 'github', repo: 'test/repo' },
  workspace: {
    sandboxId: `sbx-${'a'.repeat(48)}`,
    worktreeId: WORKTREE_ID,
    workspacePath: '/app',
  },
} satisfies SessionMetadata;

const legacyFile = {
  path: 'src/example.ts',
  status: 'modified',
  additions: 2,
  deletions: 1,
  tracked: true,
  binary: false,
  countsComplete: true,
} as const;

const legacySnapshot: WorktreeChangesSnapshot = {
  schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
  revision: 3,
  capturedAt: '2026-08-26T12:00:00.000Z',
  comparison: {
    baseRef: 'refs/remotes/origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
  files: [{ ...legacyFile, revision: 3 }],
  truncated: false,
};

const legacyRecord: WorktreeFileRecord = {
  schemaVersion: WORKTREE_FILE_SCHEMA_VERSION,
  revision: 3,
  path: legacyFile.path,
  diff: {
    status: 'available',
    patch:
      'diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1 @@\n-old\n+new\n',
  },
  content: { status: 'available', source: 'current', text: 'new\n' },
};

function legacyKeys() {
  return {
    snapshot: WORKTREE_CHANGES_KEY,
    recovery: WORKTREE_RECOVERY_KEY,
    file: `${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(legacySnapshot.files[0])}`,
  };
}

function fakeStorage() {
  const values = new Map<string, unknown>();
  const storage = {
    kv: {
      get: (key: string) => values.get(key),
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
      list: ({ prefix }: { prefix?: string } = {}) =>
        [...values].filter(([key]) => prefix === undefined || key.startsWith(prefix)),
    },
    transactionSync: <T>(callback: () => T) => callback(),
  };
  return { values, storage: storage as unknown as DurableObjectStorage };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fixture(options: { metadata?: SessionMetadata | null } = {}) {
  const { values, storage } = fakeStorage();
  const savedPayloads: NonNullable<SharedWorktreeChangesInput['saved']>[] = [];
  const seedResult: GetWorktreeChangesOutput = { snapshot: null };
  let seed: (
    input: SharedWorktreeChangesInput
  ) => Promise<GetWorktreeChangesOutput | undefined> = async () => undefined;
  const refresh = vi.fn<SharedWorktreeChangesPeer['refreshWorktreeChanges']>(async () => ({
    status: 'failed' as const,
    snapshot: null,
  }));
  const getWorktreeChanges = vi.fn<SharedWorktreeChangesPeer['getWorktreeChanges']>(async input => {
    if (input.saved !== undefined) {
      savedPayloads.push(input.saved);
      const migrated = await seed(input);
      if (migrated !== undefined) return migrated;
    }
    return seedResult;
  });
  const peer = {
    getWorktreeChanges,
    getWorktreeFile: vi.fn(async () => ({ status: 'not_captured' as const })),
    getWorktreeChangeStates: vi.fn(async () => ({ snapshot: null, states: [] })),
    refreshWorktreeChanges: refresh,
    getWorktreeRecovery: vi.fn(async () => undefined),
  } as unknown as SharedWorktreeChangesPeer;
  const getMetadata = vi.fn(() => (options.metadata === undefined ? metadata : options.metadata));
  const getSharedPeer = vi.fn(() => peer);
  const waitUntilTasks: Promise<unknown>[] = [];
  const flush = async () => {
    while (waitUntilTasks.length > 0) {
      await Promise.all(waitUntilTasks.splice(0));
    }
  };
  const changes = createControlPlaneWorktreeChanges({
    storage,
    sessionId: SESSION_ID,
    eventQueries: { insertUnique: () => null } as unknown as SessionEventQueries,
    broadcast: () => undefined,
    getMetadata,
    getDirectory: () => '/app',
    getSharedPeer,
    capture: vi.fn(async () => ({
      ok: false as const,
      error: { code: 'not_ready', message: 'no', retryable: true },
    })),
    waitUntil: promise => {
      waitUntilTasks.push(promise);
    },
  });
  return {
    changes,
    values,
    storage,
    peer,
    refresh,
    getMetadata,
    getSharedPeer,
    getWorktreeChanges,
    savedPayloads,
    flush,
    setSeed: (
      next: (input: SharedWorktreeChangesInput) => Promise<GetWorktreeChangesOutput | undefined>
    ) => {
      seed = next;
    },
  };
}

function seedLegacy(values: Map<string, unknown>): void {
  const keys = legacyKeys();
  values.set(keys.snapshot, legacySnapshot);
  values.set(keys.recovery, {
    revision: legacySnapshot.revision,
    recovery: { files: [{ path: 'src/example.ts', status: 'modified', patch: 'net' }] },
  });
  values.set(keys.file, legacyRecord);
}

describe('control-plane worktree changes', () => {
  it('ignores non-worktree events before reading metadata and handles worktree events', () => {
    const { changes, getMetadata } = fixture({ metadata: null });

    changes.onEvent('session.part.delta', { sessionID: 'kilo_test' });
    changes.onEvent('session.created', { sessionID: 'kilo_test' });
    expect(getMetadata).not.toHaveBeenCalled();

    changes.onEvent('session.turn.close', { sessionID: 'kilo_test' });
    expect(getMetadata).toHaveBeenCalledTimes(1);
  });

  it('prefilters exactly the events the manager classifies as triggers', () => {
    const types = [
      'session.worktree.changed',
      'session.turn.close',
      'session.error',
      'session.message.outcome',
      'session.idle',
      'session.status',
      'session.part.delta',
      'session.created',
    ];
    for (const type of types) {
      const { changes, getMetadata } = fixture({ metadata: null });
      changes.onEvent(type, { sessionID: 'kilo_test' });
      expect(getMetadata).toHaveBeenCalledTimes(
        classifyWorktreeChangesEvent(type) === null ? 0 : 1
      );
    }
  });

  it('refreshes for each classified event type with a matching session id', async () => {
    const directEvents: Array<[string, Record<string, unknown>]> = [
      ['session.worktree.changed', { sessionID: 'kilo_test' }],
      ['session.turn.close', { sessionID: 'kilo_test' }],
      ['session.error', { sessionID: 'kilo_test' }],
      ['session.message.outcome', { sessionID: 'kilo_test' }],
    ];
    for (const [type, properties] of directEvents) {
      const { changes, refresh, flush } = fixture();
      changes.onEvent(type, properties);
      await flush();
      expect(refresh).toHaveBeenCalledTimes(1);
    }
    const interruptionEvents: Array<[string, Record<string, unknown>]> = [
      ['session.idle', { sessionID: 'kilo_test' }],
      ['session.status', { sessionID: 'kilo_test', status: { type: 'idle' } }],
    ];
    for (const [type, properties] of interruptionEvents) {
      const { changes, refresh, flush } = fixture();
      changes.markInterrupted();
      changes.onEvent(type, properties);
      await flush();
      expect(refresh).toHaveBeenCalledTimes(1);
    }
  });

  it('retains a pending interruption across a worktree change and settles it once on idle', async () => {
    const { changes, refresh, flush } = fixture();
    changes.markInterrupted();

    changes.onEvent('session.worktree.changed', { sessionID: 'kilo_test' });
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);

    changes.onEvent('session.idle', { sessionID: 'kilo_test' });
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);

    changes.onEvent('session.idle', { sessionID: 'kilo_test' });
    await flush();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('clears a pending interruption on each terminal event', async () => {
    for (const type of ['session.turn.close', 'session.error', 'session.message.outcome']) {
      const { changes, refresh, flush } = fixture();
      changes.markInterrupted();

      changes.onEvent(type, { sessionID: 'kilo_test' });
      await flush();
      expect(refresh).toHaveBeenCalledTimes(1);

      changes.onEvent('session.idle', { sessionID: 'kilo_test' });
      await flush();
      expect(refresh).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps a pending interruption for invalid status and unrelated, child or missing session ids', async () => {
    const { changes, refresh, flush } = fixture();
    changes.markInterrupted();

    changes.onEvent('session.part.delta', { sessionID: 'kilo_test' });
    changes.onEvent('session.worktree.changed', { sessionID: 'kilo_child' });
    changes.onEvent('session.idle', {});
    changes.onEvent('session.status', { sessionID: 'kilo_test', status: { type: 'busy' } });
    changes.onEvent('session.status', { sessionID: 'kilo_test' });
    changes.onEvent('session.error', { sessionID: 'kilo_child' });
    await flush();
    expect(refresh).not.toHaveBeenCalled();

    changes.onEvent('session.idle', { sessionID: 'kilo_test' });
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);

    changes.onEvent('session.idle', { sessionID: 'kilo_test' });
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('treats an id-less wrapper outcome as terminal for this route', async () => {
    const { changes, refresh, flush } = fixture();

    changes.onOutcome({});
    await flush();
    expect(refresh).toHaveBeenCalledTimes(1);

    const second = fixture();
    second.changes.markInterrupted();
    second.changes.onOutcome({});
    await second.flush();
    expect(second.refresh).toHaveBeenCalledTimes(1);

    second.changes.onEvent('session.idle', { sessionID: 'kilo_test' });
    await second.flush();
    expect(second.refresh).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent legacy seeding and purges Session DO KV once the peer accepts it', async () => {
    const { changes, values, savedPayloads, getWorktreeChanges } = fixture();
    seedLegacy(values);
    const migrated: GetWorktreeChangesOutput = {
      snapshot: { ...legacySnapshot, revision: 7 },
    };
    const postSeed: GetWorktreeChangesOutput = {
      snapshot: { ...legacySnapshot, revision: 8 },
    };
    const gate = deferred<GetWorktreeChangesOutput>();
    getWorktreeChanges.mockImplementation(async input => {
      if (input.saved !== undefined) {
        savedPayloads.push(input.saved);
        return gate.promise;
      }
      return postSeed;
    });
    const keys = legacyKeys();

    const first = changes.get();
    const second = changes.get();
    await vi.waitFor(() => expect(getWorktreeChanges).toHaveBeenCalledTimes(1));
    expect(savedPayloads).toHaveLength(1);
    expect(savedPayloads[0].snapshot.revision).toBe(legacySnapshot.revision);

    gate.resolve(migrated);
    await expect(first).resolves.toEqual(migrated);
    await expect(second).resolves.toEqual(migrated);
    expect(getWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(savedPayloads).toHaveLength(1);
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(false);
    }

    await expect(changes.get()).resolves.toEqual(postSeed);
    expect(getWorktreeChanges).toHaveBeenCalledTimes(2);
    expect(savedPayloads).toHaveLength(1);
  });

  it('reuses the migrated snapshot for the refresh fallback without a second peer read', async () => {
    const { changes, values, savedPayloads, peer, getWorktreeChanges, setSeed } = fixture();
    seedLegacy(values);
    const migrated: GetWorktreeChangesOutput = {
      snapshot: { ...legacySnapshot, revision: 6 },
    };
    setSeed(async () => migrated);

    await expect(changes.refresh()).resolves.toEqual({
      status: 'failed',
      snapshot: migrated.snapshot,
    });
    expect(peer.refreshWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(getWorktreeChanges).toHaveBeenCalledTimes(1);
    expect(savedPayloads).toHaveLength(1);
    const keys = legacyKeys();
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(false);
    }
  });

  it('routes non-snapshot operations to their own shared peer method after migration', async () => {
    const { changes, values, peer, getWorktreeChanges } = fixture();
    seedLegacy(values);
    await changes.get();
    getWorktreeChanges.mockClear();

    await changes.getFile({ path: 'src/example.ts' });
    await changes.recovery();
    await changes.changeStates();

    expect(peer.getWorktreeFile).toHaveBeenCalledTimes(1);
    expect(peer.getWorktreeRecovery).toHaveBeenCalledTimes(1);
    expect(peer.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(getWorktreeChanges).not.toHaveBeenCalled();
  });

  it('reads a legacy session capture passively without seeding the shared worktree', async () => {
    const { changes, values, savedPayloads, peer, getWorktreeChanges } = fixture();
    seedLegacy(values);
    const keys = legacyKeys();

    const result = await changes.changeStates({ seedLegacy: false });

    expect(result.snapshot).toEqual(legacySnapshot);
    expect(savedPayloads).toHaveLength(0);
    expect(getWorktreeChanges).not.toHaveBeenCalled();
    expect(peer.getWorktreeChangeStates).not.toHaveBeenCalled();
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(true);
    }
  });

  it('promotes the selected session capture when seeding is requested', async () => {
    const { changes, values, savedPayloads, peer } = fixture();
    seedLegacy(values);
    const keys = legacyKeys();
    vi.mocked(peer.getWorktreeChangeStates).mockResolvedValue({
      snapshot: legacySnapshot,
      states: [],
    });

    const result = await changes.changeStates();

    expect(result.snapshot).toEqual(legacySnapshot);
    expect(savedPayloads).toHaveLength(1);
    expect(peer.getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(false);
    }
  });

  it('does not re-send migrated legacy snapshots after a Session DO wake', async () => {
    const first = fixture();
    seedLegacy(first.values);
    await first.changes.get();
    expect(first.savedPayloads).toHaveLength(1);

    const second = fixture();
    for (const [key, value] of first.values) second.values.set(key, value);
    expect(second.values.size).toBe(0);
    await second.changes.get();
    expect(second.savedPayloads).toHaveLength(0);
    expect(second.getWorktreeChanges).toHaveBeenCalledTimes(1);
  });

  it('preserves legacy KV and retries migration when seeding fails', async () => {
    const { changes, values, savedPayloads, setSeed } = fixture();
    seedLegacy(values);
    const keys = legacyKeys();

    setSeed(async () => {
      throw new Error('peer unavailable');
    });
    await expect(changes.get()).rejects.toThrow('peer unavailable');
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(true);
    }
    expect(savedPayloads).toHaveLength(1);

    setSeed(async () => ({ snapshot: null }));
    await changes.get();
    expect(savedPayloads).toHaveLength(2);
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(false);
    }
  });

  it('seeds before the wrapper refresh and keeps concurrent reads off the refresh path', async () => {
    const { changes, values, savedPayloads, setSeed, refresh, getWorktreeChanges } = fixture();
    seedLegacy(values);
    const order: string[] = [];
    const refreshedSnapshot: WorktreeChangesSnapshot = { ...legacySnapshot, revision: 4 };
    const refreshGate = deferred<{ status: 'failed'; snapshot: WorktreeChangesSnapshot }>();
    refresh.mockImplementation(async () => {
      order.push('refresh');
      return refreshGate.promise;
    });
    setSeed(async () => {
      order.push('seed');
      return { snapshot: null };
    });

    const refreshing = changes.refresh();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(order).toEqual(['seed', 'refresh']);
    expect(savedPayloads).toHaveLength(1);

    await expect(changes.get()).resolves.toEqual({ snapshot: null });
    expect(getWorktreeChanges).toHaveBeenCalledTimes(2);
    refreshGate.resolve({ status: 'failed', snapshot: refreshedSnapshot });
    await expect(refreshing).resolves.toEqual({ status: 'failed', snapshot: refreshedSnapshot });
    expect(getWorktreeChanges).toHaveBeenCalledTimes(2);
  });

  it('keeps the durable shared snapshot when refresh returns early without one', async () => {
    const { changes, values, getWorktreeChanges } = fixture();
    seedLegacy(values);
    await changes.get();
    getWorktreeChanges.mockClear();
    const sharedSnapshot: WorktreeChangesSnapshot = { ...legacySnapshot, revision: 5 };
    getWorktreeChanges.mockResolvedValue({ snapshot: sharedSnapshot });
    changes.beginPreparation();

    await expect(changes.refresh()).resolves.toEqual({
      status: 'offline',
      snapshot: sharedSnapshot,
    });
    expect(getWorktreeChanges).toHaveBeenCalledTimes(1);
  });

  it('forwards the bundled states request to the shared refresh peer', async () => {
    const { changes, refresh } = fixture();
    const states = [
      {
        path: 'src/example.ts',
        revision: 3,
        diff: { status: 'available' as const },
        content: { status: 'available' as const, source: 'current' as const },
      },
    ];
    refresh.mockResolvedValue({
      status: 'offline',
      snapshot: legacySnapshot,
      states,
    });

    await expect(changes.refresh({ includeChangeStates: true })).resolves.toEqual({
      status: 'offline',
      snapshot: legacySnapshot,
      states,
    });
    expect(refresh.mock.calls[0]?.[1]).toEqual({ includeChangeStates: true });
  });

  it('does not request bundled states for an ordinary refresh', async () => {
    const { changes, refresh } = fixture();

    await changes.refresh();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('does not return bundled states to a refresh that did not request them', async () => {
    const { changes, refresh } = fixture();
    const gate = deferred<void>();
    const states = [
      {
        path: 'src/example.ts',
        revision: 3,
        diff: { status: 'available' as const },
        content: { status: 'available' as const, source: 'current' as const },
      },
    ];
    let calls = 0;
    refresh.mockImplementation(async (_input, request) => {
      calls += 1;
      if (calls === 1) {
        await gate.promise;
        return { status: 'offline', snapshot: legacySnapshot };
      }
      expect(request).toEqual({ includeChangeStates: true });
      return { status: 'offline', snapshot: legacySnapshot, states };
    });

    const plain = changes.refresh();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const withStates = changes.refresh({ includeChangeStates: true });
    gate.resolve(undefined);

    const [plainResult, statesResult] = await Promise.all([plain, withStates]);
    expect(plainResult).toEqual({ status: 'offline', snapshot: legacySnapshot });
    expect(plainResult).not.toHaveProperty('states');
    expect(statesResult).toEqual({ status: 'offline', snapshot: legacySnapshot, states });
  });

  it('reads bundled snapshot and states together when a requested refresh returns early', async () => {
    const { changes, values, peer, getWorktreeChanges } = fixture();
    seedLegacy(values);
    await changes.get();
    getWorktreeChanges.mockClear();
    const sharedSnapshot: WorktreeChangesSnapshot = { ...legacySnapshot, revision: 5 };
    const states = [
      {
        path: 'src/example.ts',
        revision: 5,
        diff: { status: 'available' as const },
        content: { status: 'available' as const, source: 'current' as const },
      },
    ];
    const getWorktreeChangeStates = vi.fn(async () => ({
      snapshot: sharedSnapshot,
      states,
    }));
    (
      peer as unknown as { getWorktreeChangeStates: typeof getWorktreeChangeStates }
    ).getWorktreeChangeStates = getWorktreeChangeStates;
    changes.beginPreparation();

    await expect(changes.refresh({ includeChangeStates: true })).resolves.toEqual({
      status: 'offline',
      snapshot: sharedSnapshot,
      states,
    });
    expect(getWorktreeChangeStates).toHaveBeenCalledTimes(1);
    expect(getWorktreeChanges).not.toHaveBeenCalled();
  });

  it('leaves standalone sessions without a worktree on local storage', async () => {
    const { changes, values, getSharedPeer, savedPayloads } = fixture({
      metadata: {
        ...metadata,
        workspace: {
          sandboxId: metadata.workspace.sandboxId,
          workspacePath: metadata.workspace.workspacePath,
        },
      },
    });
    seedLegacy(values);
    const keys = legacyKeys();

    const result = await changes.get();
    expect(result.snapshot?.revision).toBe(legacySnapshot.revision);
    expect(getSharedPeer).not.toHaveBeenCalled();
    expect(savedPayloads).toHaveLength(0);
    for (const key of [keys.snapshot, keys.recovery, keys.file]) {
      expect(values.has(key)).toBe(true);
    }
  });
});
