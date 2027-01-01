import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_MAX_FILES,
  WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
} from '../../shared/workspace-artifacts.js';
import type { Platform } from './platform.js';
import migrations from './drizzle/migrations.js';
import {
  createWorkspaceArtifactIndex,
  nextWorkspaceArtifactOrphanSweepAt,
  reserveArtifactUpload,
} from './workspace-artifacts.js';

const SANDBOX_ID = 'sandbox-1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function sqliteFixture(options: { now?: () => number } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const counters = { transactions: 0, kvReads: 0, kvLists: 0 };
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
      get: (key: string) => {
        counters.kvReads += 1;
        return kv.get(key);
      },
      put: (key: string, value: unknown) => {
        kv.set(key, value);
      },
      delete: (key: string) => kv.delete(key),
      list: ({ prefix }: { prefix?: string } = {}) => {
        counters.kvLists += 1;
        return [...kv.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix));
      },
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  counters.transactions = 0;
  counters.kvReads = 0;
  counters.kvLists = 0;
  statements.length = 0;
  const index = createWorkspaceArtifactIndex({
    db,
    storage,
    sandboxId: SANDBOX_ID,
    now: options.now ?? (() => 1_000),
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
    // Raw seeding simulates rows that predate the durable totals ledger.
    kv.delete('workspace_artifacts_totals');
  };
  return { index, db, storage, kv, counters, sqlite, statements, insertArtifact };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function isArtifactAggregate(statement: { sql: string }): boolean {
  return (
    /^\s*select\b/i.test(statement.sql) &&
    /workspace_artifacts/i.test(statement.sql) &&
    !/workspace_artifact_orphans/i.test(statement.sql) &&
    /\bcount\s*\(/i.test(statement.sql) &&
    /\bsum\s*\(/i.test(statement.sql)
  );
}

function commitReserved(
  index: ReturnType<typeof createWorkspaceArtifactIndex>,
  objectKey: string,
  relativePath: string,
  contentHash: string,
  sizeBytes: number
) {
  return index.commit({
    relativePath,
    objectKey,
    contentHash,
    sizeBytes,
    contentType: 'text/plain',
  });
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

describe('workspace artifact queued orphan bytes', () => {
  it('charges non-replay queued orphan bytes against the reservation quota', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(index.reserve({ relativePath: 'overflow.bin', sizeBytes: 1 })).toEqual({
      status: 'busy',
    });
  });

  it('returns quota_exceeded when committed bytes alone exceed the byte quota', async () => {
    const { index, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }

    expect(
      index.reserve({ relativePath: 'overflow.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
    ).toEqual({ status: 'quota_exceeded' });
  });

  it('excludes spilled replay receipts from the queued orphan byte quota', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`v1-idempotency/replay/${SANDBOX_ID}.json`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.reserve({
        relativePath: 'replay-free.bin',
        sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      }).status
    ).toBe('ok');
  });

  it('charges other queued orphan bytes when committing a new artifact', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 9; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    const reserved = index.reserve({ relativePath: 'new.bin', sizeBytes: 1 });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.commit({
        relativePath: 'new.bin',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 1,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'busy' });
    const rejected = sqlite
      .prepare('SELECT size_bytes FROM workspace_artifact_orphans WHERE object_key = ?')
      .get(reserved.objectKey) as { size_bytes: number } | undefined;
    expect(rejected?.size_bytes).toBe(0);
  });

  it('stops charging a rejected upload when committed bytes alone exceed the byte quota', async () => {
    const { index, kv, sqlite, insertArtifact } = await sqliteFixture();
    const reserved = index.reserve({ relativePath: 'new.bin', sizeBytes: 1 });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }

    expect(
      index.commit({
        relativePath: 'new.bin',
        objectKey: reserved.objectKey,
        contentHash: HASH_A,
        sizeBytes: 1,
        contentType: 'text/plain',
      })
    ).toEqual({ status: 'quota_exceeded' });
    const rejected = sqlite
      .prepare('SELECT size_bytes FROM workspace_artifact_orphans WHERE object_key = ?')
      .get(reserved.objectKey) as { size_bytes: number } | undefined;
    expect(rejected?.size_bytes).toBe(0);
    expect(kv.has(`workspace_artifact_reservation:${reserved.objectKey}`)).toBe(false);
  });

  it('charges the full replacement size when queued orphan bytes are pending', async () => {
    const { index, sqlite, insertArtifact } = await sqliteFixture();
    insertArtifact({
      path: 'target.bin',
      hash: HASH_A,
      size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
    });
    for (let position = 0; position < 8; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/orphan`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);

    expect(
      index.reserve({
        relativePath: 'target.bin',
        sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      })
    ).toEqual({ status: 'busy' });
  });
});

describe('workspace artifact quota ledger', () => {
  it('bootstraps once from legacy rows and enforces the file quota boundary', async () => {
    const { index, kv, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < WORKSPACE_ARTIFACT_MAX_FILES - 1; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: 1,
      });
    }
    statements.length = 0;

    const reserved = index.reserve({ relativePath: 'last.bin', sizeBytes: 2 });
    expect(reserved.status).toBe('ok');
    expect(statements.filter(isArtifactAggregate)).toHaveLength(1);
    expect(kv.get('workspace_artifacts_totals')).toEqual({
      count: WORKSPACE_ARTIFACT_MAX_FILES - 1,
      bytes: WORKSPACE_ARTIFACT_MAX_FILES - 1,
    });
    if (reserved.status !== 'ok') throw new Error('reserve failed');

    statements.length = 0;
    expect(index.reserve({ relativePath: 'overflow.bin', sizeBytes: 1 })).toEqual({
      status: 'quota_exceeded',
    });
    expect(statements.filter(isArtifactAggregate)).toHaveLength(0);

    expect(commitReserved(index, reserved.objectKey, 'last.bin', HASH_A, 2).status).toBe(
      'committed'
    );
    expect(kv.get('workspace_artifacts_totals')).toEqual({
      count: WORKSPACE_ARTIFACT_MAX_FILES,
      bytes: WORKSPACE_ARTIFACT_MAX_FILES + 1,
    });
    expect(index.reserve({ relativePath: 'overflow-2.bin', sizeBytes: 1 })).toEqual({
      status: 'quota_exceeded',
    });
  });

  it('keeps exact totals across replacements, deletions, clearing and index recreation', async () => {
    const { index, db, storage, kv, sqlite, statements } = await sqliteFixture();
    const first = index.reserve({ relativePath: 'a.bin', sizeBytes: 10 });
    if (first.status !== 'ok') throw new Error('reserve failed');
    expect(commitReserved(index, first.objectKey, 'a.bin', HASH_A, 10).status).toBe('committed');
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 10 });

    const replacement = index.reserve({ relativePath: 'a.bin', sizeBytes: 4 });
    if (replacement.status !== 'ok') throw new Error('replacement reserve failed');
    expect(commitReserved(index, replacement.objectKey, 'a.bin', HASH_B, 4).status).toBe(
      'committed'
    );
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 4 });

    const second = index.reserve({ relativePath: 'b.bin', sizeBytes: 6 });
    if (second.status !== 'ok') throw new Error('second reserve failed');
    expect(commitReserved(index, second.objectKey, 'b.bin', HASH_A, 6).status).toBe('committed');
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 2, bytes: 10 });

    expect(index.deleteForUser({ relativePath: 'a.bin', expectedHash: HASH_B })).toEqual({
      status: 'deleted',
      revision: 4,
    });
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 6 });
    expect(index.deleteForUser({ relativePath: 'b.bin', expectedHash: HASH_A })).toEqual({
      status: 'deleted',
      revision: 5,
    });
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 0, bytes: 0 });

    const third = index.reserve({ relativePath: 'c.bin', sizeBytes: 8 });
    if (third.status !== 'ok') throw new Error('third reserve failed');
    expect(commitReserved(index, third.objectKey, 'c.bin', HASH_B, 8).status).toBe('committed');
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 8 });
    expect(index.clear()).toBe(1);
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 0, bytes: 0 });
    expect(sqlite.prepare('SELECT count(*) AS count FROM workspace_artifacts').get()).toEqual({
      count: 0,
    });

    const recreated = createWorkspaceArtifactIndex({
      db,
      storage,
      sandboxId: SANDBOX_ID,
      now: () => 2_000,
    });
    statements.length = 0;
    const fresh = recreated.reserve({ relativePath: 'fresh.bin', sizeBytes: 3 });
    if (fresh.status !== 'ok') throw new Error('fresh reserve failed');
    expect(commitReserved(recreated, fresh.objectKey, 'fresh.bin', HASH_A, 3).status).toBe(
      'committed'
    );
    expect(statements.filter(isArtifactAggregate)).toHaveLength(0);
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 3 });
  });

  it('leaves the ledger unchanged when a mutating transaction rolls back', async () => {
    const { index, kv, sqlite } = await sqliteFixture();
    const reserved = index.reserve({ relativePath: 'rollback.bin', sizeBytes: 10 });
    if (reserved.status !== 'ok') throw new Error('reserve failed');
    expect(commitReserved(index, reserved.objectKey, 'rollback.bin', HASH_A, 10).status).toBe(
      'committed'
    );
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 10 });

    sqlite.exec(
      "CREATE TRIGGER reject_artifact_delete BEFORE DELETE ON workspace_artifacts BEGIN SELECT RAISE(ABORT, 'delete failed'); END"
    );
    expect(() =>
      index.deleteForUser({ relativePath: 'rollback.bin', expectedHash: HASH_A })
    ).toThrow();
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 10 });
    expect(sqlite.prepare('SELECT count(*) AS count FROM workspace_artifacts').get()).toEqual({
      count: 1,
    });

    sqlite.exec('DROP TRIGGER reject_artifact_delete');
    expect(index.deleteForUser({ relativePath: 'rollback.bin', expectedHash: HASH_A }).status).toBe(
      'deleted'
    );
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 0, bytes: 0 });
  });

  it('does not persist a bootstrap ledger when its transaction rolls back', async () => {
    const { index, kv, sqlite, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'legacy.bin', hash: HASH_A, size: 12 });
    sqlite.exec(
      "CREATE TRIGGER reject_orphan_insert BEFORE INSERT ON workspace_artifact_orphans BEGIN SELECT RAISE(ABORT, 'orphan failed'); END"
    );
    expect(() => index.reserve({ relativePath: 'new.bin', sizeBytes: 1 })).toThrow();
    expect(kv.has('workspace_artifacts_totals')).toBe(false);

    sqlite.exec('DROP TRIGGER reject_orphan_insert');
    const reserved = index.reserve({ relativePath: 'new.bin', sizeBytes: 1 });
    expect(reserved.status).toBe('ok');
    expect(kv.get('workspace_artifacts_totals')).toEqual({ count: 1, bytes: 12 });
  });

  it('bounds aggregate artifact work across repeated reserve and commit operations', async () => {
    const { index, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 40; position += 1) {
      insertArtifact({
        path: `legacy/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: 4,
      });
    }
    statements.length = 0;

    for (let position = 0; position < 30; position += 1) {
      const relativePath = `upload/${position}.bin`;
      const reserved = index.reserve({ relativePath, sizeBytes: 4 });
      if (reserved.status !== 'ok') throw new Error(`reserve ${position} failed`);
      expect(
        commitReserved(index, reserved.objectKey, relativePath, `${position}`.padStart(64, 'f'), 4)
          .status
      ).toBe('committed');
    }
    expect(statements.filter(isArtifactAggregate)).toHaveLength(1);
  });

  it('avoids duplicate artifact and orphan lookups', async () => {
    const { index, kv, sqlite, statements, insertArtifact } = await sqliteFixture();
    insertArtifact({ path: 'replace.bin', hash: HASH_A, size: 4 });
    statements.length = 0;

    const reserved = index.reserve({
      relativePath: 'replace.bin',
      sizeBytes: 4,
      contentHash: HASH_B,
    });
    expect(reserved.status).toBe('ok');
    const artifactLookups = statements.filter(
      statement =>
        /^\s*select\b/i.test(statement.sql) &&
        /workspace_artifacts/i.test(statement.sql) &&
        !/workspace_artifact_orphans/i.test(statement.sql) &&
        /\bwhere\b/i.test(statement.sql)
    );
    expect(artifactLookups).toHaveLength(1);

    insertArtifact({ path: 'same.bin', hash: HASH_A, size: 4 });
    const objectKey = `${SANDBOX_ID}/same`;
    sqlite
      .prepare('UPDATE workspace_artifacts SET object_key = ? WHERE relative_path = ?')
      .run(objectKey, 'same.bin');
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(objectKey, 4, 1);
    kv.set(`workspace_artifact_reservation:${objectKey}`, {
      sandboxId: SANDBOX_ID,
      expiresAt: 1_000 + WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
      sizeBytes: 4,
    });
    statements.length = 0;

    expect(commitReserved(index, objectKey, 'same.bin', HASH_A, 4)).toEqual({
      status: 'unchanged',
      revision: 1,
    });
    const orphanLookups = statements.filter(
      statement =>
        /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
    );
    expect(orphanLookups).toHaveLength(1);
  });

  it('re-reads a mutated earliest orphan across the scheduling await and consumes snapshots once', async () => {
    let currentNow = 7_000;
    const { index, storage, sqlite, statements } = await sqliteFixture({ now: () => currentNow });
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run(`${SANDBOX_ID}/later`, 1, 5_000);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const alarm = deferred<number | null>();
      const alarmStarted = deferred<void>();
      const getAlarm = () => {
        alarmStarted.resolve();
        return alarm.promise;
      };
      (storage as unknown as { getAlarm: typeof getAlarm }).getAlarm = getAlarm;
      const reschedules: Array<{
        first: number | null;
        second: number | null;
        firstQueries: number;
        secondQueries: number;
      }> = [];
      const owners = {
        artifacts: index,
        allocation: {
          read: async () => ({
            kind: 'connected',
            allocationId: 'allocation-1',
            wrapperId: 'wrapper-1',
          }),
        },
      };
      const platform = {
        sandboxId: SANDBOX_ID,
        env: () => ({ WORKSPACE_ARTIFACTS_BUCKET: {} }) as never,
        enqueue: async <T>(task: () => Promise<T> | T): Promise<T> => task(),
        reschedule: async (_state: unknown, snapshot: unknown) => {
          const beforeFirst = statements.filter(
            statement =>
              /^\s*select\b/i.test(statement.sql) &&
              /workspace_artifact_orphans/i.test(statement.sql)
          ).length;
          const first = nextWorkspaceArtifactOrphanSweepAt(
            platform as never,
            owners,
            snapshot as never
          );
          const afterFirst = statements.filter(
            statement =>
              /^\s*select\b/i.test(statement.sql) &&
              /workspace_artifact_orphans/i.test(statement.sql)
          ).length;
          const second = nextWorkspaceArtifactOrphanSweepAt(
            platform as never,
            owners,
            snapshot as never
          );
          const afterSecond = statements.filter(
            statement =>
              /^\s*select\b/i.test(statement.sql) &&
              /workspace_artifact_orphans/i.test(statement.sql)
          ).length;
          reschedules.push({
            first,
            second,
            firstQueries: afterFirst - beforeFirst,
            secondQueries: afterSecond - afterFirst,
          });
        },
      };
      const identity = {
        sandboxId: SANDBOX_ID,
        allocationId: 'allocation-1',
        wrapperInstanceId: 'wrapper-1',
      };

      const pending = reserveArtifactUpload(
        platform as unknown as Platform,
        storage,
        owners as never,
        identity,
        { relativePath: 'new.bin', sizeBytes: 1 }
      );
      await alarmStarted.promise;
      currentNow = 2_000;
      index.queueReplayArtifact('v1-idempotency/replay.json', 602_000);
      alarm.resolve(604_000);
      expect((await pending).status).toBe('ok');

      expect(reschedules).toHaveLength(1);
      expect(reschedules[0]).toEqual({
        first: 602_000,
        second: 602_000,
        firstQueries: 0,
        secondQueries: 1,
      });
    } finally {
      now.mockRestore();
    }
  });
});

function queryPlansFor(
  sqlite: DatabaseSync,
  statements: Array<{ sql: string; params: SQLInputValue[] }>,
  pattern: RegExp
): string[] {
  const query = statements.find(
    statement => pattern.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
  );
  expect(query).toBeDefined();
  return sqlite
    .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
    .all(...(query!.params as SQLInputValue[]))
    .map(row => {
      const detail = (row as { detail?: unknown }).detail;
      return typeof detail === 'string' ? detail : '';
    });
}

function expectIndexedSearch(plans: string[], indexName: string): void {
  const scans = plans.filter(detail => /^(?:SEARCH|SCAN)\b/i.test(detail));
  expect(scans.length).toBeGreaterThan(0);
  expect(
    scans.every(
      detail =>
        detail.startsWith('SEARCH ') && detail.includes('USING') && detail.includes(indexName)
    )
  ).toBe(true);
  expect(plans.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
  expect(plans.some(detail => /^SCAN workspace_artifact_orphans/i.test(detail))).toBe(false);
}

describe('workspace artifact orphan queries', () => {
  it('only claim orphans whose reservation TTL has elapsed without reading KV for future orphans', async () => {
    const { index, sqlite, counters, statements } = await sqliteFixture();
    const at = 60 * 60 * 1_000;
    sqlite
      .prepare('INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)')
      .run(`${SANDBOX_ID}/future`, at);
    counters.kvReads = 0;
    statements.length = 0;

    expect(index.claimOrphans(100, at)).toEqual([]);
    expect(counters.kvReads).toBe(0);
    const plans = queryPlansFor(sqlite, statements, /^\s*select\b/i);
    expectIndexedSearch(plans, 'workspace_artifact_orphans_queued_at_object_key_idx');
    expect(plans.some(detail => detail.includes('queued_at<?'))).toBe(true);
  });

  it('aggregates non-replay orphans on both sides of the replay range with one indexed query during reserve', async () => {
    const { index, kv, sqlite, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 6; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    const insertOrphan = sqlite.prepare(
      'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
    );
    // Committed artifacts use 6 slots; each non-replay side adds 2 more. Together they push
    // the 50 MB reservation over the byte quota, but dropping either side leaves it fitting.
    insertOrphan.run(`${SANDBOX_ID}/orphan-a`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run(`${SANDBOX_ID}/orphan-b`, WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run('v1-idempotency0/orphan-a', WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run('v1-idempotency0/orphan-b', WORKSPACE_ARTIFACT_MAX_FILE_BYTES, 1);
    insertOrphan.run(
      'v1-idempotency/workspace/replay.json',
      4 * WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      1
    );
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'busy.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
        .status
    ).toBe('busy');
    const orphanQueries = statements.filter(
      statement =>
        /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
    );
    expect(orphanQueries).toHaveLength(1);
    expectIndexedSearch(
      queryPlansFor(sqlite, statements, /^\s*select\b/i),
      'sqlite_autoindex_workspace_artifact_orphans_1'
    );

    // The replay receipt alone would exceed the quota if it were charged, so an accepted
    // reservation shows it stays excluded while the indexed aggregate still runs once.
    sqlite
      .prepare('DELETE FROM workspace_artifact_orphans WHERE object_key NOT LIKE ?')
      .run('v1-idempotency/%');
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'valid.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
        .status
    ).toBe('ok');
    expect(
      statements.filter(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      )
    ).toHaveLength(1);
    expect(
      sqlite
        .prepare('SELECT object_key FROM workspace_artifact_orphans WHERE object_key LIKE ?')
        .all('v1-idempotency/%')
    ).toEqual([{ object_key: 'v1-idempotency/workspace/replay.json' }]);
    expect(
      [...kv.keys()].filter(key => key.startsWith('workspace_artifact_reservation:'))
    ).toHaveLength(1);
  });

  it('short-circuits committed quota rejections before listing KV or querying orphans', async () => {
    const { index, counters, statements, insertArtifact } = await sqliteFixture();
    for (let position = 0; position < 10; position += 1) {
      insertArtifact({
        path: `bulk/${position}.bin`,
        hash: `${position}`.padStart(64, '0'),
        size: WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
      });
    }
    counters.kvLists = 0;
    statements.length = 0;

    expect(
      index.reserve({ relativePath: 'overflow.bin', sizeBytes: WORKSPACE_ARTIFACT_MAX_FILE_BYTES })
    ).toEqual({ status: 'quota_exceeded' });
    expect(counters.kvLists).toBe(0);
    expect(
      statements.filter(
        statement =>
          /^\s*select\b/i.test(statement.sql) && /workspace_artifact_orphans/i.test(statement.sql)
      )
    ).toEqual([]);
  });

  it('expires replay orphans through a primary-key range search', async () => {
    const { index, sqlite, statements } = await sqliteFixture();
    sqlite
      .prepare(
        'INSERT INTO workspace_artifact_orphans (object_key, size_bytes, queued_at) VALUES (?, ?, ?)'
      )
      .run('v1-idempotency/workspace/replay.json', 0, 5_000);
    statements.length = 0;

    index.expireReplayArtifacts('v1-idempotency/workspace/');
    const plans = queryPlansFor(sqlite, statements, /^\s*update\b/i);
    expectIndexedSearch(plans, 'sqlite_autoindex_workspace_artifact_orphans_1');
    expect(plans.some(detail => detail.includes('object_key>? AND object_key<?'))).toBe(true);
    expect(
      sqlite
        .prepare('SELECT queued_at FROM workspace_artifact_orphans WHERE object_key = ?')
        .get('v1-idempotency/workspace/replay.json')
    ).toEqual({ queued_at: 1_000 });
  });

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
