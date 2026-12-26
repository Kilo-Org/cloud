import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { EgressAuditRequest } from '../shared/egress-audit.js';
import { EgressAuditStore } from './egress-audit.js';

const PREFIX = 'containers:egress-audit:chunk:';
const NOW = Date.parse('2026-10-19T12:00:00.000Z');
const MAX_RECORDS = 64 * 256;

type AuditRow = {
  id: number;
  request_id: string;
  record_json: string;
  committed_at_ms: number;
};

function chunkKey(number: number): string {
  return `${PREFIX}${String(number).padStart(16, '0')}`;
}

function storageFixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const legacy = new Map<string, unknown>();
  const sqliteExec = vi.fn((query: string, ...params: SQLInputValue[]) => {
    const statement = sqlite.prepare(query);
    const columns = statement.columns();
    const rows = statement.all(...params);
    return {
      toArray: () => rows,
      raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
      [Symbol.iterator]: () => rows[Symbol.iterator](),
    };
  });
  const transactionSync = vi.fn(<T>(action: () => T): T => {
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
  const put = vi.fn(async (key: string, value: unknown) => {
    legacy.set(key, structuredClone(value));
  });
  const list = vi.fn(async (options: DurableObjectListOptions) => {
    const rows = [...legacy.entries()]
      .filter(([key]) => key.startsWith(options.prefix ?? ''))
      .filter(([key]) => options.startAfter === undefined || key > options.startAfter)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, options.limit);
    return new Map(structuredClone(rows));
  });
  const deleteKeys = vi.fn(async (key: string | string[]) => {
    if (Array.isArray(key)) {
      if (key.length > 128) throw new Error('Durable Object delete accepts at most 128 keys');
      return key.filter(item => legacy.delete(item)).length;
    }
    return legacy.delete(key);
  });
  const storage = {
    sql: { exec: sqliteExec },
    transactionSync,
    put,
    list,
    delete: deleteKeys,
  } as unknown as Pick<DurableObjectStorage, 'sql' | 'transactionSync' | 'put' | 'list' | 'delete'>;
  return {
    store: new EgressAuditStore(storage),
    storage,
    sqlite,
    legacy,
    sqliteExec,
    transactionSync,
    put,
    list,
    deleteKeys,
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

function storedRows(sqlite: DatabaseSync): AuditRow[] {
  return sqlite
    .prepare(
      'SELECT id, request_id, record_json, committed_at_ms FROM egress_audit_records ORDER BY id ASC'
    )
    .all() as unknown as AuditRow[];
}

function storedRecords(sqlite: DatabaseSync) {
  return storedRows(sqlite).map(row => JSON.parse(row.record_json));
}

function storedRecordAt(sqlite: DatabaseSync, id: number) {
  const row = sqlite
    .prepare('SELECT record_json FROM egress_audit_records WHERE id = ?')
    .get(id) as unknown as { record_json: string } | undefined;
  if (!row) throw new Error(`missing record ${id}`);
  return JSON.parse(row.record_json);
}

function metaRow(sqlite: DatabaseSync) {
  return sqlite
    .prepare('SELECT last_id, record_count, legacy_checked FROM egress_audit_meta WHERE id = 1')
    .get() as unknown as { last_id: number; record_count: number; legacy_checked: number };
}

async function seedSqlite(
  fixture: ReturnType<typeof storageFixture>,
  { count = MAX_RECORDS, start = 0, committedAt = NOW - 60_000 } = {}
) {
  await new EgressAuditStore(fixture.storage).getEgressAudit();
  const insert = fixture.sqlite.prepare(
    'INSERT INTO egress_audit_records (id, request_id, record_json, committed_at_ms) VALUES (?, ?, ?, ?)'
  );
  fixture.sqlite.exec('BEGIN');
  try {
    for (let index = 0; index < count; index++) {
      const record = { ...request(), id: start + index + 1 };
      insert.run(record.id, record.requestId, JSON.stringify(record), committedAt);
    }
    fixture.sqlite.exec('COMMIT');
  } catch (error) {
    fixture.sqlite.exec('ROLLBACK');
    throw error;
  }
  fixture.sqlite
    .prepare('UPDATE egress_audit_meta SET last_id = ?, record_count = ?, legacy_checked = 1')
    .run(start + count, count);
  fixture.sqliteExec.mockClear();
  fixture.transactionSync.mockClear();
  fixture.put.mockClear();
  fixture.list.mockClear();
  fixture.deleteKeys.mockClear();
}

afterEach(() => vi.restoreAllMocks());

describe('durable egress audit storage', () => {
  it('stores and reloads multiple credential decisions as one request record', async () => {
    const { store, storage, sqlite, sqliteExec } = storageFixture();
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
    expect(storedRows(sqlite)).toHaveLength(1);
    expect(
      sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith('INSERT INTO egress_audit_records')
      )
    ).toHaveLength(1);
  });

  it('persists sanitized records once with one row write per warm append and one bounded cold read', async () => {
    const { store, storage, sqlite, sqliteExec, list, legacy } = storageFixture();
    const input = request();
    const record = await store.recordEgressRequest({
      ...input,
      url: 'https://user:secret@example.com/private?token=secret',
      headers: { Authorization: 'Bearer secret' },
      body: 'secret',
      error: 'secret',
    });
    expect(record).toEqual({ ...input, id: 1 });
    expect(legacy.size).toBe(0);
    expect(storedRecords(sqlite)).toEqual([record]);
    expect(JSON.stringify(storedRows(sqlite))).not.toContain('secret');
    const next = await store.recordEgressRequest(request());
    expect(storedRecords(sqlite)).toEqual([record, next]);
    expect(
      sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith('INSERT INTO egress_audit_records')
      )
    ).toHaveLength(2);
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(await store.getEgressAudit()).toEqual({ records: [record, next], nextCursor: null });
    expect(list).toHaveBeenCalledTimes(1);
    const restored = new EgressAuditStore(storage);
    expect(await restored.getEgressAudit()).toEqual({
      records: [record, next],
      nextCursor: null,
    });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('serializes concurrent cold and warm appends and deduplicates without reads or writes', async () => {
    const { store, sqlite, sqliteExec, list, transactionSync } = storageFixture();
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
    expect(storedRows(sqlite)).toHaveLength(1);
    const records = await Promise.all(
      Array.from({ length: 70 }, () => store.recordEgressRequest(request()))
    );
    expect(records.map(record => record.id)).toEqual(
      Array.from({ length: 70 }, (_, index) => index + 2)
    );
    expect(await store.recordEgressRequest({ ...input, hostname: 'changed.example.com' })).toEqual(
      repeated[0]
    );
    expect(storedRows(sqlite)).toHaveLength(71);
    expect(
      sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith('INSERT INTO egress_audit_records')
      )
    ).toHaveLength(71);
    expect(transactionSync).toHaveBeenCalledTimes(72);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge or expose a new record before its write resolves', async () => {
    const { store, sqliteExec } = storageFixture();
    const acknowledged = vi.fn();
    const input = request();
    const pending = store.recordEgressRequest(input).then(acknowledged);
    const duplicate = store.recordEgressRequest(input);
    const page = store.getEgressAudit();
    expect(sqliteExec).not.toHaveBeenCalled();
    expect(acknowledged).not.toHaveBeenCalled();
    await pending;
    expect(acknowledged).toHaveBeenCalledOnce();
    expect(await duplicate).toEqual({ ...input, id: 1 });
    expect(await page).toEqual({ records: [{ ...input, id: 1 }], nextCursor: null });
    expect(
      sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith('INSERT INTO egress_audit_records')
      )
    ).toHaveLength(1);
  });

  it('reloads after an ambiguous committed write and deduplicates on the same instance and after reconstruction', async () => {
    const { store, storage, sqlite, transactionSync, list } = storageFixture();
    await store.getEgressAudit();
    const original = transactionSync.getMockImplementation();
    transactionSync.mockImplementationOnce(action => {
      original?.(action);
      throw new Error('reply lost after commit');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('reply lost after commit');
    expect(storedRecords(sqlite)).toEqual([{ ...input, id: 1 }]);
    expect(await store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(storedRows(sqlite)).toHaveLength(1);
    expect(list).toHaveBeenCalledTimes(1);
    const restored = new EgressAuditStore(storage);
    expect((await restored.recordEgressRequest(input)).id).toBe(1);
    expect((await restored.recordEgressRequest(request())).id).toBe(2);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('reloads the committed high-water id when a write fails before committing', async () => {
    const { store, sqlite, transactionSync, list } = storageFixture();
    await store.getEgressAudit();
    await store.recordEgressRequest(request());
    transactionSync.mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('storage unavailable');
    expect((await store.recordEgressRequest(input)).id).toBe(2);
    expect(storedRecords(sqlite).map((record: { id: number }) => record.id)).toEqual([1, 2]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('retains records and paginates exclusive numeric ids', async () => {
    const { store, storage, sqlite } = storageFixture();
    for (let index = 0; index < 125; index++) {
      await store.recordEgressRequest(request({ allocationRef: `allocation-${index % 2}` }));
    }
    expect(storedRows(sqlite)).toHaveLength(125);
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

  it('migrates legacy chunks once and cold starts skip the legacy list', async () => {
    const { store, storage, sqlite, legacy, list, deleteKeys } = storageFixture();
    const chunks = seedChunks(legacy, { count: 2, lastSize: 2 });
    chunks[1].lastCommittedAtMs = NOW - 5_000;
    legacy.set('containers:record:v1', { state: 'running' });
    legacy.set('containers:billing-schedules:v1', [{ callback: 'billing-generation' }]);
    const migrated = await store.recordEgressRequest(request());
    expect(migrated.id).toBe(67);
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(deleteKeys).toHaveBeenCalledOnce();
    expect(legacy.has(chunkKey(0))).toBe(false);
    expect(legacy.has(chunkKey(1))).toBe(false);
    expect(legacy.get('containers:record:v1')).toEqual({ state: 'running' });
    expect(legacy.get('containers:billing-schedules:v1')).toEqual([
      { callback: 'billing-generation' },
    ]);
    expect(storedRows(sqlite)).toHaveLength(67);
    expect(storedRecordAt(sqlite, 1)).toEqual(chunks[0].records[0]);
    expect(storedRows(sqlite)[0]?.committed_at_ms).toBe(chunks[0].lastCommittedAtMs);
    expect(storedRecordAt(sqlite, 65)).toEqual(chunks[1].records[0]);
    expect(storedRows(sqlite)[64]?.committed_at_ms).toBe(chunks[1].lastCommittedAtMs);
    expect(metaRow(sqlite)).toEqual({ last_id: 67, record_count: 67, legacy_checked: 1 });
    const cold = new EgressAuditStore(storage);
    expect(await cold.getEgressAudit({ cursor: 64, limit: 10 })).toEqual({
      records: [...chunks[1].records, migrated],
      nextCursor: null,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(deleteKeys).toHaveBeenCalledTimes(1);
  });

  it('migrates more than 128 legacy chunks using bounded storage.delete batches', async () => {
    const { store, sqlite, legacy, deleteKeys } = storageFixture();
    seedChunks(legacy, { count: 200, lastSize: 1 });
    legacy.set('containers:record:v1', { state: 'running' });
    const page = await store.getEgressAudit({ limit: 100 });
    expect(page.records.map(record => record.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => index + 1)
    );
    expect(page.nextCursor).toBe(100);
    expect(deleteKeys.mock.calls.map(([keys]) => (keys as string[]).length)).toEqual([128, 72]);
    for (const call of deleteKeys.mock.calls) {
      expect((call[0] as string[]).length).toBeLessThanOrEqual(128);
    }
    expect(legacy.size).toBe(1);
    expect(legacy.get('containers:record:v1')).toEqual({ state: 'running' });
    expect(storedRows(sqlite)).toHaveLength(199 * 64 + 1);
    expect(metaRow(sqlite)).toEqual({
      last_id: 199 * 64 + 1,
      record_count: 199 * 64 + 1,
      legacy_checked: 1,
    });
    expect(storedRecordAt(sqlite, 199 * 64 + 1)).toMatchObject({ id: 199 * 64 + 1 });
  });

  it('keeps the cleanup marker pending and resumes idempotently after a legacy delete failure', async () => {
    const { storage, sqlite, legacy, deleteKeys } = storageFixture();
    seedChunks(legacy, { count: 200, lastSize: 1 });
    const deleteImplementation = deleteKeys.getMockImplementation();
    if (!deleteImplementation) throw new Error('delete mock missing');
    deleteKeys.mockImplementationOnce(async key => {
      await deleteImplementation(key);
      throw new Error('delete reply lost');
    });
    await expect(new EgressAuditStore(storage).getEgressAudit({ limit: 1 })).rejects.toThrow(
      'delete reply lost'
    );
    expect(legacy.size).toBe(72);
    expect(metaRow(sqlite)).toEqual({
      last_id: 199 * 64 + 1,
      record_count: 199 * 64 + 1,
      legacy_checked: 0,
    });
    expect(storedRows(sqlite)).toHaveLength(199 * 64 + 1);

    const restored = new EgressAuditStore(storage);
    const page = await restored.getEgressAudit({ cursor: 199 * 64 });
    expect(page.records.map(record => record.id)).toEqual([199 * 64 + 1]);
    expect(legacy.size).toBe(0);
    expect(metaRow(sqlite)).toEqual({
      last_id: 199 * 64 + 1,
      record_count: 199 * 64 + 1,
      legacy_checked: 1,
    });
    expect(storedRows(sqlite)).toHaveLength(199 * 64 + 1);
    expect((await restored.recordEgressRequest(request())).id).toBe(199 * 64 + 2);
  });

  it('prunes only the oldest 64 rows atomically, preserves cursors and high-water ids after reconstruction', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const fixture = storageFixture();
    const { store, storage, sqlite, legacy } = fixture;
    await seedSqlite(fixture, { count: MAX_RECORDS });
    const pruned = storedRecordAt(sqlite, 1);
    const retained = storedRecordAt(sqlite, 65);
    legacy.set('containers:record:v1', { state: 'running' });
    legacy.set('containers:billing-schedules:v1', [{ callback: 'billing-generation' }]);
    expect(await store.recordEgressRequest(pruned)).toEqual(pruned);
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS);
    const next = await store.recordEgressRequest(request());
    expect(next.id).toBe(16_385);
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS - 63);
    expect(storedRows(sqlite)[0]?.id).toBe(65);
    expect(storedRows(sqlite).at(-1)?.id).toBe(16_385);
    expect(storedRecordAt(sqlite, 16_385)).toEqual(next);
    expect(legacy.get('containers:record:v1')).toEqual({ state: 'running' });
    expect(legacy.get('containers:billing-schedules:v1')).toEqual([
      { callback: 'billing-generation' },
    ]);
    expect(await store.getEgressAudit({ cursor: 1, limit: 2 })).toEqual({
      records: [retained, storedRecordAt(sqlite, 66)],
      nextCursor: 66,
    });
    expect((await store.recordEgressRequest(pruned)).id).toBe(16_386);
    const restored = new EgressAuditStore(storage);
    expect(await restored.recordEgressRequest(retained)).toEqual(retained);
    expect((await restored.recordEgressRequest(pruned)).id).toBe(16_386);
    expect((await restored.recordEgressRequest(request())).id).toBe(16_387);
    expect(await restored.getEgressAudit({ cursor: 16_383 })).toMatchObject({
      records: [{ id: 16_384 }, { id: 16_385 }, { id: 16_386 }, { id: 16_387 }],
      nextCursor: null,
    });
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS - 61);
    expect(legacy.size).toBe(2);
  });

  it('protects the oldest 64 rows within the retry retention window and recovers after 60 seconds', async () => {
    const fixture = storageFixture();
    const { store, sqlite, transactionSync } = fixture;
    await seedSqlite(fixture, { count: MAX_RECORDS, committedAt: NOW });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW + 59_999);
    const pruned = storedRecordAt(sqlite, 1);
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow(
      'capacity reached within retry retention'
    );
    expect(await store.recordEgressRequest(pruned)).toEqual(pruned);
    expect(transactionSync).not.toHaveBeenCalled();
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS);
    clock.mockReturnValue(NOW + 60_000);
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS - 63);
    expect(storedRows(sqlite)[0]?.id).toBe(65);
    expect(transactionSync).toHaveBeenCalledOnce();
  });

  it('reloads after an ambiguous committed rollover without double pruning or allocating another id', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const fixture = storageFixture();
    const { store, sqlite, transactionSync } = fixture;
    await seedSqlite(fixture, { count: MAX_RECORDS });
    const original = transactionSync.getMockImplementation();
    transactionSync.mockImplementationOnce(action => {
      original?.(action);
      throw new Error('transaction reply lost');
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('transaction reply lost');
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(transactionSync).toHaveBeenCalledOnce();
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS - 63);
    expect(storedRows(sqlite)[0]?.id).toBe(65);
    expect((await store.getEgressAudit({ limit: 1 })).records[0]?.id).toBe(65);
    expect((await store.recordEgressRequest(request())).id).toBe(16_386);
  });

  it('rolls back rollover operations on insert failure and reloads before retrying', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const fixture = storageFixture();
    const { store, sqlite, sqliteExec, transactionSync } = fixture;
    await seedSqlite(fixture, { count: MAX_RECORDS });
    const originalExec = sqliteExec.getMockImplementation();
    sqliteExec.mockImplementation((query, ...params) => {
      if (typeof query === 'string' && query.startsWith('INSERT INTO egress_audit_records')) {
        sqliteExec.mockImplementation(originalExec!);
        throw new Error('insert failed');
      }
      return originalExec!(query, ...params);
    });
    const input = request();
    await expect(store.recordEgressRequest(input)).rejects.toThrow('insert failed');
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS);
    expect(storedRecordAt(sqlite, 1)).toBeDefined();
    expect(
      sqlite.prepare('SELECT 1 FROM egress_audit_records WHERE id = 16385').get()
    ).toBeUndefined();
    expect(
      (await store.getEgressAudit({ cursor: 16_383 })).records.map(record => record.id)
    ).toEqual([16_384]);
    expect((await store.recordEgressRequest(input)).id).toBe(16_385);
    expect(transactionSync).toHaveBeenCalledTimes(2);
    expect(storedRows(sqlite)).toHaveLength(MAX_RECORDS - 63);
  });

  it('keeps caller mutations out of stored records', async () => {
    const { store, sqlite } = storageFixture();
    const input = request();
    const record = await store.recordEgressRequest(input);
    record.id = 100;
    const page = await store.getEgressAudit();
    page.records[0].hostname = 'changed.example.com';
    expect(await store.recordEgressRequest(input)).toEqual({ ...input, id: 1 });
    expect(storedRecordAt(sqlite, 1)).toEqual({ ...input, id: 1 });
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
    const { store, sqliteExec, list, put } = storageFixture();
    await expect(store.recordEgressRequest({ ...request(), ...invalid })).rejects.toThrow();
    expect(sqliteExec).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    { cursor: -1 },
    { cursor: 0.5 },
    { cursor: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
    { limit: NaN },
  ])('rejects invalid page bounds without reading rows: %j', async input => {
    const { store, sqliteExec, list } = storageFixture();
    await expect(store.getEgressAudit(input)).rejects.toThrow();
    expect(sqliteExec).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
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
    const { store, sqlite, legacy, list, deleteKeys } = storageFixture();
    const chunks = seedChunks(legacy, { count: 3 });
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
        legacy.set(chunkKey(3), chunks[0]);
        legacy.delete(chunkKey(0));
        break;
      case 'inner gap':
        chunks[0].records.splice(10, 1);
        break;
      case 'missing chunk':
        legacy.delete(chunkKey(1));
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
    expect(storedRows(sqlite)).toEqual([]);
    expect(metaRow(sqlite).legacy_checked).toBe(0);
    expect(deleteKeys).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(2);
    expect(legacy.size).toBeGreaterThan(0);
  });

  it('rejects overflow instead of silently truncating a full-history write', async () => {
    const { store, sqlite, legacy, list, deleteKeys } = storageFixture();
    seedChunks(legacy, { count: 257 });
    await expect(store.recordEgressRequest(request())).rejects.toThrow('chunk limit exceeded');
    expect(list).toHaveBeenCalledExactlyOnceWith({ prefix: PREFIX, limit: 257 });
    expect(storedRows(sqlite)).toEqual([]);
    expect(metaRow(sqlite).legacy_checked).toBe(0);
    expect(deleteKeys).not.toHaveBeenCalled();
    expect(legacy.size).toBe(257);
  });

  it('creates the schema and uses index-backed plans for deduplication and pagination', async () => {
    const fixture = storageFixture();
    await seedSqlite(fixture, { count: 200 });
    const tables = fixture.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as { name: string }[];
    expect(tables.map(row => row.name)).toEqual(
      expect.arrayContaining(['egress_audit_records', 'egress_audit_meta'])
    );
    const indexes = fixture.sqlite
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'")
      .all() as unknown as { name: string; sql: string }[];
    const requestIndex = indexes.find(row => row.name === 'egress_audit_records_request_id_idx');
    expect(requestIndex?.sql).toMatch(/CREATE UNIQUE INDEX/i);
    const rangePlan = fixture.sqlite
      .prepare(
        'EXPLAIN QUERY PLAN SELECT record_json FROM egress_audit_records WHERE id > ? ORDER BY id ASC LIMIT ?'
      )
      .all(10, 51) as unknown as { detail: string }[];
    expect(rangePlan.map(row => row.detail).join('\n')).toContain('USING INTEGER PRIMARY KEY');
    const dedupePlan = fixture.sqlite
      .prepare(
        'EXPLAIN QUERY PLAN SELECT record_json FROM egress_audit_records WHERE request_id = ? LIMIT 1'
      )
      .all(crypto.randomUUID()) as unknown as { detail: string }[];
    expect(dedupePlan.map(row => row.detail).join('\n')).toContain(
      'egress_audit_records_request_id_idx'
    );
  });

  it('paginates with an indexed primary-key range scan without COUNT or full-history reads', async () => {
    const fixture = storageFixture();
    await seedSqlite(fixture, { count: MAX_RECORDS });
    const store = new EgressAuditStore(fixture.storage);
    fixture.sqliteExec.mockClear();
    const large = await store.getEgressAudit({ cursor: 8_060, limit: 100 });
    expect(large.records.map(record => record.id)).toEqual(
      Array.from({ length: 100 }, (_, index) => 8_061 + index)
    );
    expect(large.nextCursor).toBe(8_160);
    const rangeCalls = () =>
      fixture.sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith(
          'SELECT record_json FROM egress_audit_records WHERE id > ? ORDER BY id ASC LIMIT ?'
        )
      );
    expect(rangeCalls().at(-1)?.slice(1)).toEqual([8_060, 101]);
    const second = await store.getEgressAudit({ cursor: 16_000, limit: 20 });
    expect(second.records.map(record => record.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => 16_001 + index)
    );
    expect(second.nextCursor).toBe(16_020);
    expect(rangeCalls().at(-1)?.slice(1)).toEqual([16_000, 21]);
    const warm = await store.getEgressAudit({ cursor: 8_060, limit: 100 });
    expect(warm).toEqual(large);
    expect(await store.getEgressAudit({ cursor: Number.MAX_SAFE_INTEGER })).toEqual({
      records: [],
      nextCursor: null,
    });
    const queries = fixture.sqliteExec.mock.calls.map(([query]) => String(query));
    expect(queries.some(query => /\bCOUNT\s*\(/i.test(query))).toBe(false);
    expect(rangeCalls()).toHaveLength(4);
    expect(fixture.list).not.toHaveBeenCalled();
  });

  it('preserves the safe-integer high-water id and rejects exhaustion without losing deduplication', async () => {
    const fixture = storageFixture();
    const { store, sqlite, sqliteExec } = fixture;
    await seedSqlite(fixture, { count: 1, start: Number.MAX_SAFE_INTEGER - 1 });
    const last = storedRecordAt(sqlite, Number.MAX_SAFE_INTEGER);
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
    expect(storedRows(sqlite)).toHaveLength(1);
    expect(
      sqliteExec.mock.calls.filter(([query]) =>
        String(query).startsWith('INSERT INTO egress_audit_records')
      )
    ).toEqual([]);
  });
});
