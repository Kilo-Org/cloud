import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WORKSPACE_ARTIFACT_MAX_FILE_BYTES } from '../../shared/workspace-artifacts.js';
import migrations from './drizzle/migrations.js';
import { createWorkspaceArtifactIndex } from './workspace-artifacts.js';

const SANDBOX_ID = 'sandbox-1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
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
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  counters.transactions = 0;
  statements.length = 0;
  const index = createWorkspaceArtifactIndex({
    db,
    storage,
    sandboxId: SANDBOX_ID,
    now: () => 1_000,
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
  return { index, kv, counters, sqlite, statements, insertArtifact };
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

describe('workspace artifact orphan queries', () => {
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
