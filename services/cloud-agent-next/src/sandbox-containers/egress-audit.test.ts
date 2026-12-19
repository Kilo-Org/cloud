import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { EgressAuditRecord, EgressAuditRequest } from '../shared/egress-audit.js';
import migrations from './drizzle/migrations.js';
import { EgressAuditStore } from './egress-audit.js';

const PREFIX = 'containers:egress-audit:chunk:';
const NOW = Date.parse('2026-10-19T12:00:00.000Z');
const MAX_RECORDS = 16_384;

function chunkKey(number: number): string {
  return `${PREFIX}${String(number).padStart(16, '0')}`;
}

function request(overrides: Partial<EgressAuditRequest> = {}): EgressAuditRequest {
  return {
    requestId: crypto.randomUUID(),
    allocationRef: 'allocation-1',
    timestamp: '2026-10-15T15:00:00.000Z',
    method: 'POST',
    hostname: 'example.com',
    protocol: 'https:',
    port: 443,
    decision: 'allowed',
    ...overrides,
  };
}

function deterministicRequest(id: number): EgressAuditRequest {
  return request({
    requestId: `00000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`,
  });
}

function deterministicRecord(id: number): EgressAuditRecord {
  return { ...deterministicRequest(id), id };
}

async function storageFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const kv = new Map<string, unknown>();
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  const exec = vi.fn((query: string, ...params: SQLInputValue[]) => {
    statements.push({ sql: query, params });
    const statement = sqlite.prepare(query);
    const columns = statement.columns();
    const rows = statement.all(...params);
    return {
      toArray: () => rows,
      raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  });
  const list = vi.fn(async (options: DurableObjectListOptions = {}) => {
    const rows = [...kv.entries()]
      .filter(([key]) => key.startsWith(options.prefix ?? ''))
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, options.limit ?? Number.MAX_SAFE_INTEGER);
    return new Map(structuredClone(rows));
  });
  const deleteKeys = vi.fn(async (keys: string | string[]) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) kv.delete(key);
    return true;
  });
  const put = vi.fn(async (key: string, value: unknown) => {
    kv.set(key, structuredClone(value));
  });
  const transactionSync = vi.fn((action: () => unknown) => {
    sqlite.exec('BEGIN');
    try {
      const result = action();
      sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  });
  const storage = {
    sql: { exec },
    transactionSync,
    list,
    delete: deleteKeys,
    put,
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  const resetCalls = () => {
    exec.mockClear();
    list.mockClear();
    deleteKeys.mockClear();
    put.mockClear();
    transactionSync.mockClear();
    statements.length = 0;
  };
  resetCalls();
  return {
    storage,
    sqlite,
    db,
    kv,
    statements,
    exec,
    list,
    deleteKeys,
    put,
    transactionSync,
    resetCalls,
    store: new EgressAuditStore(storage),
  };
}

function seedChunks(
  kv: Map<string, unknown>,
  { count = 256, start = 0, lastSize = 64, committedAt = NOW - 60_000 } = {}
) {
  const chunks = Array.from({ length: count }, (_, index) => ({
    records: Array.from({ length: index === count - 1 ? lastSize : 64 }, (_, offset) => {
      const id = (start + index) * 64 + offset + 1;
      return { ...deterministicRequest(id), id };
    }),
    lastCommittedAtMs: committedAt,
  }));
  for (const [index, chunk] of chunks.entries()) kv.set(chunkKey(start + index), chunk);
  return chunks;
}

const INSERT_AUDIT_ROW_SQL = `INSERT INTO egress_audit (
  id, request_id, allocation_ref, timestamp, scope, method, hostname, protocol, port,
  decision, credential_key, credential_decision, credential_decisions, committed_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function auditRowValues(record: EgressAuditRecord, committedAt: number): SQLInputValue[] {
  return [
    record.id,
    record.requestId,
    record.allocationRef,
    record.timestamp,
    record.scope ?? null,
    record.method,
    record.hostname,
    record.protocol,
    record.port,
    record.decision,
    record.credentialKey ?? null,
    record.credentialDecision ?? null,
    record.credentialDecisions === undefined ? null : JSON.stringify(record.credentialDecisions),
    committedAt,
  ];
}

function insertAuditRow(sqlite: DatabaseSync, record: EgressAuditRecord, committedAt: number) {
  sqlite.prepare(INSERT_AUDIT_ROW_SQL).run(...auditRowValues(record, committedAt));
}

function seedAuditRows(
  sqlite: DatabaseSync,
  { count, committedAt = NOW - 60_000 }: { count: number; committedAt?: number }
) {
  const insert = sqlite.prepare(INSERT_AUDIT_ROW_SQL);
  sqlite.exec('BEGIN');
  try {
    for (let id = 1; id <= count; id++) {
      insert.run(...auditRowValues(deterministicRecord(id), committedAt));
    }
    sqlite.exec('COMMIT');
  } catch (error) {
    sqlite.exec('ROLLBACK');
    throw error;
  }
}

function auditCount(sqlite: DatabaseSync): number {
  return (sqlite.prepare('SELECT COUNT(*) AS count FROM egress_audit').get() as { count: number })
    .count;
}

function idRange(sqlite: DatabaseSync): { min: number; max: number } {
  return sqlite.prepare('SELECT MIN(id) AS min, MAX(id) AS max FROM egress_audit').get() as {
    min: number;
    max: number;
  };
}

function insertStatements(statements: { sql: string }[]): { sql: string }[] {
  return statements.filter(({ sql }) => /^\s*insert\s+into\s+"?egress_audit"?\b/i.test(sql));
}

afterEach(() => vi.restoreAllMocks());

describe('durable egress audit storage', () => {
  it('stores and reloads multiple credential decisions as one request record', async () => {
    const fixture = await storageFixture();
    const input = request({
      credentialDecisions: [
        { credentialKey: 'FIRST', credentialDecision: 'substituted' },
        { credentialKey: 'SECOND', credentialDecision: 'substituted' },
      ],
    });
    expect(await fixture.store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    const restored = new EgressAuditStore(fixture.storage);
    expect(await restored.getEgressAudit()).toEqual({
      records: [{ ...input, id: 1 }],
      nextCursor: null,
    });
    expect(await restored.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    const [record] = (await restored.getEgressAudit()).records;
    expect(record).toBeDefined();
    expect(Object.hasOwn(record as object, 'scope')).toBe(false);
    expect(fixture.put).not.toHaveBeenCalled();
    expect(fixture.kv.size).toBe(0);
  });

  it('persists sanitized records once with one row insert per append and no full-history cold read', async () => {
    const fixture = await storageFixture();
    const input = request();
    const record = await fixture.store.recordEgressRequest({
      ...input,
      url: 'https://user:secret@example.com/private?token=secret',
      headers: { Authorization: 'Bearer secret' },
      body: 'secret',
      error: 'secret',
    });
    expect(record).toEqual({ ...input, id: 1 });
    expect(fixture.put).not.toHaveBeenCalled();
    expect(fixture.kv.size).toBe(0);
    expect(fixture.list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(insertStatements(fixture.statements)).toHaveLength(1);
    expect(
      JSON.stringify(fixture.sqlite.prepare('SELECT * FROM egress_audit').all())
    ).not.toContain('secret');
    const next = await fixture.store.recordEgressRequest(request());
    expect(insertStatements(fixture.statements)).toHaveLength(2);
    expect(fixture.list).toHaveBeenCalledTimes(1);
    expect(await fixture.store.getEgressAudit()).toEqual({
      records: [record, next],
      nextCursor: null,
    });
    expect(fixture.list).toHaveBeenCalledTimes(1);
  });

  it('uses bounded indexed queries for deduplication, high-water ids, retention and pagination', async () => {
    const fixture = await storageFixture();
    const plan = (query: string) =>
      (fixture.sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all() as { detail: string }[])
        .map(row => row.detail)
        .join(' | ');
    expect(plan('SELECT * FROM "egress_audit" WHERE "request_id" = ?')).toContain(
      'egress_audit_request_id_unique'
    );
    expect(plan('SELECT max("id") FROM "egress_audit"')).not.toMatch(/\bSCAN\b/);
    expect(
      plan('SELECT "id", "committed_at_ms" FROM "egress_audit" ORDER BY "id" ASC LIMIT 1')
    ).not.toMatch(/USE TEMP B-TREE/);
    expect(plan('SELECT * FROM "egress_audit" WHERE "id" > ? ORDER BY "id" ASC LIMIT ?')).toContain(
      'INTEGER PRIMARY KEY'
    );
  });

  it('serializes concurrent cold and warm appends and deduplicates without extra inserts', async () => {
    const fixture = await storageFixture();
    const input = request();
    const repeated = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        fixture.store.recordEgressRequest({
          ...input,
          requestId: index % 2 ? input.requestId.toUpperCase() : input.requestId,
        })
      )
    );
    expect(repeated).toEqual(Array.from({ length: 20 }, () => ({ ...input, id: 1 })));
    const records = await Promise.all(
      Array.from({ length: 70 }, () => fixture.store.recordEgressRequest(request()))
    );
    expect(records.map(record => record.id)).toEqual(
      Array.from({ length: 70 }, (_, index) => index + 2)
    );
    expect(
      await fixture.store.recordEgressRequest({ ...input, hostname: 'changed.example.com' })
    ).toEqual(repeated[0]);
    expect(insertStatements(fixture.statements)).toHaveLength(71);
    expect(fixture.list).toHaveBeenCalledTimes(1);
    expect(fixture.kv.size).toBe(0);
    expect(auditCount(fixture.sqlite)).toBe(71);
  });

  it('replays an ambiguously acknowledged write without overwriting or consuming an id', async () => {
    const fixture = await storageFixture();
    await fixture.store.getEgressAudit();
    fixture.resetCalls();
    const originalTransaction = fixture.transactionSync.getMockImplementation();
    fixture.transactionSync.mockImplementationOnce(action => {
      originalTransaction?.(action);
      throw new Error('transaction reply lost');
    });
    const input = request();
    await expect(fixture.store.recordEgressRequest(input)).rejects.toThrow(
      'transaction reply lost'
    );
    expect(auditCount(fixture.sqlite)).toBe(1);
    expect(await fixture.store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(insertStatements(fixture.statements)).toHaveLength(1);
    expect((await fixture.store.recordEgressRequest(request())).id).toBe(2);
  });

  it('retains records across allocations and paginates exclusive numeric ids', async () => {
    const fixture = await storageFixture();
    for (let index = 0; index < 125; index++) {
      await fixture.store.recordEgressRequest(
        request({ allocationRef: `allocation-${index % 2}` })
      );
    }
    expect(auditCount(fixture.sqlite)).toBe(125);
    const first = await fixture.store.getEgressAudit({ limit: 10 });
    expect(first.records.map(record => record.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first.nextCursor).toBe(10);
    const restored = new EgressAuditStore(fixture.storage);
    const second = await restored.getEgressAudit({ cursor: 10, limit: 100 });
    expect(second.records).toHaveLength(100);
    expect(second.records[0]?.id).toBe(11);
    expect(second.nextCursor).toBe(110);
    const last = await restored.getEgressAudit({ cursor: second.nextCursor ?? 0, limit: 100 });
    expect(last.records.map(record => record.id)).toEqual(
      Array.from({ length: 15 }, (_, index) => index + 111)
    );
    expect(last.nextCursor).toBeNull();
    expect((await fixture.store.getEgressAudit()).records).toHaveLength(50);
    expect(await fixture.store.getEgressAudit({ cursor: 125 })).toEqual({
      records: [],
      nextCursor: null,
    });
  });

  it('atomically prunes only the oldest row at capacity and preserves cursors, retries, and high-water ids', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const fixture = await storageFixture();
    seedAuditRows(fixture.sqlite, { count: MAX_RECORDS, committedAt: NOW - 60_000 });
    const pruned = deterministicRecord(1);
    const retained = deterministicRecord(65);
    fixture.kv.set('containers:record:v1', { state: 'running' });
    fixture.kv.set('containers:billing-schedules:v1', [{ callback: 'billing-generation' }]);
    await fixture.store.getEgressAudit({ limit: 1 });
    fixture.resetCalls();
    expect(await fixture.store.recordEgressRequest(pruned)).toEqual(pruned);
    expect(insertStatements(fixture.statements)).toHaveLength(0);
    const next = await fixture.store.recordEgressRequest(request());
    expect(next.id).toBe(16_385);
    expect(fixture.transactionSync).toHaveBeenCalledTimes(1);
    expect(auditCount(fixture.sqlite)).toBe(MAX_RECORDS);
    expect(idRange(fixture.sqlite)).toEqual({ min: 2, max: 16_385 });
    expect(fixture.kv.get('containers:record:v1')).toEqual({ state: 'running' });
    expect(fixture.kv.get('containers:billing-schedules:v1')).toEqual([
      { callback: 'billing-generation' },
    ]);
    expect(await fixture.store.getEgressAudit({ cursor: 1, limit: 2 })).toEqual({
      records: [deterministicRecord(2), deterministicRecord(3)],
      nextCursor: 3,
    });
    expect((await fixture.store.recordEgressRequest(pruned)).id).toBe(16_386);
    const restored = new EgressAuditStore(fixture.storage);
    expect(await restored.recordEgressRequest(retained)).toEqual(retained);
    expect((await restored.recordEgressRequest(pruned)).id).toBe(16_386);
    expect((await restored.recordEgressRequest(request())).id).toBe(16_387);
    expect(await restored.getEgressAudit({ cursor: 16_383 })).toMatchObject({
      records: [{ id: 16_384 }, { id: 16_385 }, { id: 16_386 }, { id: 16_387 }],
      nextCursor: null,
    });
    expect(auditCount(fixture.sqlite)).toBe(MAX_RECORDS);
  });

  it('protects the oldest retained row within the 60-second window and recovers after', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 59_999);
    const fixture = await storageFixture();
    seedAuditRows(fixture.sqlite, { count: MAX_RECORDS, committedAt: NOW });
    await fixture.store.getEgressAudit({ limit: 1 });
    fixture.resetCalls();
    const input = request();
    await expect(fixture.store.recordEgressRequest(input)).rejects.toThrow(
      'capacity reached within retry retention'
    );
    expect(auditCount(fixture.sqlite)).toBe(MAX_RECORDS);
    expect(idRange(fixture.sqlite)).toEqual({ min: 1, max: MAX_RECORDS });
    expect(await fixture.store.recordEgressRequest(deterministicRecord(1))).toEqual(
      deterministicRecord(1)
    );
    expect(insertStatements(fixture.statements)).toHaveLength(0);
    clock.mockReturnValue(NOW + 60_000);
    expect((await fixture.store.recordEgressRequest(input)).id).toBe(16_385);
    expect(auditCount(fixture.sqlite)).toBe(MAX_RECORDS);
    expect(idRange(fixture.sqlite)).toEqual({ min: 2, max: 16_385 });
  });

  it('migrates legacy KV chunks once into SQLite and deletes them in batches', async () => {
    const fixture = await storageFixture();
    const chunks = seedChunks(fixture.kv, { count: 130 });
    const records = chunks.flatMap(chunk => chunk.records);
    const page = await fixture.store.getEgressAudit({ limit: 100 });
    expect(page.records).toHaveLength(100);
    expect(page.records[0]).toEqual(records[0]);
    expect(page.nextCursor).toBe(100);
    expect(auditCount(fixture.sqlite)).toBe(8_320);
    expect(fixture.kv.size).toBe(0);
    expect(fixture.deleteKeys).toHaveBeenCalledTimes(2);
    expect(fixture.deleteKeys.mock.calls[0]?.[0]).toHaveLength(128);
    expect(fixture.deleteKeys.mock.calls[1]?.[0]).toHaveLength(2);
    expect(fixture.put).not.toHaveBeenCalled();
    expect(
      fixture.sqlite
        .prepare('SELECT value FROM egress_audit_meta WHERE key = ?')
        .get('legacy_kv_migrated')
    ).toEqual({ value: '1' });
    expect(
      fixture.sqlite
        .prepare('SELECT committed_at_ms AS committedAtMs FROM egress_audit WHERE id = 1')
        .get()
    ).toEqual({ committedAtMs: NOW - 60_000 });
    const listCalls = fixture.list.mock.calls.length;
    const restored = new EgressAuditStore(fixture.storage);
    expect(await restored.getEgressAudit({ cursor: 8_318, limit: 10 })).toEqual({
      records: records.slice(-2),
      nextCursor: null,
    });
    expect(fixture.list).toHaveBeenCalledTimes(listCalls);
  });

  it('records the migration marker and skips legacy KV scans for fresh and later accesses', async () => {
    const fixture = await storageFixture();
    expect(await fixture.store.getEgressAudit()).toEqual({ records: [], nextCursor: null });
    expect(fixture.list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(fixture.deleteKeys).not.toHaveBeenCalled();
    await fixture.store.getEgressAudit();
    const restored = new EgressAuditStore(fixture.storage);
    await restored.getEgressAudit();
    expect(fixture.list).toHaveBeenCalledTimes(1);
  });

  it('keeps caller mutations out of reloaded records', async () => {
    const fixture = await storageFixture();
    const input = request();
    const record = await fixture.store.recordEgressRequest(input);
    record.id = 100;
    record.hostname = 'changed.example.com';
    const page = await fixture.store.getEgressAudit();
    page.records[0].hostname = 'changed.example.com';
    expect(await fixture.store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
  });

  it.each([
    { requestId: 'not-a-uuid' },
    { allocationRef: 'x'.repeat(513) },
    { hostname: 'user:secret@example.com/path?token=secret' },
    { hostname: 'x'.repeat(254) },
    { method: 'GET\nAuthorization: secret' },
    { protocol: 'ftp:' },
    { port: 0 },
    { port: 65536 },
    { decision: 'unknown' },
    { timestamp: 'yesterday' },
  ])('rejects invalid external metadata before accessing storage: %j', async invalid => {
    const fixture = await storageFixture();
    await expect(fixture.store.recordEgressRequest({ ...request(), ...invalid })).rejects.toThrow();
    expect(fixture.exec).not.toHaveBeenCalled();
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it.each([
    { cursor: -1 },
    { cursor: 0.5 },
    { cursor: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
    { limit: NaN },
  ])('rejects invalid page bounds without reading rows: %j', async input => {
    const fixture = await storageFixture();
    await expect(fixture.store.getEgressAudit(input)).rejects.toThrow();
    expect(fixture.exec).not.toHaveBeenCalled();
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it.each([
    'empty',
    'oversized',
    'bad timestamp',
    'unsafe id',
    'wrong key',
    'inner gap',
    'missing chunk',
    'partial interior chunk',
    'duplicate request',
    'unsanitized record',
  ])('rejects corrupt legacy persisted history without writing: %s', async corruption => {
    const fixture = await storageFixture();
    const chunks = seedChunks(fixture.kv, { count: 3 });
    switch (corruption) {
      case 'empty':
        chunks[0].records = [];
        break;
      case 'oversized':
        chunks[0].records.push({ ...request(), id: 65 });
        break;
      case 'bad timestamp':
        chunks[0].lastCommittedAtMs = Number.NaN;
        break;
      case 'unsafe id':
        chunks[0].records[0].id = Number.MAX_SAFE_INTEGER + 1;
        break;
      case 'wrong key':
        fixture.kv.set(chunkKey(3), chunks[0]);
        fixture.kv.delete(chunkKey(0));
        break;
      case 'inner gap':
        chunks[0].records.splice(10, 1);
        break;
      case 'missing chunk':
        fixture.kv.delete(chunkKey(1));
        break;
      case 'partial interior chunk':
        chunks[0].records.pop();
        break;
      case 'duplicate request':
        chunks[1].records[0].requestId = chunks[0].records[0].requestId;
        break;
      case 'unsanitized record':
        Object.assign(chunks[0].records[0], { url: 'https://secret' });
        break;
    }
    await expect(fixture.store.recordEgressRequest(request())).rejects.toThrow();
    await expect(fixture.store.getEgressAudit()).rejects.toThrow();
    expect(auditCount(fixture.sqlite)).toBe(0);
    expect(fixture.put).not.toHaveBeenCalled();
    expect(fixture.deleteKeys).not.toHaveBeenCalled();
  });

  it('rejects overflow instead of silently truncating a cold read', async () => {
    const fixture = await storageFixture();
    for (let index = 0; index < 257; index++) {
      fixture.kv.set(chunkKey(index), { records: [], lastCommittedAtMs: NOW });
    }
    await expect(fixture.store.getEgressAudit()).rejects.toThrow('chunk limit exceeded');
    expect(fixture.list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(fixture.put).not.toHaveBeenCalled();
  });

  it('preserves the safe-integer high-water id and rejects exhaustion without losing deduplication', async () => {
    const fixture = await storageFixture();
    const input: EgressAuditRecord = { ...request(), id: Number.MAX_SAFE_INTEGER };
    insertAuditRow(fixture.sqlite, input, NOW - 60_000);
    expect(await fixture.store.recordEgressRequest(input)).toEqual(input);
    await expect(fixture.store.recordEgressRequest(request())).rejects.toThrow('id exhausted');
    expect(await fixture.store.getEgressAudit({ cursor: Number.MAX_SAFE_INTEGER - 1 })).toEqual({
      records: [input],
      nextCursor: null,
    });
    expect(auditCount(fixture.sqlite)).toBe(1);
    expect(insertStatements(fixture.statements)).toHaveLength(0);
  });
});
