import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { EgressAuditRequest } from '../shared/egress-audit.js';
import { EgressAuditStore } from './egress-audit.js';

const PREFIX = 'containers:egress-audit:chunk:';
const NOW = Date.parse('2026-10-19T12:00:00.000Z');

type SqlRow = Record<string, SQLInputValue>;
type RecordRow = { id: number; request_id: string; record_json: string; committed_at_ms: number };
type MetaRow = { key: string; value: string };

function chunkKey(number: number): string {
  return `${PREFIX}${String(number).padStart(16, '0')}`;
}

function storageFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[]; rowCount: number }[] = [];
  const execImpl = (query: string, ...params: SQLInputValue[]) => {
    const statement = sqlite.prepare(query);
    const columns = statement.columns();
    const rows = statement.all(...params) as SqlRow[];
    statements.push({ sql: query, params, rowCount: rows.length });
    return {
      toArray: () => rows,
      raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  };
  const exec = vi.fn(execImpl);
  const transactionSyncImpl = (action: () => unknown): unknown => {
    sqlite.exec('BEGIN');
    try {
      const result = action();
      sqlite.exec('COMMIT');
      return result;
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }
  };
  const transactionSync = vi.fn(transactionSyncImpl);
  const map = new Map<string, unknown>();
  const put = vi.fn(async (key: string, value: unknown) => {
    map.set(key, structuredClone(value));
  });
  const list = vi.fn(async (options: DurableObjectListOptions = {}) => {
    const rows = [...map.entries()]
      .filter(([key]) => key.startsWith(options.prefix ?? ''))
      .filter(([key]) => options.startAfter === undefined || key > options.startAfter)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, options.limit);
    return new Map(structuredClone(rows));
  });
  const kvDelete = vi.fn(async (keys: string | string[]) => {
    const list = Array.isArray(keys) ? keys : [keys];
    let deleted = 0;
    for (const key of list) {
      if (map.delete(key)) deleted += 1;
    }
    return Array.isArray(keys) ? deleted : deleted > 0;
  });
  const sql = { exec };
  const storage = {
    put,
    list,
    delete: kvDelete,
    sql,
    transactionSync,
  } as unknown as Pick<DurableObjectStorage, 'put' | 'list' | 'delete' | 'sql' | 'transactionSync'>;
  const records = () =>
    sqlite
      .prepare(
        'SELECT id, request_id, record_json, committed_at_ms FROM egress_audit_records ORDER BY id'
      )
      .all() as unknown as RecordRow[];
  const meta = () =>
    new Map(
      (
        sqlite.prepare('SELECT key, value FROM egress_audit_meta').all() as unknown as MetaRow[]
      ).map(row => [row.key, row.value] as const)
    );
  const insertStatements = () =>
    statements.filter(statement => statement.sql.startsWith('INSERT INTO egress_audit_records'));
  return {
    store: new EgressAuditStore(storage),
    storage,
    sqlite,
    map,
    put,
    list,
    kvDelete,
    sql,
    exec,
    transactionSync,
    statements,
    records,
    meta,
    insertStatements,
  };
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

function seedChunks(
  map: Map<string, unknown>,
  { count = 256, start = 0, lastSize = 64, committedAt = NOW - 60_000 } = {}
) {
  const chunks = Array.from({ length: count }, (_, index) => ({
    records: Array.from({ length: index === count - 1 ? lastSize : 64 }, (_, offset) => ({
      ...request(),
      id: (start + index) * 64 + offset + 1,
    })),
    lastCommittedAtMs: committedAt,
  }));
  for (const [index, chunk] of chunks.entries()) map.set(chunkKey(start + index), chunk);
  return chunks;
}

afterEach(() => vi.restoreAllMocks());

describe('durable egress audit storage', () => {
  it('stores and reloads multiple credential decisions as one request record', async () => {
    const { store, storage, put, map, records } = storageFixture();
    const input = request({
      credentialDecisions: [
        { credentialKey: 'FIRST', credentialDecision: 'substituted' },
        { credentialKey: 'SECOND', credentialDecision: 'substituted' },
      ],
    });
    await store.recordEgressRequest(input);
    const restored = new EgressAuditStore(storage);
    expect(await restored.getEgressAudit()).toEqual({
      records: [{ ...input, id: 1 }],
      nextCursor: null,
    });
    expect(await restored.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(put).not.toHaveBeenCalled();
    expect(map.size).toBe(0);
    expect(records()).toHaveLength(1);
  });

  it('persists sanitized records once with one row write per warm append and one bounded cold read', async () => {
    const { store, map, put, list, records, meta, insertStatements } = storageFixture();
    const input = request();
    const record = await store.recordEgressRequest({
      ...input,
      url: 'https://user:secret@example.com/private?token=secret',
      headers: { Authorization: 'Bearer secret' },
      body: 'secret',
      error: 'secret',
    });
    expect(record).toEqual({ ...input, id: 1 });
    expect(insertStatements()).toHaveLength(1);
    expect(JSON.stringify(records())).not.toContain('secret');
    expect(map.size).toBe(0);
    const next = await store.recordEgressRequest(request());
    expect(insertStatements()).toHaveLength(2);
    expect(put).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(meta().get('row_count')).toBe('2');
    expect(meta().get('last_id')).toBe('2');
    expect(await store.getEgressAudit()).toEqual({ records: [record, next], nextCursor: null });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent cold and warm appends and deduplicates without extra writes', async () => {
    const { store, put, list, map, insertStatements } = storageFixture();
    const input = request();
    const repeated = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.recordEgressRequest({
          ...input,
          requestId: index % 2 ? input.requestId.toUpperCase() : input.requestId,
        })
      )
    );
    expect(repeated).toEqual(Array.from({ length: 20 }, () => ({ ...input, id: 1 })));
    expect(insertStatements()).toHaveLength(1);
    const records = await Promise.all(
      Array.from({ length: 70 }, () => store.recordEgressRequest(request()))
    );
    expect(records.map(record => record.id)).toEqual(
      Array.from({ length: 70 }, (_, index) => index + 2)
    );
    expect(await store.recordEgressRequest({ ...input, hostname: 'changed.example.com' })).toEqual(
      repeated[0]
    );
    expect(insertStatements()).toHaveLength(71);
    expect(list).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
    expect(map.size).toBe(0);
  });

  it('does not acknowledge or expose a new record before its write resolves', async () => {
    const fixture = storageFixture();
    const { store, list, insertStatements } = fixture;
    let release = () => {};
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const originalList = list.getMockImplementation()!;
    list.mockImplementationOnce(async options => {
      await gate;
      return originalList(options);
    });
    const acknowledged = vi.fn();
    const input = request();
    const pending = store.recordEgressRequest(input).then(acknowledged);
    const duplicate = store.recordEgressRequest(input);
    const page = store.getEgressAudit();
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(acknowledged).not.toHaveBeenCalled();
    expect(insertStatements()).toHaveLength(0);
    release();
    await pending;
    expect(await duplicate).toEqual({ ...input, id: 1 });
    expect(await page).toEqual({ records: [{ ...input, id: 1 }], nextCursor: null });
    expect(insertStatements()).toHaveLength(1);
  });

  it('reloads after an ambiguous commit and deduplicates on the same instance and after reconstruction', async () => {
    const fixture = storageFixture();
    const { store, storage, exec, list, transactionSync, insertStatements } = fixture;
    await store.getEgressAudit();
    const originalTransaction = transactionSync.getMockImplementation()!;
    transactionSync.mockImplementationOnce(action => {
      originalTransaction(action);
      throw new Error('reply lost after commit');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('reply lost');
    expect(await store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(insertStatements()).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalled();
    const restored = new EgressAuditStore(storage);
    expect((await restored.recordEgressRequest(input)).id).toBe(1);
    expect((await restored.recordEgressRequest(request())).id).toBe(2);
  });

  it('reloads the committed high-water id when a write fails before committing', async () => {
    const { store, transactionSync, insertStatements } = storageFixture();
    expect((await store.recordEgressRequest(request())).id).toBe(1);
    transactionSync.mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('storage unavailable');
    expect((await store.recordEgressRequest(input)).id).toBe(2);
    expect(insertStatements()).toHaveLength(2);
  });

  it('retains records across allocations and paginates exclusive numeric ids', async () => {
    const { store, storage, records } = storageFixture();
    for (let index = 0; index < 125; index++) {
      await store.recordEgressRequest(request({ allocationRef: `allocation-${index % 2}` }));
    }
    expect(records()).toHaveLength(125);
    const first = await store.getEgressAudit({ limit: 10 });
    expect(first.records.map(record => record.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first.nextCursor).toBe(10);
    const restored = new EgressAuditStore(storage);
    const second = await restored.getEgressAudit({ cursor: 10, limit: 100 });
    expect(second.records).toHaveLength(100);
    expect(second.records[0]?.id).toBe(11);
    expect(second.nextCursor).toBe(110);
    const last = await restored.getEgressAudit({ cursor: second.nextCursor ?? 0, limit: 100 });
    expect(last.records.map(record => record.id)).toEqual(
      Array.from({ length: 15 }, (_, index) => index + 111)
    );
    expect(last.nextCursor).toBeNull();
    expect((await store.getEgressAudit()).records).toHaveLength(50);
    expect(await store.getEgressAudit({ cursor: 125 })).toEqual({ records: [], nextCursor: null });
  });

  it('migrates legacy chunks and evicts only the oldest row while preserving unrelated data and high-water ids', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const fixture = storageFixture();
    const { store, storage, map, put, kvDelete, records, meta, insertStatements } = fixture;
    const chunks = seedChunks(map);
    const oldest = chunks[0].records[0];
    const retained = chunks[1].records[0];
    map.set('containers:record:v1', { state: 'running' });
    map.set('containers:billing-schedules:v1', [{ callback: 'billing-generation' }]);
    expect(await store.recordEgressRequest(oldest)).toEqual(oldest);
    expect(put).not.toHaveBeenCalled();
    expect(kvDelete.mock.calls.map(call => (call[0] as string[]).length)).toEqual([128, 128]);
    expect(map.has(chunkKey(0))).toBe(false);
    expect(map.get('containers:record:v1')).toEqual({ state: 'running' });
    expect(map.get('containers:billing-schedules:v1')).toEqual([
      { callback: 'billing-generation' },
    ]);
    expect(records()).toHaveLength(16_384);
    expect(meta().get('legacy_migrated')).toBe('1');
    expect(insertStatements()).toHaveLength(16_384);
    const next = await store.recordEgressRequest(request());
    expect(next.id).toBe(16_385);
    expect(insertStatements()).toHaveLength(16_385);
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(2);
    expect(records().at(-1)).toMatchObject({ id: 16_385, committed_at_ms: NOW });
    expect(await store.getEgressAudit({ cursor: 1, limit: 2 })).toEqual({
      records: chunks[0].records.slice(1, 3),
      nextCursor: 3,
    });
    expect((await store.recordEgressRequest(oldest)).id).toBe(16_386);
    expect(records()[0]?.id).toBe(3);
    const restored = new EgressAuditStore(storage);
    expect(await restored.recordEgressRequest(retained)).toEqual(retained);
    expect((await restored.recordEgressRequest(oldest)).id).toBe(16_386);
    expect((await restored.recordEgressRequest(request())).id).toBe(16_387);
    expect(await restored.getEgressAudit({ cursor: 16_384 })).toMatchObject({
      records: [{ id: 16_385 }, { id: 16_386 }, { id: 16_387 }],
      nextCursor: null,
    });
    expect(records()).toHaveLength(16_384);
    expect(meta().get('row_count')).toBe('16384');
    expect(map.size).toBe(2);
  });

  it('protects recently committed rows regardless of request timestamp and recovers after 60 seconds', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 59_999);
    const { store, map, records, meta } = storageFixture();
    const chunks = seedChunks(map, { committedAt: NOW });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow(
      'capacity reached within retry retention'
    );
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(1);
    expect(await store.recordEgressRequest(chunks[0].records[63])).toEqual(chunks[0].records[63]);
    expect(records()).toHaveLength(16_384);
    clock.mockReturnValue(NOW + 60_000);
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(2);
    expect(meta().get('row_count')).toBe('16384');
  });

  it('reloads after an ambiguously acknowledged eviction without pruning twice or allocating another id', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const { store, map, transactionSync, list, records } = storageFixture();
    seedChunks(map);
    await store.getEgressAudit({ limit: 1 });
    const originalTransaction = transactionSync.getMockImplementation()!;
    transactionSync.mockImplementationOnce(action => {
      originalTransaction(action);
      throw new Error('transaction reply lost');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('transaction reply lost');
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(list).toHaveBeenCalledTimes(1);
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(2);
    expect((await store.getEgressAudit({ limit: 1 })).records[0]?.id).toBe(2);
    expect((await store.recordEgressRequest(request())).id).toBe(16_386);
    expect(records()).toHaveLength(16_384);
  });

  it('rolls back both eviction operations on deletion failure and reloads before retrying', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const { store, map, exec, records, list } = storageFixture();
    seedChunks(map);
    await store.getEgressAudit({ limit: 1 });
    const originalExec = exec.getMockImplementation()!;
    let failDelete = true;
    exec.mockImplementation((query, ...params) => {
      if (failDelete && query.startsWith('DELETE FROM egress_audit_records')) {
        failDelete = false;
        throw new Error('delete failed');
      }
      return originalExec(query, ...params);
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('delete failed');
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(1);
    expect(records().at(-1)?.id).toBe(16_384);
    expect((await store.getEgressAudit({ limit: 1 })).records[0]?.id).toBe(1);
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(records()).toHaveLength(16_384);
    expect(records()[0]?.id).toBe(2);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('keeps caller mutations out of persisted records and metadata', async () => {
    const { store, records } = storageFixture();
    const input = request();
    const record = await store.recordEgressRequest(input);
    record.id = 100;
    const page = await store.getEgressAudit();
    page.records[0].hostname = 'changed.example.com';
    expect(await store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(records()).toHaveLength(1);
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
    const { store, list, put, exec } = storageFixture();
    await expect(store.recordEgressRequest({ ...request(), ...invalid })).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([
    { cursor: -1 },
    { cursor: 0.5 },
    { cursor: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
    { limit: NaN },
  ])('rejects invalid page bounds without reading rows: %j', async input => {
    const { store, list, exec } = storageFixture();
    await expect(store.getEgressAudit(input)).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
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
  ])('rejects corrupt persisted history without writing: %s', async corruption => {
    const { store, map, put, records, meta } = storageFixture();
    const chunks = seedChunks(map, { count: 3 });
    switch (corruption) {
      case 'empty':
        chunks[0].records = [];
        break;
      case 'oversized':
        chunks[0].records.push({ ...request(), id: 65 });
        break;
      case 'bad timestamp':
        chunks[0].lastCommittedAtMs = NaN;
        break;
      case 'unsafe id':
        chunks[0].records[0].id = Number.MAX_SAFE_INTEGER + 1;
        break;
      case 'wrong key':
        map.set(chunkKey(3), chunks[0]);
        map.delete(chunkKey(0));
        break;
      case 'inner gap':
        chunks[0].records.splice(10, 1);
        break;
      case 'missing chunk':
        map.delete(chunkKey(1));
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
    await expect(store.recordEgressRequest(request())).rejects.toThrow();
    await expect(store.getEgressAudit({ cursor: 40, limit: 100 })).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(records()).toHaveLength(0);
    expect(meta().has('legacy_migrated')).toBe(false);
  });

  it('rejects overflow instead of silently truncating a full-history write', async () => {
    const { store, map, list, put, records, meta } = storageFixture();
    seedChunks(map, { count: 257 });
    await expect(store.recordEgressRequest(request())).rejects.toThrow('chunk limit exceeded');
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(put).not.toHaveBeenCalled();
    expect(records()).toHaveLength(0);
    expect(meta().has('legacy_migrated')).toBe(false);
  });

  it('bounds cold range reads and serves warm reads with indexed SQLite queries', async () => {
    const { store, map, list, statements } = storageFixture();
    const chunks = seedChunks(map);
    const large = await store.getEgressAudit({ cursor: 8_060, limit: 100 });
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(large.records.map(record => record.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => 8_061 + index)
    );
    expect(large.nextCursor).toBe(8_160);
    const secondCold = await store.getEgressAudit({ cursor: 16_000, limit: 20 });
    expect(secondCold.records.map(record => record.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => 16_001 + index)
    );
    expect(secondCold.nextCursor).toBe(16_020);
    const oldest = chunks[0].records[0];
    expect(await store.recordEgressRequest(oldest)).toEqual(oldest);
    const warm = await store.getEgressAudit({ cursor: 8_060, limit: 100 });
    expect(warm).toEqual(large);
    expect(await store.getEgressAudit({ cursor: Number.MAX_SAFE_INTEGER })).toEqual({
      records: [],
      nextCursor: null,
    });
    expect(list).toHaveBeenCalledTimes(1);
    const paginationQueries = statements.filter(statement =>
      statement.sql.includes('WHERE id > ?')
    );
    expect(paginationQueries).toHaveLength(4);
    expect(paginationQueries.every(statement => statement.rowCount <= 101)).toBe(true);
    expect(statements.some(statement => statement.sql.toUpperCase().includes('COUNT('))).toBe(
      false
    );
  });

  it('uses bounded indexed SQLite operations and skips repeated legacy scans on warm appends', async () => {
    const { store, sqlite, statements, list, put, exec, insertStatements } = storageFixture();
    await store.getEgressAudit();
    expect(list).toHaveBeenCalledTimes(1);
    const ddlStatements = () =>
      statements.filter(statement => /^(CREATE TABLE|CREATE UNIQUE INDEX)/.test(statement.sql))
        .length;
    const flagQueries = () =>
      statements.filter(statement => statement.sql.includes('legacy_migrated')).length;
    const dedupeQueries = () =>
      statements.filter(statement => statement.sql.includes('WHERE request_id = ?'));
    const ddlCount = ddlStatements();
    const flagCount = flagQueries();
    const input = request();
    const first = await store.recordEgressRequest(input);
    expect(first.id).toBe(1);
    expect(dedupeQueries()).toHaveLength(1);
    expect(dedupeQueries()[0]?.sql).toBe(
      'SELECT record_json FROM egress_audit_records WHERE request_id = ? LIMIT 1'
    );
    expect(dedupeQueries()[0]?.rowCount).toBe(0);
    expect(insertStatements()).toHaveLength(1);
    expect(await store.recordEgressRequest(input)).toEqual(first);
    expect(dedupeQueries().at(-1)?.rowCount).toBe(1);
    expect(insertStatements()).toHaveLength(1);
    expect((await store.recordEgressRequest(request())).id).toBe(2);
    expect(insertStatements()).toHaveLength(2);
    expect(ddlStatements()).toBe(ddlCount);
    expect(flagQueries()).toBe(flagCount);
    expect(list).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
    expect(statements.some(statement => statement.sql.toUpperCase().includes('COUNT('))).toBe(
      false
    );
    const plan = sqlite
      .prepare(
        'EXPLAIN QUERY PLAN SELECT record_json FROM egress_audit_records WHERE request_id = ? LIMIT 1'
      )
      .all(input.requestId) as { detail: string }[];
    expect(
      plan.some(row => /USING (COVERING )?INDEX egress_audit_records_request_id/.test(row.detail))
    ).toBe(true);
    expect(exec).toHaveBeenCalled();
  });

  it('preserves the safe-integer high-water id and rejects exhaustion without losing deduplication', async () => {
    const { store, map, put, records, insertStatements } = storageFixture();
    const [chunk] = seedChunks(map, {
      count: 1,
      start: Math.floor((Number.MAX_SAFE_INTEGER - 1) / 64),
      lastSize: 63,
    });
    const last = chunk.records[62];
    expect(last.id).toBe(Number.MAX_SAFE_INTEGER);
    expect(await store.recordEgressRequest(last)).toEqual(last);
    await expect(store.recordEgressRequest(request())).rejects.toThrow('id exhausted');
    expect(await store.getEgressAudit({ cursor: Number.MAX_SAFE_INTEGER - 1 })).toEqual({
      records: [last],
      nextCursor: null,
    });
    expect(await store.getEgressAudit({ cursor: Number.MAX_SAFE_INTEGER })).toEqual({
      records: [],
      nextCursor: null,
    });
    expect(put).not.toHaveBeenCalled();
    expect(records()).toHaveLength(63);
    expect(insertStatements()).toHaveLength(63);
  });
});
