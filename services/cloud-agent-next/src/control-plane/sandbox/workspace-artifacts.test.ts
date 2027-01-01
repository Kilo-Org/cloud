import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
} from '../../shared/workspace-artifacts.js';
import migrations from './drizzle/migrations.js';
import {
  createWorkspaceArtifactIndex,
  sweepWorkspaceArtifactOrphans,
} from './workspace-artifacts.js';

const SANDBOX_ID = 'sandbox-1';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

async function sqliteFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const counters = {
    transactions: 0,
    kvReads: 0,
    kvLists: 0,
    kvDeletes: 0,
    kvDeleteKeys: [] as string[],
  };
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
      delete: (key: string) => {
        counters.kvDeletes += 1;
        counters.kvDeleteKeys.push(key);
        kv.delete(key);
      },
      list: ({ prefix }: { prefix?: string } = {}) => {
        counters.kvLists += 1;
        return [...kv.entries()].filter(([key]) => prefix === undefined || key.startsWith(prefix));
      },
    },
    getAlarm: async () => null,
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  counters.transactions = 0;
  counters.kvReads = 0;
  counters.kvLists = 0;
  counters.kvDeletes = 0;
  counters.kvDeleteKeys.length = 0;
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
  return { index, kv, counters, sqlite, statements, insertArtifact, storage };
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

    expect(index.claimOrphans(100, at)).toEqual({
      objectKeys: [],
      cleanupReservationKeys: [],
    });
    expect(counters.kvReads).toBe(0);
    expect(counters.kvLists).toBe(0);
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
      expect(index.claimOrphans(100, 60 * 60 * 1_000)).toEqual({
        objectKeys: [`${SANDBOX_ID}/orphan`],
        cleanupReservationKeys: [],
      })
    );

    expect(
      plans.every(detail => detail.includes('workspace_artifact_orphans_queued_at_object_key_idx'))
    ).toBe(true);
    expect(plans.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
    expect(
      plans.some(detail => /^SCAN workspace_artifact_orphans(?! USING COVERING)/i.test(detail))
    ).toBe(false);
  });

  it('scans reservations once per claim and only deletes entries that need cleanup', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const at = 60 * 60 * 1_000;
    const due = at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const insertOrphan = sqlite.prepare(
      'INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)'
    );
    const objectKey = (suffix: string) => `${SANDBOX_ID}/${suffix}`;
    const reservationKey = (suffix: string) =>
      `workspace_artifact_reservation:${objectKey(suffix)}`;
    insertOrphan.run(objectKey('missing'), due - 3);
    insertOrphan.run(objectKey('unexpired'), due - 2);
    insertOrphan.run(objectKey('expired'), due - 1);
    insertOrphan.run(objectKey('malformed'), due);
    insertOrphan.run(objectKey('future'), at);

    kv.set(reservationKey('unexpired'), {
      sandboxId: SANDBOX_ID,
      expiresAt: at + 1,
      sizeBytes: 4,
    });
    kv.set(reservationKey('expired'), {
      sandboxId: SANDBOX_ID,
      expiresAt: at,
      sizeBytes: 4,
    });
    kv.set(reservationKey('malformed'), {
      sandboxId: SANDBOX_ID,
      expiresAt: at - 1,
      unexpected: true,
    });
    kv.set(reservationKey('unrelated'), {
      sandboxId: SANDBOX_ID,
      expiresAt: at - 1,
      sizeBytes: 4,
    });
    kv.set(reservationKey('future'), {
      sandboxId: SANDBOX_ID,
      expiresAt: at + 1,
      sizeBytes: 4,
    });
    counters.kvReads = 0;
    counters.kvLists = 0;
    counters.kvDeletes = 0;
    counters.kvDeleteKeys.length = 0;

    const claim = index.claimOrphans(100, at);
    expect(claim).toEqual({
      objectKeys: [objectKey('missing'), objectKey('expired'), objectKey('malformed')],
      cleanupReservationKeys: [reservationKey('malformed')],
    });
    expect(counters.kvReads).toBe(0);
    expect(counters.kvLists).toBe(1);
    expect(counters.kvDeletes).toBe(1);
    expect(counters.kvDeleteKeys).toEqual([reservationKey('expired')]);
    expect(kv.has(reservationKey('expired'))).toBe(false);
    expect(kv.has(reservationKey('malformed'))).toBe(true);
    expect(kv.has(reservationKey('unrelated'))).toBe(true);
    expect(kv.has(reservationKey('unexpired'))).toBe(true);
    expect(kv.has(reservationKey('future'))).toBe(true);

    counters.kvDeletes = 0;
    counters.kvDeleteKeys.length = 0;
    index.removeOrphans(claim);
    expect(counters.kvDeletes).toBe(1);
    expect(counters.kvDeleteKeys).toEqual([reservationKey('malformed')]);
    expect(
      sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans ORDER BY queued_at').all()
    ).toEqual([{ object_key: objectKey('unexpired') }, { object_key: objectKey('future') }]);
    expect(kv.has(reservationKey('malformed'))).toBe(false);
    expect(kv.has(reservationKey('unrelated'))).toBe(true);
    expect(kv.has(reservationKey('unexpired'))).toBe(true);
    expect(kv.has(reservationKey('future'))).toBe(true);
  });

  it('caps the selected due rows before filtering out unexpired reservations', async () => {
    const { index, kv, counters, sqlite } = await sqliteFixture();
    const at = 60 * 60 * 1_000;
    const due = at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS;
    const insertOrphan = sqlite.prepare(
      'INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)'
    );
    insertOrphan.run(`${SANDBOX_ID}/first`, due - 2);
    insertOrphan.run(`${SANDBOX_ID}/second`, due - 1);
    insertOrphan.run(`${SANDBOX_ID}/third`, due);
    kv.set(`workspace_artifact_reservation:${SANDBOX_ID}/first`, {
      sandboxId: SANDBOX_ID,
      expiresAt: at + 1,
    });
    counters.kvReads = 0;
    counters.kvLists = 0;

    expect(index.claimOrphans(2, at)).toEqual({
      objectKeys: [`${SANDBOX_ID}/second`],
      cleanupReservationKeys: [],
    });
    expect(counters.kvReads).toBe(0);
    expect(counters.kvLists).toBe(1);
  });

  it('defers malformed reservation cleanup until bucket deletion succeeds', async () => {
    const { index, kv, counters, sqlite, storage } = await sqliteFixture();
    const objectKey = `${SANDBOX_ID}/malformed`;
    const reservationKey = `workspace_artifact_reservation:${objectKey}`;
    sqlite
      .prepare('INSERT INTO workspace_artifact_orphans (object_key, queued_at) VALUES (?, ?)')
      .run(objectKey, Date.now() - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS - 1);
    kv.set(reservationKey, { sandboxId: SANDBOX_ID, expiresAt: 1, unexpected: true });
    let failDelete = true;
    const deletedBatches: string[][] = [];
    const reschedules: number[] = [];
    const platform = {
      sandboxId: SANDBOX_ID,
      env: () => ({
        WORKSPACE_ARTIFACTS_BUCKET: {
          delete: async (keys: string[]) => {
            deletedBatches.push([...keys]);
            if (failDelete) throw new Error('bucket unavailable');
          },
        },
      }),
      enqueue: async <T>(task: () => Promise<T>) => task(),
      reschedule: async () => {
        reschedules.push(1);
      },
    } as unknown as Parameters<typeof sweepWorkspaceArtifactOrphans>[0];
    counters.kvDeletes = 0;
    counters.kvDeleteKeys.length = 0;

    await sweepWorkspaceArtifactOrphans(platform, storage, { artifacts: index });
    expect(deletedBatches).toEqual([[objectKey]]);
    expect(reschedules).toHaveLength(1);
    expect(counters.kvDeletes).toBe(0);
    expect(kv.has(reservationKey)).toBe(true);
    expect(sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans').all()).toEqual([
      { object_key: objectKey },
    ]);

    failDelete = false;
    await sweepWorkspaceArtifactOrphans(platform, storage, { artifacts: index });
    expect(deletedBatches).toEqual([[objectKey], [objectKey]]);
    expect(counters.kvDeletes).toBe(1);
    expect(counters.kvDeleteKeys).toEqual([reservationKey]);
    expect(kv.has(reservationKey)).toBe(false);
    expect(sqlite.prepare('SELECT object_key FROM workspace_artifact_orphans').all()).toEqual([]);
  });
});
