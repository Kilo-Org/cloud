import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_MAX_TOTAL_BYTES,
} from '../../shared/workspace-artifacts.js';
import migrations from './drizzle/migrations.js';
import {
  clearWorkspaceArtifactsForDeletion,
  commitArtifact,
  createWorkspaceArtifactIndex,
  deleteArtifact,
  deleteArtifactForUser,
  nextWorkspaceArtifactOrphanSweepAt,
  reserveArtifactUpload,
  type ArtifactOwners,
  type WorkspaceArtifactIndex,
} from './workspace-artifacts.js';

const SANDBOX_ID = 'sandbox-1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const clock = { now: 1_000 };
  const counters = { transactions: 0 };
  const statements: Array<{ sql: string; params: SQLInputValue[] }> = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      counters.transactions += 1;
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    kv: {
      get: (key: string) => kv.get(key),
      put: (key: string, value: unknown) => {
        kv.set(key, value);
      },
      delete: (key: string) => kv.delete(key),
      list: ({ prefix }: { prefix?: string } = {}) =>
        [...kv.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix)),
    },
    getAlarm: async () => null,
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  counters.transactions = 0;
  statements.length = 0;
  const index = createWorkspaceArtifactIndex({
    db,
    storage,
    sandboxId: SANDBOX_ID,
    now: () => clock.now,
  });
  const insertArtifact = (input: { path: string; hash: string; size: number }) => {
    sqlite
      .prepare(
        `INSERT INTO workspace_artifacts (
          relative_path, object_key, content_hash, size_bytes, content_type, updated_at
        ) VALUES (?, ?, ?, ?, 'text/plain', 1)`
      )
      .run(input.path, `${SANDBOX_ID}/stored`, input.hash, input.size);
    kv.set('workspace_artifacts_revision', 1);
  };
  return { index, kv, clock, counters, db, sqlite, statements, storage, insertArtifact };
}

const IDENTITY = {
  sandboxId: SANDBOX_ID,
  allocationId: 'allocation-1',
  wrapperInstanceId: 'wrapper-1',
};

function artifactOwners(index: WorkspaceArtifactIndex): ArtifactOwners {
  return {
    artifacts: index,
    allocation: {
      read: async () =>
        ({
          kind: 'connected',
          allocationId: IDENTITY.allocationId,
          wrapperId: IDENTITY.wrapperInstanceId,
        }) as never,
    },
  };
}

function artifactPlatform(owners: () => ArtifactOwners) {
  const calls = { reschedule: 0 };
  const platform = {
    sandboxId: SANDBOX_ID,
    env: () => ({ WORKSPACE_ARTIFACTS_BUCKET: {} }),
    timers: () => ({ reconnectMs: 0, providerStopAttemptMs: 0 }),
    waitUntil: () => {},
    enqueue: async <T>(task: () => Promise<T> | T): Promise<T> => await task(),
    dispatch: async () => ({}),
    reschedule: async () => {
      calls.reschedule += 1;
      nextWorkspaceArtifactOrphanSweepAt(platform as never, owners());
    },
    armBy: async () => {},
  };
  return { platform, calls };
}

function isAggregateScan(statement: { sql: string }): boolean {
  return (
    (/workspace_artifact_orphans/i.test(statement.sql) && /\bcount\(/i.test(statement.sql)) ||
    (/workspace_artifacts/i.test(statement.sql) && /\bsum\(/i.test(statement.sql))
  );
}

async function upload(
  index: WorkspaceArtifactIndex,
  input: { path: string; hash: string; size: number }
): Promise<void> {
  const reserved = index.reserve({
    relativePath: input.path,
    sizeBytes: input.size,
    contentHash: input.hash,
  });
  expect(reserved.status).toBe('ok');
  if (reserved.status !== 'ok') throw new Error('reserve failed');
  const committed = index.commit({
    relativePath: input.path,
    objectKey: reserved.objectKey,
    contentHash: input.hash,
    sizeBytes: input.size,
    contentType: 'text/plain',
  });
  expect(committed.status).toBe('committed');
}

describe('workspace artifact index reserve short-circuit', () => {
  it('returns unchanged without a transaction, orphan, or reservation when hash and size match', async () => {
    const { index, kv, counters, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });
    counters.transactions = 0;

    expect(
      index.reserve({ relativePath: 'report.txt', sizeBytes: 4, contentHash: HASH_A })
    ).toEqual({ status: 'unchanged', revision: 1 });
    expect(counters.transactions).toBe(0);
    expect([...kv.keys()].filter(key => key.startsWith('workspace_artifact_reservation:'))).toEqual(
      []
    );
  });

  it('still reserves when the content hash matches but the size differs', async () => {
    const { index, kv, counters, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });
    counters.transactions = 0;

    const reserved = index.reserve({
      relativePath: 'report.txt',
      sizeBytes: 5,
      contentHash: HASH_A,
    });
    expect(reserved.status).toBe('ok');
    expect(counters.transactions).toBe(1);
    const reservations = [...kv.keys()].filter(key =>
      key.startsWith('workspace_artifact_reservation:')
    );
    expect(reservations).toHaveLength(1);
  });

  it('still reserves when the content hash differs', async () => {
    const { index, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'report.txt', hash: HASH_A, size: 4 });

    const reserved = index.reserve({
      relativePath: 'report.txt',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    expect(reserved.status).toBe('ok');
  });
});

describe('workspace artifact index caches', () => {
  it('keeps full-table aggregate scans bounded while uploading many files', async () => {
    const { index, statements } = await sqliteFixture();
    for (let i = 0; i < 12; i++) {
      await upload(index, {
        path: `file-${i}.txt`,
        hash: i.toString(16).padStart(64, '0'),
        size: 3,
      });
    }

    expect(statements.filter(isAggregateScan).length).toBeLessThanOrEqual(2);
  });

  it('keeps quota accounting exact across inserts, replacements, deletes, and clears', async () => {
    const { index, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'big.bin', hash: HASH_A, size: WORKSPACE_ARTIFACT_MAX_TOTAL_BYTES });

    // Shrinking replacement frees the cached byte total.
    await upload(index, { path: 'big.bin', hash: HASH_B, size: 1 });
    await upload(index, {
      path: 'new.bin',
      hash: HASH_A,
      size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });

    const deleted = index.deleteForUser({ relativePath: 'big.bin', expectedHash: HASH_B });
    expect(deleted.status).toBe('deleted');
    await upload(index, {
      path: 'another.bin',
      hash: HASH_B,
      size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });

    expect(index.clear()).toBe(2);
    await upload(index, {
      path: 'after-clear.bin',
      hash: HASH_A,
      size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });
  });

  it('enforces the file quota from the incrementally updated totals', async () => {
    const { index, sqlite } = await sqliteFixture();
    sqlite.exec('BEGIN');
    const insert = sqlite.prepare(
      `INSERT INTO workspace_artifacts (
        relative_path, object_key, content_hash, size_bytes, content_type, updated_at
      ) VALUES (?, ?, ?, 1, 'text/plain', 1)`
    );
    for (let i = 0; i < 999; i++) {
      insert.run(`f-${i}.txt`, `${SANDBOX_ID}/key-${i}`, HASH_A);
    }
    sqlite.exec('COMMIT');

    await upload(index, { path: 'last.txt', hash: HASH_A, size: 1 });
    expect(
      index.reserve({ relativePath: 'over.txt', sizeBytes: 1, contentHash: HASH_A }).status
    ).toBe('quota_exceeded');

    expect(index.deleteForUser({ relativePath: 'f-0.txt', expectedHash: HASH_A }).status).toBe(
      'deleted'
    );
    index.removeOrphans([`${SANDBOX_ID}/key-0`]);
    expect(
      index.reserve({ relativePath: 'over.txt', sizeBytes: 1, contentHash: HASH_A }).status
    ).toBe('ok');
  });

  it('expires caches by TTL and on backwards clock jumps', async () => {
    const { index, clock, statements } = await sqliteFixture();
    await upload(index, { path: 'a.txt', hash: HASH_A, size: 4 });

    statements.length = 0;
    clock.now += 60_001;
    const reservedByTtl = index.reserve({
      relativePath: 'b.txt',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    expect(reservedByTtl.status).toBe('ok');
    expect(statements.filter(isAggregateScan).length).toBeGreaterThanOrEqual(2);
    if (reservedByTtl.status !== 'ok') throw new Error('reserve failed');
    index.commit({
      relativePath: 'b.txt',
      objectKey: reservedByTtl.objectKey,
      contentHash: HASH_B,
      sizeBytes: 4,
      contentType: 'text/plain',
    });

    statements.length = 0;
    clock.now -= 1;
    expect(index.reserve({ relativePath: 'c.txt', sizeBytes: 4, contentHash: HASH_A }).status).toBe(
      'ok'
    );
    expect(statements.filter(isAggregateScan).length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the original read timestamp on incremental updates so caches still expire', async () => {
    const { index, clock, statements } = await sqliteFixture();
    await upload(index, { path: 'a.txt', hash: HASH_A, size: 4 });

    clock.now += 30_000;
    await upload(index, { path: 'b.txt', hash: HASH_B, size: 4 });

    statements.length = 0;
    clock.now += 30_001;
    expect(index.reserve({ relativePath: 'c.txt', sizeBytes: 4, contentHash: HASH_A }).status).toBe(
      'ok'
    );
    expect(statements.filter(isAggregateScan).length).toBeGreaterThanOrEqual(2);
  });

  it('ignores absent and duplicate keys when removing orphans from the cached count', async () => {
    const { index, kv, sqlite } = await sqliteFixture();
    sqlite.exec('BEGIN');
    const insert = sqlite.prepare(
      `INSERT INTO workspace_artifacts (
        relative_path, object_key, content_hash, size_bytes, content_type, updated_at
      ) VALUES (?, ?, ?, 1, 'text/plain', 1)`
    );
    for (let i = 0; i < 998; i++) {
      insert.run(`f-${i}.txt`, `${SANDBOX_ID}/key-${i}`, HASH_A);
    }
    sqlite.exec('COMMIT');
    kv.set('workspace_artifacts_revision', 1);

    const first = index.reserve({ relativePath: 'p.txt', sizeBytes: 1, contentHash: HASH_A });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('reserve failed');
    const second = index.reserve({ relativePath: 'q.txt', sizeBytes: 1, contentHash: HASH_A });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('reserve failed');

    index.removeOrphans([second.objectKey, second.objectKey, `${SANDBOX_ID}/absent`]);
    await upload(index, { path: 'last.txt', hash: HASH_B, size: 1 });
    expect(
      index.reserve({ relativePath: 'over.txt', sizeBytes: 1, contentHash: HASH_A }).status
    ).toBe('quota_exceeded');
  });

  it('recomputes cached totals when the stored revision changes', async () => {
    const { index, kv, sqlite, statements } = await sqliteFixture();
    await upload(index, { path: 'a.txt', hash: HASH_A, size: 4 });

    sqlite
      .prepare('UPDATE workspace_artifacts SET size_bytes = 10 WHERE relative_path = ?')
      .run('a.txt');
    kv.set('workspace_artifacts_revision', 2);
    statements.length = 0;
    expect(index.reserve({ relativePath: 'b.txt', sizeBytes: 4, contentHash: HASH_B }).status).toBe(
      'ok'
    );
    expect(
      statements.some(
        statement => /workspace_artifacts/i.test(statement.sql) && /\bsum\(/i.test(statement.sql)
      )
    ).toBe(true);
  });

  it('invalidates incrementally updated caches when a transaction rolls back', async () => {
    const { index, sqlite, statements } = await sqliteFixture();
    await upload(index, { path: 'a.txt', hash: HASH_A, size: 4 });
    const reserved = index.reserve({
      relativePath: 'b.txt',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    expect(reserved.status).toBe('ok');
    if (reserved.status !== 'ok') throw new Error('reserve failed');

    sqlite.exec(
      `CREATE TRIGGER fail_artifact_insert BEFORE INSERT ON workspace_artifacts
       BEGIN SELECT RAISE(ABORT, 'insert failed'); END;`
    );
    expect(() =>
      index.commit({
        relativePath: 'b.txt',
        objectKey: reserved.objectKey,
        contentHash: HASH_B,
        sizeBytes: 4,
        contentType: 'text/plain',
      })
    ).toThrow('insert failed');
    sqlite.exec('DROP TRIGGER fail_artifact_insert');

    statements.length = 0;
    expect(index.reserve({ relativePath: 'c.txt', sizeBytes: 4, contentHash: HASH_A }).status).toBe(
      'ok'
    );
    expect(statements.filter(isAggregateScan).length).toBeGreaterThanOrEqual(2);
  });
});

describe('workspace artifact orphan query plans', () => {
  it('reads and claims orphans through the queued_at covering index without a temp sort', async () => {
    const { index, sqlite, statements } = await sqliteFixture();
    sqlite
      .prepare('INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)')
      .run(`${SANDBOX_ID}/orphan`, 1);

    const plans: string[] = [];
    const recordPlan = (run: () => void) => {
      statements.length = 0;
      run();
      const query = statements.find(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      );
      expect(query).toBeDefined();
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
        .all(...(query!.params as SQLInputValue[]));
      for (const row of plan) {
        const detail = (row as { detail?: unknown }).detail;
        plans.push(typeof detail === 'string' ? detail : '');
      }
    };

    recordPlan(() => expect(index.earliestOrphanAt()).toBe(1));
    recordPlan(() =>
      expect(index.claimOrphans(100, 60 * 60 * 1_000)).toEqual([`${SANDBOX_ID}/orphan`])
    );

    expect(
      plans.every(detail => detail.includes('workspace_artifact_orphans_queued_at_object_key_idx'))
    ).toBe(true);
    expect(plans.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
    expect(
      plans.some(detail => /^SCAN workspace_artifact_orphans(?! USING COVERING)/i.test(detail))
    ).toBe(false);
  });
});

describe('workspace artifact orphan sweep scheduling', () => {
  it('looks up the earliest orphan at most once across a reserve schedule and reschedule', async () => {
    const { index, statements, storage } = await sqliteFixture();
    const owners = artifactOwners(index);
    const { platform, calls } = artifactPlatform(() => owners);

    const reserved = await reserveArtifactUpload(platform as never, storage, owners, IDENTITY, {
      relativePath: 'a.txt',
      sizeBytes: 4,
    });
    expect(reserved.status).toBe('ok');
    expect(calls.reschedule).toBe(1);
    const earliestQueries = statements.filter(
      statement =>
        /^\s*select\b/i.test(statement.sql) &&
        /queued_at/i.test(statement.sql) &&
        /order by/i.test(statement.sql)
    );
    expect(earliestQueries).toHaveLength(1);
  });

  it('schedules on replacement commits that queue an orphan but not on new-file commits', async () => {
    const { index, storage } = await sqliteFixture();
    const owners = artifactOwners(index);
    const { platform, calls } = artifactPlatform(() => owners);

    const first = await reserveArtifactUpload(platform as never, storage, owners, IDENTITY, {
      relativePath: 'a.txt',
      sizeBytes: 4,
      contentHash: HASH_A,
    });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('reserve failed');
    calls.reschedule = 0;
    const committed = await commitArtifact(platform as never, storage, owners, IDENTITY, {
      relativePath: 'a.txt',
      objectKey: first.objectKey,
      contentHash: HASH_A,
      sizeBytes: 4,
      contentType: 'text/plain',
    });
    expect(committed.status).toBe('committed');
    expect(calls.reschedule).toBe(0);

    const second = await reserveArtifactUpload(platform as never, storage, owners, IDENTITY, {
      relativePath: 'a.txt',
      sizeBytes: 5,
      contentHash: HASH_B,
    });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('reserve failed');
    calls.reschedule = 0;
    const replaced = await commitArtifact(platform as never, storage, owners, IDENTITY, {
      relativePath: 'a.txt',
      objectKey: second.objectKey,
      contentHash: HASH_B,
      sizeBytes: 5,
      contentType: 'text/plain',
    });
    expect(replaced.status).toBe('committed');
    expect(calls.reschedule).toBe(1);
  });

  it('skips rescheduling for no-op deletes and clears, but schedules when an orphan is queued', async () => {
    const { index, db, insertArtifact, storage } = await sqliteFixture();
    const owners = artifactOwners(index);
    const { platform, calls } = artifactPlatform(() => owners);

    calls.reschedule = 0;
    const absent = await deleteArtifactForUser(platform as never, storage, owners, {
      relativePath: 'missing.txt',
      expectedHash: HASH_A,
    });
    expect(absent.status).toBe('absent');
    expect(calls.reschedule).toBe(0);

    insertArtifact({ path: 'a.txt', hash: HASH_A, size: 4 });
    const mismatch = await deleteArtifactForUser(platform as never, storage, owners, {
      relativePath: 'a.txt',
      expectedHash: HASH_B,
    });
    expect(mismatch.status).toBe('hash_mismatch');
    expect(calls.reschedule).toBe(0);

    await clearWorkspaceArtifactsForDeletion(platform as never, storage, db, owners);
    expect(calls.reschedule).toBe(1);

    calls.reschedule = 0;
    await clearWorkspaceArtifactsForDeletion(platform as never, storage, db, owners);
    expect(calls.reschedule).toBe(0);

    insertArtifact({ path: 'c.txt', hash: HASH_A, size: 4 });
    calls.reschedule = 0;
    const deleted = await deleteArtifact(platform as never, storage, owners, IDENTITY, {
      relativePath: 'c.txt',
      expectedHash: HASH_A,
    });
    expect(deleted.status).toBe('deleted');
    expect(calls.reschedule).toBe(1);

    insertArtifact({ path: 'd.txt', hash: HASH_B, size: 4 });
    calls.reschedule = 0;
    const deletedForUser = await deleteArtifactForUser(platform as never, storage, owners, {
      relativePath: 'd.txt',
      expectedHash: HASH_B,
    });
    expect(deletedForUser.status).toBe('deleted');
    expect(calls.reschedule).toBe(1);
  });
});
