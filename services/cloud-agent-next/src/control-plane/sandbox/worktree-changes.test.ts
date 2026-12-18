import { describe, expect, it, vi } from 'vitest';
import {
  WORKTREE_CHANGES_SCHEMA_VERSION,
  WORKTREE_FILE_SCHEMA_VERSION,
  worktreeFileIdentity,
  type WorktreeChangesSnapshot,
  type WorktreeFileRecord,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  WORKTREE_RECOVERY_KEY,
  type WorktreeChangesContext,
} from '../../sandbox-session/worktree-changes.js';
import type { ControlPlaneControlResult } from '../../shared/control-plane-protocol.js';
import { createSharedWorktreeChanges } from './worktree-changes.js';

const WORKTREE_ID = 'worktree_test';
const PREFIX = `worktree_changes/${WORKTREE_ID}/`;
const CHANGES_KEY = `${PREFIX}${WORKTREE_CHANGES_KEY}`;
const DELETION_KEY = `worktree_deletion/${WORKTREE_ID}`;
const SOURCE_KEY = `${PREFIX}source`;

const context: WorktreeChangesContext = {
  session: { sessionId: 'workspace_test', kiloSessionId: 'kilo_test', directory: '/app' },
  ownerId: 'user_test',
  sandboxId: 'sandbox_test',
  worktreeId: WORKTREE_ID,
  provider: 'cloudflare',
  repository: { type: 'github', source: 'test/repo' },
  baseRef: 'refs/remotes/origin/main',
};

const comparison = {
  baseRef: 'refs/remotes/origin/main',
  head: 'b'.repeat(40),
  mergeBase: 'a'.repeat(40),
};

function listedFile(path: string, revision: number) {
  return {
    path,
    status: 'modified' as const,
    additions: 1,
    deletions: 1,
    tracked: true,
    binary: false,
    countsComplete: true,
    revision,
  };
}

function snapshot(
  revision: number,
  capturedAt = '2026-08-26T12:00:00.000Z',
  files = [listedFile('src/example.ts', revision)]
): WorktreeChangesSnapshot {
  return {
    schemaVersion: WORKTREE_CHANGES_SCHEMA_VERSION,
    capturedAt,
    revision,
    comparison,
    files,
    truncated: false,
  };
}

function record(path: string, revision: number): WorktreeFileRecord {
  return {
    schemaVersion: WORKTREE_FILE_SCHEMA_VERSION,
    revision,
    path,
    diff: { status: 'available', patch: `diff ${path}` },
    content: { status: 'available', source: 'current', text: `text ${path}` },
  };
}

function savedInput(snapshotValue: WorktreeChangesSnapshot, files: WorktreeFileRecord[]) {
  return { context, saved: { snapshot: snapshotValue, files } };
}

function fakeStorage(seed: Record<string, unknown> = {}) {
  const values = new Map(Object.entries(seed));
  const reads: string[] = [];
  const lists: string[] = [];
  const transactions = { count: 0 };
  const storage = {
    kv: {
      get: (key: string) => {
        reads.push(key);
        return values.get(key);
      },
      put: (key: string, value: unknown) => {
        values.set(key, value);
      },
      delete: (key: string) => values.delete(key),
      list: ({ prefix }: { prefix?: string } = {}) => {
        lists.push(prefix ?? '');
        return [...values].filter(([key]) => prefix === undefined || key.startsWith(prefix));
      },
    },
    transactionSync: <T>(callback: () => T) => {
      transactions.count++;
      return callback();
    },
  };
  return {
    values,
    reads,
    lists,
    transactions,
    readCount: (key: string) => reads.filter(read => read === key).length,
    storage: storage as unknown as DurableObjectStorage,
  };
}

function fixture(
  options: {
    seed?: Record<string, unknown>;
    capture?: () => Promise<ControlPlaneControlResult>;
  } = {}
) {
  const fake = fakeStorage(options.seed);
  const onSnapshot = vi.fn();
  const capture = vi.fn(
    options.capture ??
      (async (): Promise<ControlPlaneControlResult> => ({
        ok: false,
        error: { code: 'failed', message: 'capture failed', retryable: true },
      }))
  );
  const changes = createSharedWorktreeChanges({ storage: fake.storage, capture, onSnapshot });
  return { ...fake, changes, capture, onSnapshot };
}

const steadyStateCalls: [
  string,
  (changes: ReturnType<typeof createSharedWorktreeChanges>) => unknown,
][] = [
  ['get', changes => changes.get({ context })],
  [
    'getFile',
    changes =>
      changes.getFile(
        { context },
        { path: 'src/example.ts', expectedRevision: 1, scope: 'against-base-branch' }
      ),
  ],
  ['savedStates', changes => changes.savedStates({ context })],
  ['recovery', changes => changes.recovery({ context })],
];

describe('shared worktree changes', () => {
  it('reads only the saved snapshot key for getSavedSnapshot', () => {
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [SOURCE_KEY]: 'live',
        [DELETION_KEY]: { worktreeId: WORKTREE_ID },
      },
    });

    expect(f.changes.getSavedSnapshot(WORKTREE_ID)).toEqual(snapshot(3));
    expect(f.reads).toEqual([CHANGES_KEY]);
    expect(f.lists).toEqual([]);
    expect(f.values.get(CHANGES_KEY)).toEqual(snapshot(3));
  });

  it('reads only the snapshot and targeted file record for getSavedFile', () => {
    const listed = listedFile('src/example.ts', 3);
    const fileKey = `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listed)}`;
    const f = fixture({
      seed: {
        [CHANGES_KEY]: snapshot(3),
        [fileKey]: record('src/example.ts', 3),
        [SOURCE_KEY]: 'live',
        [DELETION_KEY]: { worktreeId: WORKTREE_ID },
      },
    });

    expect(
      f.changes.getSavedFile(WORKTREE_ID, { path: 'src/example.ts', expectedRevision: 3 })
    ).toMatchObject({ status: 'available', file: { path: 'src/example.ts', revision: 3 } });
    expect(f.reads).toEqual([CHANGES_KEY, fileKey]);
    expect(f.lists).toEqual([]);
    expect(f.transactions.count).toBe(1);
  });

  it.each(steadyStateCalls)(
    'does not read deletion or migration state on steady-state %s',
    (_name, call) => {
      const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3), [SOURCE_KEY]: 'live' } });

      call(f.changes);

      expect(f.readCount(DELETION_KEY)).toBe(0);
      expect(f.readCount(CHANGES_KEY)).toBe(1);
    }
  );

  it('reads the stored snapshot once during migration evaluation and promotes matching files', async () => {
    const files = [listedFile('src/example.ts', 7), listedFile('src/stale.ts', 7)];
    const f = fixture();

    await f.changes.get(
      savedInput(snapshot(7, undefined, files), [
        record('src/example.ts', 7),
        record('src/stale.ts', 6),
      ])
    );

    // One migration read plus the steady-state read performed by get().
    expect(f.readCount(CHANGES_KEY)).toBe(2);
    expect(f.onSnapshot).toHaveBeenCalledWith(context, 7);
    expect(f.values.get(CHANGES_KEY)).toMatchObject({ revision: 7 });
    const persistedFiles = [...f.values.keys()].filter(key =>
      key.startsWith(`${PREFIX}${WORKTREE_FILE_PREFIX}`)
    );
    expect(persistedFiles).toEqual([
      `${PREFIX}${WORKTREE_FILE_PREFIX}${worktreeFileIdentity(listedFile('src/example.ts', 7))}`,
    ]);
    expect(f.values.get(SOURCE_KEY)).toBe('migration');
    expect(f.values.has(`${PREFIX}${WORKTREE_RECOVERY_KEY}`)).toBe(false);
  });

  it('skips migration without reading stored changes when deletion has started', async () => {
    const f = fixture({ seed: { [DELETION_KEY]: { worktreeId: WORKTREE_ID } } });
    const initialKeys = [...f.values.keys()];

    await f.changes.get(savedInput(snapshot(7), [record('src/example.ts', 7)]));

    expect(f.readCount(DELETION_KEY)).toBe(1);
    // Only get()'s steady-state read; no pre-migration read.
    expect(f.readCount(CHANGES_KEY)).toBe(1);
    expect(f.onSnapshot).not.toHaveBeenCalled();
    expect([...f.values.keys()]).toEqual(initialKeys);
  });

  it('preserves recomputed revision rebasing against a newer live snapshot', async () => {
    const previous = snapshot(2, '2026-08-27T12:00:00.000Z');
    const f = fixture({ seed: { [CHANGES_KEY]: previous, [SOURCE_KEY]: 'migration' } });

    await f.changes.get(savedInput(snapshot(5), [record('src/example.ts', 5)]));

    expect(f.onSnapshot).toHaveBeenCalledWith(context, 6);
    expect(f.values.get(CHANGES_KEY)).toMatchObject({
      revision: 6,
      capturedAt: previous.capturedAt,
      files: previous.files,
    });
  });

  it('preserves invalid stored snapshot semantics', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: { invalid: true }, [SOURCE_KEY]: 'migration' } });

    const output = await f.changes.get(savedInput(snapshot(3), [record('src/example.ts', 3)]));

    expect(output).toEqual({ snapshot: null });
    expect(f.readCount(CHANGES_KEY)).toBe(2);
    expect(f.onSnapshot).not.toHaveBeenCalled();
    expect(f.values.get(CHANGES_KEY)).toEqual({ invalid: true });
  });

  it('returns capture errors without reading stored changes', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });

    const output = await f.changes.refresh({ context });

    expect(output.status).toBe('failed');
    // Only capture()'s initial steady-state read.
    expect(f.readCount(CHANGES_KEY)).toBe(1);
  });

  it('fences successful captures superseded by a newer stored revision', async () => {
    const f = fixture({ seed: { [CHANGES_KEY]: snapshot(3) } });
    f.capture.mockImplementation(async () => {
      // Simulate a concurrent snapshot advance to the capture's requested revision.
      f.values.set(CHANGES_KEY, snapshot(4));
      return { ok: true, result: {} };
    });

    const output = await f.changes.refresh({ context });

    expect(output.status).toBe('failed');
    expect(f.capture).toHaveBeenCalledTimes(1);
  });
});
