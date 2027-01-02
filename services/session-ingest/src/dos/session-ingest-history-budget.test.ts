import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { URL } from 'node:url';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { sql, type SQL } from 'drizzle-orm';
import type { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import type * as StsContracts from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
}));

vi.mock('@kilocode/sts-contracts', async importOriginal => ({
  ...(await importOriginal<typeof StsContracts>()),
  SECURITY_ANALYSIS_RESULT_MAX_TEXT_BYTES: 10,
}));

import {
  KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES,
  MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES,
  PERSONAL_DIFF_VERIFICATION_CACHE_MAX_BYTES,
  PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS,
  PersonalDiffVerificationCache,
  createKiloSdkHistoryReadBudget,
  readKiloSdkHistoryCandidate,
  readKiloSdkHistoryItem,
  readKiloSdkMessages,
  readKiloSdkSessionItem,
  readLatestAssistantResult,
} from './kilo-sdk-materialization';

function r2Body(value: Record<string, unknown>) {
  const data = JSON.stringify(value);
  return {
    size: new TextEncoder().encode(data).byteLength,
    text: vi.fn(async () => data),
    body: new ReadableStream<Uint8Array>(),
  };
}

describe('Kilo SDK session snapshot materialization', () => {
  it('returns invalid_data for malformed snapshots instead of throwing parse errors', async () => {
    await expect(
      readKiloSdkSessionItem(
        { item_data: 'not-json', item_data_r2_key: null },
        () => undefined,
        {} as R2Bucket,
        32
      )
    ).resolves.toEqual({ kind: 'invalid_data' });
  });

  it('rejects oversized inline snapshots before parsing', async () => {
    await expect(
      readKiloSdkSessionItem(
        { item_data: JSON.stringify({ title: 'x'.repeat(40) }), item_data_r2_key: null },
        () => undefined,
        {} as R2Bucket,
        32
      )
    ).resolves.toEqual({ kind: 'too_large', maximumBytes: 32 });
  });

  it('re-reads a replaced R2-backed snapshot once under the same maximum', async () => {
    const replacement = { id: 'ses_new', title: 'latest' };
    const resolveCurrent = vi.fn(() => ({ item_data: '{}', item_data_r2_key: 'snapshot-new' }));
    const get = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(r2Body(replacement));
    const head = vi.fn();
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkSessionItem(
        { item_data: '{}', item_data_r2_key: 'snapshot-old' },
        resolveCurrent,
        bucket,
        4096
      )
    ).resolves.toEqual({
      kind: 'value',
      info: replacement,
      byteLength: new TextEncoder().encode(JSON.stringify(replacement)).byteLength,
    });
    expect(resolveCurrent).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.map(call => call[0])).toEqual(['snapshot-old', 'snapshot-new']);
    expect(head).not.toHaveBeenCalled();
  });

  it('fails deliberately after one unresolved R2 snapshot attempt', async () => {
    const resolveCurrent = vi.fn(() => ({ item_data: '{}', item_data_r2_key: 'snapshot-new' }));
    const head = vi.fn();
    const get = vi.fn(async (_key: string) => null);
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkSessionItem(
        { item_data: '{}', item_data_r2_key: 'snapshot-old' },
        resolveCurrent,
        bucket,
        4096
      )
    ).resolves.toEqual({ kind: 'retryable_failure' });
    expect(resolveCurrent).toHaveBeenCalledTimes(1);
    expect(get.mock.calls.map(call => call[0])).toEqual(['snapshot-old', 'snapshot-new']);
    expect(head).not.toHaveBeenCalled();
  });
});

describe('Kilo SDK history materialization budget', () => {
  it('rejects an inline item that exceeds the remaining cumulative budget', async () => {
    const budget = createKiloSdkHistoryReadBudget(32);

    await expect(
      readKiloSdkHistoryItem(
        { item_data: JSON.stringify({ text: 'x'.repeat(40) }), item_data_r2_key: null },
        {} as R2Bucket,
        budget,
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'intrinsically_too_large' });
  });

  it('applies one cumulative budget across separately materialized items', async () => {
    const budget = createKiloSdkHistoryReadBudget(40);
    const first = JSON.stringify({ id: 'first', text: 'one' });
    const second = JSON.stringify({ id: 'second', text: 'two' });

    await expect(
      readKiloSdkHistoryItem(
        { item_data: first, item_data_r2_key: null },
        {} as R2Bucket,
        budget,
        'message_scan'
      )
    ).resolves.toMatchObject({ kind: 'value' });
    await expect(
      readKiloSdkHistoryItem(
        { item_data: second, item_data_r2_key: null },
        {} as R2Bucket,
        budget,
        'page_parts'
      )
    ).resolves.toEqual({
      kind: 'too_large',
      maximumBytes: 40,
      phase: 'page_parts',
    });
  });

  it('rejects candidate growth before resolving more tiny persisted bodies', async () => {
    const budget = createKiloSdkHistoryReadBudget(
      KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES + new TextEncoder().encode('{}').byteLength
    );
    const resolveItem = vi.fn(() => ({ item_data: '{}', item_data_r2_key: null }));

    await expect(
      readKiloSdkHistoryCandidate(1, resolveItem, {} as R2Bucket, budget, 'message_scan')
    ).resolves.toMatchObject({ kind: 'value' });
    await expect(
      readKiloSdkHistoryCandidate(2, resolveItem, {} as R2Bucket, budget, 'message_scan')
    ).resolves.toEqual({
      kind: 'too_large',
      maximumBytes:
        KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES + new TextEncoder().encode('{}').byteLength,
      phase: 'message_scan',
    });
    expect(resolveItem).toHaveBeenCalledTimes(1);
  });

  it('rejects an oversized R2-backed part using metadata without consuming its body', async () => {
    const cancel = vi.fn(async () => undefined);
    const text = vi.fn();
    const get = vi.fn(async () => ({ size: 33, text, body: { cancel } }));
    const head = vi.fn();
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'large-part' },
        bucket,
        createKiloSdkHistoryReadBudget(32),
        'page_parts'
      )
    ).resolves.toEqual({ kind: 'intrinsically_too_large' });
    expect(head).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('large-part');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });

  it('issues a single R2 get without a preceding head for direct bounded reads', async () => {
    const value = { id: 'msg_direct', time: { created: 100 } };
    const head = vi.fn();
    const get = vi.fn(async () => r2Body(value));
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'direct-key' },
        bucket,
        createKiloSdkHistoryReadBudget(4096),
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'value', value });
    expect(head).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('direct-key');
  });

  it('re-reads a replaced R2-backed message once instead of returning empty data', async () => {
    const replacement = { id: 'msg_new', time: { created: 100 } };
    const resolveItem = vi
      .fn<(_rowId: number) => { item_data: string; item_data_r2_key: string }>()
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'missing-old' })
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'current-new' });
    const head = vi.fn();
    const get = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(r2Body(replacement));
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryCandidate(
        1,
        resolveItem,
        bucket,
        createKiloSdkHistoryReadBudget(4096),
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'value', value: replacement });
    expect(resolveItem).toHaveBeenCalledTimes(2);
    expect(get.mock.calls.map(call => call[0])).toEqual(['missing-old', 'current-new']);
    expect(head).not.toHaveBeenCalled();
  });

  it('returns body_missing when an R2-backed part still has no materialized object', async () => {
    const resolveItem = vi.fn(() => ({ item_data: '{}', item_data_r2_key: 'missing-part' }));
    const head = vi.fn();
    const get = vi.fn(async () => null);
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryCandidate(
        2,
        resolveItem,
        bucket,
        createKiloSdkHistoryReadBudget(4096),
        'page_parts'
      )
    ).resolves.toEqual({ kind: 'body_missing' });
    expect(resolveItem).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('missing-part');
    expect(head).not.toHaveBeenCalled();
  });

  it('returns a retryable failure when a missing R2-backed part moves to a new reference', async () => {
    const resolveItem = vi
      .fn<(_rowId: number) => { item_data: string; item_data_r2_key: string }>()
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'missing-old' })
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'missing-new' });
    const head = vi.fn();
    const get = vi.fn(async (_key: string) => null);
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryCandidate(
        2,
        resolveItem,
        bucket,
        createKiloSdkHistoryReadBudget(4096),
        'page_parts'
      )
    ).resolves.toEqual({ kind: 'retryable_failure', phase: 'page_parts' });
    expect(resolveItem).toHaveBeenCalledTimes(2);
    expect(get.mock.calls.map(call => call[0])).toEqual(['missing-old', 'missing-new']);
    expect(head).not.toHaveBeenCalled();
  });

  it('re-resolves a preselected reference when no mutation generation is provided', async () => {
    const stale = {
      id: 'prt_001',
      sessionID: 'ses_test',
      messageID: 'msg_1',
      type: 'text',
      text: 'stale',
    };
    const fresh = {
      id: 'prt_001',
      sessionID: 'ses_test',
      messageID: 'msg_1',
      type: 'text',
      text: 'fresh',
    };
    const resolveItem = vi.fn(() => ({
      item_data: JSON.stringify(fresh),
      item_data_r2_key: null,
    }));

    await expect(
      readKiloSdkHistoryCandidate(
        1,
        resolveItem,
        {} as R2Bucket,
        createKiloSdkHistoryReadBudget(4096),
        'message_scan',
        undefined,
        {
          selectedItem: {
            item: { item_data: JSON.stringify(stale), item_data_r2_key: null },
            generation: 0,
          },
        }
      )
    ).resolves.toEqual({ kind: 'value', value: fresh });
    expect(resolveItem).toHaveBeenCalledTimes(1);
  });

  it('returns a retryable failure when a missing R2-backed part row disappears', async () => {
    const resolveItem = vi
      .fn<(_rowId: number) => { item_data: string; item_data_r2_key: string } | undefined>()
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'missing-part' })
      .mockReturnValueOnce(undefined);
    const head = vi.fn();
    const get = vi.fn(async () => null);
    const bucket = { head, get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryCandidate(
        2,
        resolveItem,
        bucket,
        createKiloSdkHistoryReadBudget(4096),
        'page_parts'
      )
    ).resolves.toEqual({ kind: 'retryable_failure', phase: 'page_parts' });
    expect(resolveItem).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('missing-part');
    expect(head).not.toHaveBeenCalled();
  });
});

describe('latest assistant result materialization', () => {
  it('enforces the shared security analysis result text limit', async () => {
    const sqlite = createSqliteDatabase();
    try {
      insertIngestItem(sqlite, {
        itemId: 'message/msg_assistant',
        itemType: 'message',
        itemData: JSON.stringify({
          id: 'msg_assistant',
          sessionID: 'ses_test',
          role: 'assistant',
          time: { created: 1 },
        }),
        ingestedAt: 2,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_assistant/prt_001',
        itemType: 'part',
        itemData: JSON.stringify(partInfo('msg_assistant', 'prt_001', '12345678901')),
        ingestedAt: 3,
      });

      await expect(
        readLatestAssistantResult(asDrizzleDb(sqlite), createR2Mock({}).bucket)
      ).resolves.toEqual({ kind: 'too_large' });
    } finally {
      sqlite.close();
    }
  });
});

describe('Kilo SDK batched read work counts', () => {
  const isPointIdSelect = (statement: string) =>
    /where\s+"ingest_items"\."id"\s*=\s*\?/i.test(statement);

  it('materializes bounded inline message and part pages without per-item SQLite point reads', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const text = 'x'.repeat(1100);
      seedSession(
        sqlite,
        Array.from({ length: 20 }, (_, index) => ({
          id: `msg_batch_${String(index).padStart(2, '0')}`,
          created: 100 + index,
          parts: [{ partId: 'prt_001', text }],
        }))
      );
      const statements: string[] = [];
      const result = await readKiloSdkMessages(
        asDrizzleDb(sqlite, statements),
        createR2Mock({}).bucket,
        { limit: 20 }
      );
      expect(result).toMatchObject({ nextCursor: null, omittedItemCount: 0 });
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages).toHaveLength(20);
      expect(result.messages[0]?.parts[0]?.text).toBe(text);
      expect(statements.filter(isPointIdSelect)).toEqual([]);
      expect(statements.length).toBeLessThanOrEqual(30);
    } finally {
      sqlite.close();
    }
  });

  it('materializes unbounded inline message and part pages without per-item SQLite point reads', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const text = 'y'.repeat(1100);
      seedSession(
        sqlite,
        Array.from({ length: 20 }, (_, index) => ({
          id: `msg_batch_${String(index).padStart(2, '0')}`,
          created: 100 + index,
          parts: [{ partId: 'prt_001', text }],
        }))
      );
      const statements: string[] = [];
      const result = await readKiloSdkMessages(
        asDrizzleDb(sqlite, statements),
        createR2Mock({}).bucket,
        {}
      );
      expect(result).toMatchObject({ nextCursor: null, omittedItemCount: 0 });
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages).toHaveLength(20);
      expect(result.messages[0]?.parts[0]?.text).toBe(text);
      expect(statements.filter(isPointIdSelect)).toEqual([]);
      expect(statements.length).toBeLessThanOrEqual(30);
    } finally {
      sqlite.close();
    }
  });

  it('updates selection generations on message rows refreshed after prefetch awaits', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        { id: 'msg_batch_a', created: 100, parts: [] },
        { id: 'msg_batch_b', created: 200, parts: [] },
        { id: 'msg_batch_c', created: 300, parts: [] },
        { id: 'msg_batch_refresh', created: 400, infoR2Key: 'batch-refresh', parts: [] },
      ]);
      const bodies = new Map<string, unknown>([
        ['batch-refresh', messageInfo('msg_batch_refresh', 400)],
      ]);
      let generation = 0;
      for (const params of [{ limit: 10 }, {}]) {
        const statements: string[] = [];
        const r2 = createR2Mock({
          bodies,
          onHead: key => {
            if (key === 'batch-refresh') generation += 1;
          },
        });
        const result = await readKiloSdkMessages(
          asDrizzleDb(sqlite, statements),
          r2.bucket,
          params,
          { getMutationGeneration: () => generation }
        );
        expect(result).toMatchObject({ nextCursor: null, omittedItemCount: 0 });
        if (!result || !('messages' in result)) throw new Error('Expected messages');
        expect(result.messages).toHaveLength(4);
        expect(statements.filter(isPointIdSelect)).toEqual([]);
      }
    } finally {
      sqlite.close();
    }
  });

  it('bounds batched inline projections to the remaining read budget', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const text = 'x'.repeat(1100);
      seedSession(
        sqlite,
        Array.from({ length: 20 }, (_, index) => ({
          id: `msg_projection_${String(index).padStart(2, '0')}`,
          created: 100 + index,
          parts: [{ partId: 'prt_001', text }],
        }))
      );
      const statements: string[] = [];
      const result = await readKiloSdkMessages(
        asDrizzleDb(sqlite, statements),
        createR2Mock({}).bucket,
        { limit: 20 }
      );
      expect(result).toMatchObject({ omittedItemCount: 0 });
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages).toHaveLength(20);
      const bounds = statements.flatMap(statement =>
        [...statement.matchAll(/<= (\d+) THEN "ingest_items"\."item_data"/g)].map(match =>
          Number(match[1])
        )
      );
      expect(bounds.length).toBeGreaterThan(0);
      for (const bound of bounds) {
        expect(bound * 64).toBeLessThanOrEqual(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES);
      }
    } finally {
      sqlite.close();
    }
  });

  it('reads an inline row above the per-row batch projection ceiling through a fresh point read', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const text = 'z'.repeat(Math.floor(MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES / 64) + 1024);
      seedSession(sqlite, [
        {
          id: 'msg_large_inline',
          created: 100,
          parts: [{ partId: 'prt_001', text }],
        },
      ]);
      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), createR2Mock({}).bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_large_inline', 100),
            parts: [partInfo('msg_large_inline', 'prt_001', text)],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('chunks part-row refresh lookups below the Durable Object SQLite parameter limit', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['limit-r2', partInfo('msg_limit', 'prt_000', 'r2')],
      ]);
      insertIngestItem(sqlite, {
        itemId: 'message/msg_limit',
        itemType: 'message',
        itemData: JSON.stringify(messageInfo('msg_limit', 100)),
        ingestedAt: 1,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_limit/prt_000',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'limit-r2',
        ingestedAt: 2,
      });
      let ingestedAt = 3;
      for (let index = 1; index <= 79; index += 1) {
        const partId = `prt_${String(index).padStart(3, '0')}`;
        insertIngestItem(sqlite, {
          itemId: `part/msg_limit/${partId}`,
          itemType: 'part',
          itemData: JSON.stringify(partInfo('msg_limit', partId, 'current')),
          ingestedAt: ingestedAt++,
        });
      }
      for (let index = 80; index <= 159; index += 1) {
        const partId = `prt_${String(index).padStart(3, '0')}`;
        insertIngestItem(sqlite, {
          itemId: `msg_limit/${partId}`,
          itemType: 'part',
          itemData: JSON.stringify(partInfo('msg_limit', partId, 'previous')),
          ingestedAt: ingestedAt++,
        });
      }
      const statements: string[] = [];
      const result = await readKiloSdkMessages(
        asDrizzleDb(sqlite, statements),
        createR2Mock({ bodies }).bucket,
        { limit: 10 }
      );
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages[0]?.parts).toHaveLength(160);
      const idLookupStatements = statements.filter(statement =>
        /where\s+\(?\s*"ingest_items"\."id"\s+in\s+\(/i.test(statement)
      );
      expect(idLookupStatements.length).toBeGreaterThanOrEqual(2);
      for (const statement of idLookupStatements) {
        expect((statement.match(/\?/g) ?? []).length).toBeLessThanOrEqual(90);
      }
    } finally {
      sqlite.close();
    }
  });

  it('measures inline UTF-8 byte lengths without allocating encoder buffers', async () => {
    const rawBody = '{"title":"aé😀\ud800b"}';
    const expectedBytes = new TextEncoder().encode(rawBody).byteLength;
    const encode = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(() => {
      throw new Error('inline byte length must not allocate a TextEncoder buffer');
    });
    try {
      await expect(
        readKiloSdkSessionItem(
          { item_data: rawBody, item_data_r2_key: null },
          () => undefined,
          {} as R2Bucket,
          expectedBytes
        )
      ).resolves.toEqual({
        kind: 'value',
        info: { title: 'aé😀\ud800b' },
        byteLength: expectedBytes,
      });
      await expect(
        readKiloSdkSessionItem(
          { item_data: rawBody, item_data_r2_key: null },
          () => undefined,
          {} as R2Bucket,
          expectedBytes - 1
        )
      ).resolves.toEqual({ kind: 'too_large', maximumBytes: expectedBytes - 1 });
    } finally {
      encode.mockRestore();
    }
  });

  it('counts latest assistant text bytes without allocating encoder buffers', async () => {
    const sqlite = createSqliteDatabase();
    const encode = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(() => {
      throw new Error('latest assistant text accounting must not allocate an encoder buffer');
    });
    try {
      insertIngestItem(sqlite, {
        itemId: 'message/msg_assistant',
        itemType: 'message',
        itemData: JSON.stringify({
          id: 'msg_assistant',
          sessionID: 'ses_test',
          role: 'assistant',
          time: { created: 1 },
        }),
        ingestedAt: 2,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_assistant/prt_001',
        itemType: 'part',
        itemData: JSON.stringify(partInfo('msg_assistant', 'prt_001', 'é😀ab')),
        ingestedAt: 3,
      });

      await expect(
        readLatestAssistantResult(asDrizzleDb(sqlite), createR2Mock({}).bucket)
      ).resolves.toEqual({ kind: 'value', text: 'é😀ab' });
    } finally {
      encode.mockRestore();
      sqlite.close();
    }
  });
});

function createSqliteDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(':memory:');
  const directory = new URL('../../drizzle/', import.meta.url);
  for (const name of readdirSync(directory)
    .filter(name => name.endsWith('.sql'))
    .sort()) {
    const migration = readFileSync(new URL(name, directory), 'utf8');
    for (const statement of migration.split('--> statement-breakpoint')) {
      const trimmed = statement.trim();
      if (trimmed.length > 0) sqlite.exec(trimmed);
    }
  }
  return sqlite;
}

function asDrizzleDb(
  sqlite: DatabaseSync,
  statementsOrCallback?: string[] | ((statement: string) => void),
  onAll?: (statement: string, rows: Array<Record<string, unknown>>) => void
): DrizzleSqliteDODatabase {
  const dialect = new SQLiteSyncDialect();
  const compile = (expression: unknown) => {
    const isSql = typeof expression === 'object' && expression !== null && 'toQuery' in expression;
    // Drizzle columns have no toQuery; the sql template turns them into a queryable chunk.
    const target = isSql ? (expression as SQL) : sql`${expression as SQL}`;
    return dialect.sqlToQuery(target);
  };
  return {
    select: (selected: Record<string, unknown>) => {
      let condition: SQL | undefined;
      let order: unknown[] | undefined;
      let limit: number | undefined;
      const execute = (mode: 'all' | 'get') => {
        if (condition === undefined) throw new Error('Expected a WHERE condition');
        const fields = Object.entries(selected).map(([alias, expression]) => {
          const compiled = compile(expression);
          return { sql: `${compiled.sql} AS "${alias}"`, params: compiled.params };
        });
        const compiled = compile(condition);
        const compiledOrders = (order ?? []).map(compile);
        const statement =
          `SELECT ${fields.map(field => field.sql).join(', ')} FROM ingest_items` +
          ` WHERE ${compiled.sql}` +
          (compiledOrders.length === 0
            ? ''
            : ` ORDER BY ${compiledOrders.map(entry => entry.sql).join(', ')}`) +
          (limit === undefined ? '' : ` LIMIT ${limit}`);
        const params = [
          ...fields.flatMap(field => field.params),
          ...compiled.params,
          ...compiledOrders.flatMap(entry => entry.params),
        ] as SQLInputValue[];
        if (typeof statementsOrCallback === 'function') {
          statementsOrCallback(statement);
        } else {
          statementsOrCallback?.push(statement);
        }
        const prepared = sqlite.prepare(statement);
        if (mode === 'get') return prepared.get(...params);
        const rows = prepared.all(...params) as Array<Record<string, unknown>>;
        onAll?.(statement, rows);
        return rows;
      };
      const query = {
        from: () => query,
        where: (next: SQL) => {
          condition = next;
          return query;
        },
        orderBy: (...next: unknown[]) => {
          order = next;
          return query;
        },
        limit: (next: number) => {
          limit = next;
          return query;
        },
        all: () => execute('all'),
        get: () => execute('get'),
      };
      return query;
    },
  } as unknown as DrizzleSqliteDODatabase;
}

function insertIngestItem(
  sqlite: DatabaseSync,
  row: {
    itemId: string;
    itemType: string;
    itemData?: string;
    itemDataR2Key?: string | null;
    ingestedAt?: number | null;
  }
) {
  sqlite
    .prepare(
      'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      row.itemId,
      row.itemType,
      row.itemData ?? '{}',
      row.itemDataR2Key ?? null,
      row.ingestedAt ?? null
    );
}

function messageInfo(id: string, created: number) {
  return { id, sessionID: 'ses_test', role: 'user' as const, time: { created } };
}

function partInfo(messageId: string, partId: string, text: string) {
  return { id: partId, sessionID: 'ses_test', messageID: messageId, type: 'text', text };
}

function seedSession(
  sqlite: DatabaseSync,
  messages: Array<{
    id: string;
    created: number;
    infoR2Key?: string | null;
    parts: Array<{ partId: string; text: string; r2Key?: string | null }>;
  }>
) {
  let ingestedAt = 1;
  for (const message of messages) {
    const infoR2Key = message.infoR2Key ?? null;
    insertIngestItem(sqlite, {
      itemId: `message/${message.id}`,
      itemType: 'message',
      itemData: infoR2Key ? '{}' : JSON.stringify(messageInfo(message.id, message.created)),
      itemDataR2Key: infoR2Key,
      ingestedAt: ingestedAt++,
    });
    for (const part of message.parts) {
      const r2Key = part.r2Key ?? null;
      insertIngestItem(sqlite, {
        itemId: `part/${message.id}/${part.partId}`,
        itemType: 'part',
        itemData: r2Key ? '{}' : JSON.stringify(partInfo(message.id, part.partId, part.text)),
        itemDataR2Key: r2Key,
        ingestedAt: ingestedAt++,
      });
    }
  }
}

function createR2Mock(options: {
  bodies?: Map<string, unknown>;
  headSizes?: Map<string, number>;
  missing?: Set<string>;
  getErrors?: Set<string>;
  onHead?: (key: string) => void;
  onText?: (key: string) => void;
}) {
  const cancelCounts = new Map<string, number>();
  const getCalls: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let inFlightHead = 0;
  let maxInFlightHead = 0;
  const head = vi.fn(async (key: string) => {
    inFlightHead += 1;
    maxInFlightHead = Math.max(maxInFlightHead, inFlightHead);
    try {
      if (options.missing?.has(key)) return null;
      options.onHead?.(key);
      // Yield one microtask so prefetched callers can only overlap if they launch every
      // head before awaiting the first metadata result.
      await Promise.resolve();
      const body = options.bodies?.get(key);
      const size =
        options.headSizes?.get(key) ??
        (body === undefined ? 0 : new TextEncoder().encode(JSON.stringify(body)).byteLength);
      return { size };
    } finally {
      inFlightHead -= 1;
    }
  });
  const get = vi.fn(async (key: string) => {
    getCalls.push(key);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      // Yield one microtask so prefetched callers can only overlap if they launch
      // every get before awaiting the first body.
      await Promise.resolve();
      if (options.getErrors?.has(key)) {
        throw new Error(`R2 get failed for ${key}`);
      }
      const value = options.bodies?.get(key);
      if (value === undefined) return null;
      const data = JSON.stringify(value);
      return {
        size: new TextEncoder().encode(data).byteLength,
        text: vi.fn(async () => {
          options.onText?.(key);
          return data;
        }),
        body: {
          cancel: vi.fn(async () => {
            cancelCounts.set(key, (cancelCounts.get(key) ?? 0) + 1);
          }),
        },
      };
    } finally {
      inFlight -= 1;
    }
  });
  return {
    bucket: { head, get } as unknown as R2Bucket,
    head,
    get,
    cancelCounts,
    getCalls,
    maxInFlight: () => maxInFlight,
    maxInFlightHead: () => maxInFlightHead,
  };
}

describe('Kilo SDK page R2 prefetch', () => {
  it('hydrates multi-message R2-backed parts concurrently in exact page order', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['items/msg_three/prt_001', partInfo('msg_three', 'prt_001', 'three-a')],
        ['items/msg_three/prt_002', partInfo('msg_three', 'prt_002', 'three-b')],
        ['items/msg_two/prt_001', partInfo('msg_two', 'prt_001', 'two-a')],
        ['items/msg_two/prt_002', partInfo('msg_two', 'prt_002', 'two-b')],
        ['items/msg_one/prt_001', partInfo('msg_one', 'prt_001', 'one-a')],
        ['items/msg_one/prt_002', partInfo('msg_one', 'prt_002', 'one-b')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_one',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'one-a', r2Key: 'items/msg_one/prt_001' },
            { partId: 'prt_002', text: 'one-b', r2Key: 'items/msg_one/prt_002' },
          ],
        },
        {
          id: 'msg_two',
          created: 200,
          parts: [
            { partId: 'prt_001', text: 'two-a', r2Key: 'items/msg_two/prt_001' },
            { partId: 'prt_002', text: 'two-b', r2Key: 'items/msg_two/prt_002' },
          ],
        },
        {
          id: 'msg_three',
          created: 300,
          parts: [
            { partId: 'prt_001', text: 'three-a', r2Key: 'items/msg_three/prt_001' },
            { partId: 'prt_002', text: 'three-b', r2Key: 'items/msg_three/prt_002' },
          ],
        },
      ]);
      const r2 = createR2Mock({ bodies });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_one', 100),
            parts: [
              partInfo('msg_one', 'prt_001', 'one-a'),
              partInfo('msg_one', 'prt_002', 'one-b'),
            ],
          },
          {
            info: messageInfo('msg_two', 200),
            parts: [
              partInfo('msg_two', 'prt_001', 'two-a'),
              partInfo('msg_two', 'prt_002', 'two-b'),
            ],
          },
          {
            info: messageInfo('msg_three', 300),
            parts: [
              partInfo('msg_three', 'prt_001', 'three-a'),
              partInfo('msg_three', 'prt_002', 'three-b'),
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(r2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect([...r2.getCalls].sort()).toEqual([...bodies.keys()].sort());
    } finally {
      sqlite.close();
    }
  });

  it('stops at the budget boundary, counts omitted parts exactly, cancels unused bodies, and ignores later R2 errors', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['small-key', partInfo('msg_new', 'prt_001', 'kept')],
        ['large-key', partInfo('msg_mid', 'prt_001', 'large')],
        ['unused-key', partInfo('msg_old', 'prt_001', 'unused')],
        ['unused-key-2', partInfo('msg_old', 'prt_002', 'unused-2')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_old',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'unused', r2Key: 'unused-key' },
            { partId: 'prt_002', text: 'unused-2', r2Key: 'unused-key-2' },
            { partId: 'prt_003', text: 'error', r2Key: 'error-key' },
          ],
        },
        {
          id: 'msg_mid',
          created: 200,
          parts: [{ partId: 'prt_001', text: 'large', r2Key: 'large-key' }],
        },
        {
          id: 'msg_new',
          created: 300,
          parts: [{ partId: 'prt_001', text: 'kept', r2Key: 'small-key' }],
        },
      ]);
      const r2 = createR2Mock({
        bodies,
        headSizes: new Map([
          ['large-key', MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES - 512],
          ['error-key', 16],
        ]),
        getErrors: new Set(['error-key']),
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_old', 100), parts: [] },
          { info: messageInfo('msg_mid', 200), parts: [] },
          {
            info: messageInfo('msg_new', 300),
            parts: [partInfo('msg_new', 'prt_001', 'kept')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 4,
      });
      expect(r2.cancelCounts.get('small-key') ?? 0).toBe(0);
      expect(r2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect(r2.cancelCounts.get('large-key') ?? 0).toBe(0);
      expect(r2.cancelCounts.get('unused-key')).toBe(1);
      expect(r2.cancelCounts.get('unused-key-2')).toBe(1);
      expect([...r2.getCalls].sort()).toEqual([
        'error-key',
        'small-key',
        'unused-key',
        'unused-key-2',
      ]);
    } finally {
      sqlite.close();
    }
  });

  it('returns invalid_data without surfacing a later prefetched R2 rejection', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        [
          'bad-part',
          { id: 'prt_001', sessionID: 'ses_test', messageID: 'msg_other', type: 'text', text: 'x' },
        ],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_bad',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'bad', r2Key: 'bad-part' },
            { partId: 'prt_002', text: 'reject', r2Key: 'reject-part' },
          ],
        },
      ]);
      const r2 = createR2Mock({
        bodies,
        getErrors: new Set(['reject-part']),
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({ kind: 'invalid_data' });
      expect([...r2.getCalls].sort()).toEqual(['bad-part', 'reject-part']);
    } finally {
      sqlite.close();
    }
  });

  it('prefetches R2-backed message infos concurrently during bounded enumeration', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['info-one', messageInfo('msg_info_1', 100)],
        ['info-two', messageInfo('msg_info_2', 200)],
        ['info-three', messageInfo('msg_info_3', 300)],
        ['info-four', messageInfo('msg_info_4', 400)],
      ]);
      seedSession(sqlite, [
        { id: 'msg_info_1', created: 100, infoR2Key: 'info-one', parts: [] },
        { id: 'msg_info_2', created: 200, infoR2Key: 'info-two', parts: [] },
        { id: 'msg_info_3', created: 300, infoR2Key: 'info-three', parts: [] },
        { id: 'msg_info_4', created: 400, infoR2Key: 'info-four', parts: [] },
      ]);
      const r2 = createR2Mock({ bodies });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 4 })
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_info_1', 100), parts: [] },
          { info: messageInfo('msg_info_2', 200), parts: [] },
          { info: messageInfo('msg_info_3', 300), parts: [] },
          { info: messageInfo('msg_info_4', 400), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(r2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect([...r2.getCalls].sort()).toEqual([...bodies.keys()].sort());
    } finally {
      sqlite.close();
    }
  });

  it('reads fully inline pages without touching R2', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        {
          id: 'msg_inline_1',
          created: 100,
          parts: [{ partId: 'prt_001', text: 'inline one' }],
        },
        {
          id: 'msg_inline_2',
          created: 200,
          parts: [{ partId: 'prt_001', text: 'inline two' }],
        },
      ]);
      const r2 = createR2Mock({});

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_inline_1', 100),
            parts: [partInfo('msg_inline_1', 'prt_001', 'inline one')],
          },
          {
            info: messageInfo('msg_inline_2', 200),
            parts: [partInfo('msg_inline_2', 'prt_001', 'inline two')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(r2.head).not.toHaveBeenCalled();
      expect(r2.get).not.toHaveBeenCalled();
    } finally {
      sqlite.close();
    }
  });

  it('re-reads compact inline message infos replaced during bounded enumeration R2 prefetch', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([['reader-info', messageInfo('msg_reader', 200)]]);
      // The inline message is inserted second so it is scanned before the R2-backed one,
      // exposing compact_item_data projected before the prefetch await.
      seedSession(sqlite, [
        { id: 'msg_reader', created: 200, infoR2Key: 'reader-info', parts: [] },
        { id: 'msg_stale', created: 100, parts: [] },
      ]);
      const updatedInfo = { ...messageInfo('msg_stale', 100), system: 'updated' };
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== 'reader-info') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedInfo), 'message/msg_stale');
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          { info: updatedInfo, parts: [] },
          { info: messageInfo('msg_reader', 200), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('clears a missing mark when a refreshed message row is recreated during R2 body read', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        { id: 'msg_revive', created: 100, parts: [] },
        { id: 'msg_trigger', created: 200, infoR2Key: 'revive-trigger', parts: [] },
      ]);
      const reviveRow = sqlite
        .prepare('SELECT id, item_data, ingested_at FROM ingest_items WHERE item_id = ?')
        .get('message/msg_revive') as {
        id: number;
        item_data: string;
        ingested_at: number;
      };
      const bodies = new Map<string, unknown>([
        ['revive-trigger', messageInfo('msg_trigger', 200)],
      ]);
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== 'revive-trigger') return;
          sqlite.prepare('DELETE FROM ingest_items WHERE id = ?').run(reviveRow.id);
        },
        onText: key => {
          if (key !== 'revive-trigger') return;
          sqlite
            .prepare(
              'INSERT INTO ingest_items (id, item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?, ?)'
            )
            .run(
              reviveRow.id,
              'message/msg_revive',
              'message',
              reviveRow.item_data,
              null,
              reviveRow.ingested_at
            );
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_revive', 100), parts: [] },
          { info: messageInfo('msg_trigger', 200), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads inline message infos replaced during per-item R2 body materialization', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([['reader-info', messageInfo('msg_reader', 200)]]);
      seedSession(sqlite, [
        { id: 'msg_stale', created: 100, parts: [] },
        { id: 'msg_reader', created: 200, infoR2Key: 'reader-info', parts: [] },
      ]);
      const updatedInfo = { ...messageInfo('msg_stale', 100), system: 'updated during body read' };
      const r2 = createR2Mock({
        bodies,
        onText: key => {
          if (key !== 'reader-info') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedInfo), 'message/msg_stale');
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          { info: updatedInfo, parts: [] },
          { info: messageInfo('msg_reader', 200), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads rows after an inline projection resolves to R2 during message materialization', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const largeInfo = {
        ...messageInfo('msg_large', 200),
        padding: 'l'.repeat(140_000),
      };
      insertIngestItem(sqlite, {
        itemId: 'message/msg_stale',
        itemType: 'message',
        itemData: JSON.stringify(messageInfo('msg_stale', 100)),
        ingestedAt: 1,
      });
      insertIngestItem(sqlite, {
        itemId: 'message/msg_large',
        itemType: 'message',
        itemData: JSON.stringify(largeInfo),
        ingestedAt: 2,
      });
      const bodies = new Map<string, unknown>([['large-info', largeInfo]]);
      const updatedInfo = {
        ...messageInfo('msg_stale', 100),
        system: 'updated after R2 body read',
      };
      let mutated = false;
      const db = asDrizzleDb(sqlite, undefined, (_statement, rows) => {
        if (mutated || !rows.some(row => row.item_id === 'message/msg_large')) return;
        mutated = true;
        // Model a concurrent write landing after the page projection was read: the cached row
        // still looks inline, but the fresh point read resolves it to its new R2 object.
        sqlite
          .prepare('UPDATE ingest_items SET item_data = ?, item_data_r2_key = ? WHERE item_id = ?')
          .run('{}', 'large-info', 'message/msg_large');
      });
      const r2 = createR2Mock({
        bodies,
        onText: key => {
          if (key !== 'large-info') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedInfo), 'message/msg_stale');
        },
      });

      await expect(readKiloSdkMessages(db, r2.bucket, { limit: 10 })).resolves.toEqual({
        messages: [
          { info: updatedInfo, parts: [] },
          { info: largeInfo, parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads rows after an inline projection resolves to R2 during unbounded enumeration', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const largeInfo = {
        ...messageInfo('msg_large', 200),
        padding: 'u'.repeat(140_000),
      };
      insertIngestItem(sqlite, {
        itemId: 'message/msg_large',
        itemType: 'message',
        itemData: JSON.stringify(largeInfo),
        ingestedAt: 1,
      });
      insertIngestItem(sqlite, {
        itemId: 'message/msg_stale',
        itemType: 'message',
        itemData: JSON.stringify(messageInfo('msg_stale', 100)),
        ingestedAt: 2,
      });
      const bodies = new Map<string, unknown>([['large-info', largeInfo]]);
      const updatedInfo = {
        ...messageInfo('msg_stale', 100),
        system: 'updated after R2 body read',
      };
      let mutated = false;
      const db = asDrizzleDb(sqlite, undefined, (_statement, rows) => {
        if (mutated || !rows.some(row => row.item_id === 'message/msg_large')) return;
        mutated = true;
        sqlite
          .prepare('UPDATE ingest_items SET item_data = ?, item_data_r2_key = ? WHERE item_id = ?')
          .run('{}', 'large-info', 'message/msg_large');
      });
      const r2 = createR2Mock({
        bodies,
        onText: key => {
          if (key !== 'large-info') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedInfo), 'message/msg_stale');
        },
      });

      await expect(readKiloSdkMessages(db, r2.bucket, {})).resolves.toEqual({
        messages: [
          { info: updatedInfo, parts: [] },
          { info: largeInfo, parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads a part after an inline projection resolves to R2 during part hydration', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const largeText = 'a'.repeat(50_000);
      seedSession(sqlite, [
        {
          id: 'msg_parts',
          created: 100,
          parts: [
            { partId: 'prt_001', text: largeText },
            { partId: 'prt_002', text: 'stale before' },
          ],
        },
      ]);
      const bodies = new Map<string, unknown>([
        ['part-large', partInfo('msg_parts', 'prt_001', largeText)],
      ]);
      const updatedPart = partInfo('msg_parts', 'prt_002', 'updated after R2 body read');
      let mutated = false;
      const db = asDrizzleDb(sqlite, undefined, (_statement, rows) => {
        if (mutated || !rows.some(row => row.item_id === 'part/msg_parts/prt_001')) return;
        mutated = true;
        sqlite
          .prepare('UPDATE ingest_items SET item_data = ?, item_data_r2_key = ? WHERE item_id = ?')
          .run('{}', 'part-large', 'part/msg_parts/prt_001');
      });
      const r2 = createR2Mock({
        bodies,
        onText: key => {
          if (key !== 'part-large') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedPart), 'part/msg_parts/prt_002');
        },
      });

      await expect(readKiloSdkMessages(db, r2.bucket, { limit: 10 })).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_parts', 100),
            parts: [partInfo('msg_parts', 'prt_001', largeText), updatedPart],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads an inline part replaced during per-item R2 body materialization', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['part-r2', partInfo('msg_parts', 'prt_002', 'r2 text')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_parts',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'inline before' },
            { partId: 'prt_002', text: 'r2 text', r2Key: 'part-r2' },
            { partId: 'prt_003', text: 'stale after' },
          ],
        },
      ]);
      const updatedPart = partInfo('msg_parts', 'prt_003', 'updated after');
      const r2 = createR2Mock({
        bodies,
        onText: key => {
          if (key !== 'part-r2') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedPart), 'part/msg_parts/prt_003');
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_parts', 100),
            parts: [
              partInfo('msg_parts', 'prt_001', 'inline before'),
              partInfo('msg_parts', 'prt_002', 'r2 text'),
              updatedPart,
            ],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads a compact inline part replaced during part-hydration R2 prefetch', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['part-r2', partInfo('msg_parts', 'prt_002', 'r2 text')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_parts',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'stale text' },
            { partId: 'prt_002', text: 'r2 text', r2Key: 'part-r2' },
          ],
        },
      ]);
      const updatedPart = { ...partInfo('msg_parts', 'prt_001', 'updated text') };
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== 'part-r2') return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedPart), 'part/msg_parts/prt_001');
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_parts', 100),
            parts: [updatedPart, partInfo('msg_parts', 'prt_002', 'r2 text')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('gates prefetched R2 bodies cumulatively while still prefetching all heads concurrently', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const fiveMebibytes = 5 * 1024 * 1024;
      const largeText = 'x'.repeat(fiveMebibytes);
      const bodies = new Map<string, unknown>([
        ['part-key-1', partInfo('msg_big', 'prt_001', largeText)],
        ['part-key-2', partInfo('msg_big', 'prt_002', 'second')],
        ['part-key-3', partInfo('msg_big', 'prt_003', 'third')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_big',
          created: 100,
          parts: [
            { partId: 'prt_001', text: largeText, r2Key: 'part-key-1' },
            { partId: 'prt_002', text: 'second', r2Key: 'part-key-2' },
            { partId: 'prt_003', text: 'third', r2Key: 'part-key-3' },
          ],
        },
      ]);
      const r2 = createR2Mock({
        bodies,
        headSizes: new Map([
          ['part-key-1', fiveMebibytes],
          ['part-key-2', fiveMebibytes],
          ['part-key-3', fiveMebibytes],
        ]),
      });

      const result = await readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 });
      expect(result).toMatchObject({ nextCursor: null, omittedItemCount: 2 });
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0]?.parts.map(part => part.id)).toEqual(['prt_001']);
      expect(r2.head).toHaveBeenCalledTimes(3);
      expect(r2.maxInFlightHead()).toBeGreaterThanOrEqual(2);
      expect(r2.getCalls).toEqual(['part-key-1']);
    } finally {
      sqlite.close();
    }
  });

  it('prefetches R2-backed message infos for unbounded reads and before-cursor continuations', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['info-1', messageInfo('msg_page_1', 100)],
        ['info-2', messageInfo('msg_page_2', 200)],
        ['info-3', messageInfo('msg_page_3', 300)],
        ['info-4', messageInfo('msg_page_4', 400)],
      ]);
      seedSession(sqlite, [
        { id: 'msg_page_1', created: 100, infoR2Key: 'info-1', parts: [] },
        { id: 'msg_page_2', created: 200, infoR2Key: 'info-2', parts: [] },
        { id: 'msg_page_3', created: 300, infoR2Key: 'info-3', parts: [] },
        { id: 'msg_page_4', created: 400, infoR2Key: 'info-4', parts: [] },
      ]);

      const unboundedR2 = createR2Mock({ bodies });
      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), unboundedR2.bucket, {})
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_page_1', 100), parts: [] },
          { info: messageInfo('msg_page_2', 200), parts: [] },
          { info: messageInfo('msg_page_3', 300), parts: [] },
          { info: messageInfo('msg_page_4', 400), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(unboundedR2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect([...unboundedR2.getCalls].sort()).toEqual([...bodies.keys()].sort());

      const pageR2 = createR2Mock({ bodies });
      const firstPage = await readKiloSdkMessages(asDrizzleDb(sqlite), pageR2.bucket, {
        limit: 2,
      });
      expect(firstPage).toMatchObject({
        messages: [
          { info: messageInfo('msg_page_3', 300), parts: [] },
          { info: messageInfo('msg_page_4', 400), parts: [] },
        ],
        omittedItemCount: 0,
      });
      expect(pageR2.maxInFlight()).toBeGreaterThanOrEqual(2);
      if (!firstPage || !('messages' in firstPage) || !firstPage.nextCursor) {
        throw new Error('Expected a bounded page with a continuation cursor');
      }

      const continuationR2 = createR2Mock({ bodies });
      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), continuationR2.bucket, {
          limit: 2,
          before: firstPage.nextCursor,
        })
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_page_1', 100), parts: [] },
          { info: messageInfo('msg_page_2', 200), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(continuationR2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect([...continuationR2.getCalls].sort()).toEqual(['info-1', 'info-2']);
    } finally {
      sqlite.close();
    }
  });

  it('prefetches upcoming R2 part keys across both part layouts', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['trigger-key', partInfo('msg_trigger', 'prt_001', 'trigger')],
        ['mixed-current', partInfo('msg_mixed', 'prt_001', 'current')],
        ['mixed-prev', partInfo('msg_mixed', 'prt_002', 'previous')],
      ]);
      seedSession(sqlite, [
        { id: 'msg_mixed', created: 100, parts: [] },
        {
          id: 'msg_trigger',
          created: 200,
          parts: [{ partId: 'prt_001', text: 'trigger', r2Key: 'trigger-key' }],
        },
      ]);
      insertIngestItem(sqlite, {
        itemId: 'part/msg_mixed/prt_001',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'mixed-current',
        ingestedAt: 10,
      });
      insertIngestItem(sqlite, {
        itemId: 'msg_mixed/prt_002',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'mixed-prev',
        ingestedAt: 11,
      });
      const r2 = createR2Mock({ bodies });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_mixed', 100),
            parts: [
              partInfo('msg_mixed', 'prt_001', 'current'),
              partInfo('msg_mixed', 'prt_002', 'previous'),
            ],
          },
          {
            info: messageInfo('msg_trigger', 200),
            parts: [partInfo('msg_trigger', 'prt_001', 'trigger')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(r2.maxInFlight()).toBeGreaterThanOrEqual(2);
      expect([...r2.getCalls].sort()).toEqual(['mixed-current', 'mixed-prev', 'trigger-key']);
    } finally {
      sqlite.close();
    }
  });

  it('rejects a mismatched native part row with a missing body instead of omitting it', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [{ id: 'msg_native', created: 100, parts: [] }]);
      insertIngestItem(sqlite, {
        itemId: 'part/msg_native/msg_other_000001',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'missing-native-part',
        ingestedAt: 2,
      });
      const db = asDrizzleDb(sqlite);
      for (const limit of [10, undefined]) {
        const r2 = createR2Mock({ missing: new Set(['missing-native-part']) });
        await expect(
          readKiloSdkMessages(db, r2.bucket, limit === undefined ? {} : { limit })
        ).resolves.toEqual({ kind: 'invalid_data' });
      }
    } finally {
      sqlite.close();
    }
  });

  it('rejects a mismatched native part row with an oversized body instead of omitting it', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [{ id: 'msg_native', created: 100, parts: [] }]);
      insertIngestItem(sqlite, {
        itemId: 'part/msg_native/msg_other_000001',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'oversized-native-part',
        ingestedAt: 2,
      });
      const r2 = createR2Mock({
        headSizes: new Map([
          ['oversized-native-part', MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES + 1],
        ]),
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({ kind: 'invalid_data' });
    } finally {
      sqlite.close();
    }
  });

  it('rejects a mismatched native part row while counting parts of a missing message', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        {
          id: 'msg_native',
          created: 100,
          infoR2Key: 'missing-native-info',
          parts: [],
        },
      ]);
      insertIngestItem(sqlite, {
        itemId: 'part/msg_native/msg_other_000001',
        itemType: 'part',
        itemData: JSON.stringify(partInfo('msg_native', 'msg_other_000001', 'x')),
        ingestedAt: 2,
      });
      const r2 = createR2Mock({ missing: new Set(['missing-native-info']) });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({ kind: 'invalid_data' });
    } finally {
      sqlite.close();
    }
  });

  it('omits a permanently missing R2-backed part in bounded and unbounded reads', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        {
          id: 'msg_kept',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'gone', r2Key: 'missing-part' },
            { partId: 'prt_002', text: 'kept' },
          ],
        },
      ]);
      const expected = {
        messages: [
          {
            info: messageInfo('msg_kept', 100),
            parts: [partInfo('msg_kept', 'prt_002', 'kept')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 1,
      };
      await expect(
        readKiloSdkMessages(
          asDrizzleDb(sqlite),
          createR2Mock({ missing: new Set(['missing-part']) }).bucket,
          {
            limit: 10,
          }
        )
      ).resolves.toEqual(expected);
      await expect(
        readKiloSdkMessages(
          asDrizzleDb(sqlite),
          createR2Mock({ missing: new Set(['missing-part']) }).bucket,
          {}
        )
      ).resolves.toEqual(expected);
    } finally {
      sqlite.close();
    }
  });

  it('omits a permanently missing R2-backed message and its parts in bounded, paginated, and unbounded reads', async () => {
    const sqlite = createSqliteDatabase();
    try {
      seedSession(sqlite, [
        { id: 'msg_old', created: 100, parts: [] },
        {
          id: 'msg_gone',
          created: 200,
          infoR2Key: 'missing-info',
          parts: [{ partId: 'prt_001', text: 'gone part' }],
        },
        { id: 'msg_new', created: 300, parts: [] },
      ]);
      const missing = () => createR2Mock({ missing: new Set(['missing-info']) }).bucket;
      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), missing(), { limit: 10 })
      ).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_old', 100), parts: [] },
          { info: messageInfo('msg_new', 300), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 2,
      });
      await expect(readKiloSdkMessages(asDrizzleDb(sqlite), missing(), {})).resolves.toEqual({
        messages: [
          { info: messageInfo('msg_old', 100), parts: [] },
          { info: messageInfo('msg_new', 300), parts: [] },
        ],
        nextCursor: null,
        omittedItemCount: 2,
      });
      const firstPage = await readKiloSdkMessages(asDrizzleDb(sqlite), missing(), { limit: 1 });
      expect(firstPage).toMatchObject({
        messages: [{ info: messageInfo('msg_new', 300), parts: [] }],
        omittedItemCount: 0,
      });
      if (!firstPage || !('messages' in firstPage) || !firstPage.nextCursor) {
        throw new Error('Expected a bounded page with a continuation cursor');
      }
      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), missing(), {
          limit: 1,
          before: firstPage.nextCursor,
        })
      ).resolves.toEqual({
        messages: [{ info: messageInfo('msg_old', 100), parts: [] }],
        nextCursor: null,
        omittedItemCount: 2,
      });
    } finally {
      sqlite.close();
    }
  });
});

describe('Kilo SDK history structural work', () => {
  it('reuses preselected R2 references and retained lookahead rows without point selects or rescans', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>();
      const messages = Array.from({ length: 6 }, (_, index) => {
        const messageId = `msg_work_${index}`;
        const parts = Array.from({ length: 2 }, (__, partIndex) => {
          const partId = `prt_00${partIndex}`;
          const r2Key = `work/${messageId}/${partId}`;
          bodies.set(r2Key, partInfo(messageId, partId, `${messageId}-${partId}`));
          return { partId, text: 'r2', r2Key };
        });
        return { id: messageId, created: 100 + index, parts };
      });
      seedSession(sqlite, messages);
      const statements: string[] = [];
      const db = asDrizzleDb(sqlite, statement => statements.push(statement));
      const r2 = createR2Mock({ bodies });

      const result = await readKiloSdkMessages(
        db,
        r2.bucket,
        { limit: 10 },
        {
          getMutationGeneration: () => 7,
        }
      );
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      expect(result.messages).toHaveLength(6);
      expect(result.messages.flatMap(message => message.parts)).toHaveLength(12);
      // Message page + layout probe + one part range read per message. Point selects or
      // duplicate lookahead range scans would push this well above the bound.
      expect(statements.length).toBeLessThanOrEqual(10);
      const pointSelects = statements.filter(statement =>
        /WHERE\s+"ingest_items"\."id"\s*=\s*\?/u.test(statement)
      );
      expect(pointSelects).toEqual([]);

      const unboundedStatements: string[] = [];
      const unboundedDb = asDrizzleDb(sqlite, statement => unboundedStatements.push(statement));
      const unboundedR2 = createR2Mock({ bodies });
      const unbounded = await readKiloSdkMessages(
        unboundedDb,
        unboundedR2.bucket,
        {},
        { getMutationGeneration: () => 7 }
      );
      if (!unbounded || !('messages' in unbounded)) throw new Error('Expected messages');
      expect(unbounded.messages).toHaveLength(6);
      expect(unboundedStatements.length).toBeLessThanOrEqual(10);
    } finally {
      sqlite.close();
    }
  });

  it('restarts a lookahead part read without a mutation generation callback', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const bodies = new Map<string, unknown>([
        ['trigger-key', partInfo('msg_trigger', 'prt_001', 'trigger')],
        ['victim-r2', partInfo('msg_victim', 'prt_002', 'victim r2')],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_victim',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'inline old' },
            { partId: 'prt_002', text: 'victim r2', r2Key: 'victim-r2' },
          ],
        },
        {
          id: 'msg_trigger',
          created: 200,
          parts: [{ partId: 'prt_001', text: 'trigger', r2Key: 'trigger-key' }],
        },
      ]);
      const insertedPart = partInfo('msg_victim', 'prt_003', 'inserted');
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== 'victim-r2') return;
          insertIngestItem(sqlite, {
            itemId: 'part/msg_victim/prt_003',
            itemType: 'part',
            itemData: JSON.stringify(insertedPart),
            ingestedAt: 99,
          });
        },
      });

      await expect(
        readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 })
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_victim', 100),
            parts: [
              partInfo('msg_victim', 'prt_001', 'inline old'),
              partInfo('msg_victim', 'prt_002', 'victim r2'),
              insertedPart,
            ],
          },
          {
            info: messageInfo('msg_trigger', 200),
            parts: [partInfo('msg_trigger', 'prt_001', 'trigger')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  it('re-reads inline page rows held in the part stream buffer across prefetch awaits', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const triggerPart = partInfo('msg_trigger', 'prt_001', 'trigger');
      const bodies = new Map<string, unknown>([['trigger-key', triggerPart]]);
      seedSession(sqlite, [
        { id: 'msg_victim', created: 100, parts: [] },
        {
          id: 'msg_trigger',
          created: 300,
          parts: [{ partId: 'prt_001', text: 'trigger', r2Key: 'trigger-key' }],
        },
      ]);
      // The victim has more inline part rows than one lookahead peek buffers, split across
      // both part layouts so one fetch fills each layout's internal stream buffer.
      let targetItemId: string | undefined;
      let targetPartId: string | undefined;
      for (let index = 0; index < 80; index += 1) {
        const previousLayout = index % 2 === 1;
        const partId = `prt_${String(index).padStart(3, '0')}`;
        const itemId = previousLayout ? `msg_victim/${partId}` : `part/msg_victim/${partId}`;
        insertIngestItem(sqlite, {
          itemId,
          itemType: 'part',
          itemData: JSON.stringify(partInfo('msg_victim', partId, `old-${index}`)),
          ingestedAt: index + 1,
        });
        if (index === 79) {
          targetItemId = itemId;
          targetPartId = partId;
        }
      }
      if (targetItemId === undefined || targetPartId === undefined) {
        throw new Error('missing target part');
      }
      const victimKeys = Array.from({ length: 8 }, (_, index) => `victim-${index}`);
      for (const [index, key] of victimKeys.entries()) {
        const partId = `prt_b${String(index).padStart(2, '0')}`;
        bodies.set(key, partInfo('msg_other', partId, `other-${index}`));
      }
      // The older message carries the R2 keys that trigger the lookahead prefetch await.
      insertIngestItem(sqlite, {
        itemId: 'message/msg_other',
        itemType: 'message',
        itemData: JSON.stringify(messageInfo('msg_other', 50)),
        ingestedAt: 500,
      });
      for (const [index, key] of victimKeys.entries()) {
        const partId = `prt_b${String(index).padStart(2, '0')}`;
        insertIngestItem(sqlite, {
          itemId: `part/msg_other/${partId}`,
          itemType: 'part',
          itemData: '{}',
          itemDataR2Key: key,
          ingestedAt: 501 + index,
        });
      }
      const updatedPart = partInfo('msg_victim', targetPartId, 'updated-79');
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== victimKeys[0]) return;
          sqlite
            .prepare('UPDATE ingest_items SET item_data = ? WHERE item_id = ?')
            .run(JSON.stringify(updatedPart), targetItemId);
        },
      });

      const result = await readKiloSdkMessages(
        asDrizzleDb(sqlite),
        r2.bucket,
        { limit: 10 },
        { getMutationGeneration: () => 1 }
      );
      if (!result || !('messages' in result)) throw new Error('Expected messages');
      const victim = result.messages.find(message => message.info.id === 'msg_victim');
      expect(victim?.parts.find(part => part.id === targetPartId)).toEqual(updatedPart);
    } finally {
      sqlite.close();
    }
  });

  it('charges inline rows against the lookahead R2 prefetch maximum', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const triggerPart = partInfo('msg_trigger', 'prt_001', 'trigger');
      const victimInfo = messageInfo('msg_victim', 100);
      const triggerInfo = messageInfo('msg_trigger', 200);
      const bodies = new Map<string, unknown>([['trigger-key', triggerPart]]);
      seedSession(sqlite, [
        {
          id: 'msg_victim',
          created: 100,
          parts: [
            { partId: 'prt_001', text: 'inline' },
            { partId: 'prt_002', text: 'huge', r2Key: 'huge-key' },
          ],
        },
        {
          id: 'msg_trigger',
          created: 200,
          parts: [{ partId: 'prt_001', text: 'trigger', r2Key: 'trigger-key' }],
        },
      ]);
      const encoder = new TextEncoder();
      const consumedBeforeVictim = [triggerInfo, victimInfo, triggerPart].reduce(
        (sum, value) =>
          sum +
          KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES +
          encoder.encode(JSON.stringify(value)).byteLength,
        0
      );
      const remaining = MAX_KILO_SDK_HISTORY_MATERIALIZATION_BYTES - consumedBeforeVictim;
      // Fits the old bound (remaining - one overhead) but not the bound that charges the
      // preceding inline row's overhead too (remaining - two overheads).
      const hugeSize = remaining - KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES - 44;
      const r2 = createR2Mock({
        bodies,
        headSizes: new Map([['huge-key', hugeSize]]),
      });

      const result = await readKiloSdkMessages(asDrizzleDb(sqlite), r2.bucket, { limit: 10 });
      expect(result).toMatchObject({ nextCursor: null, omittedItemCount: 1 });
      expect(r2.getCalls).not.toContain('huge-key');
    } finally {
      sqlite.close();
    }
  });

  it('falls back to a fresh read when a mutation generation changes during prefetch', async () => {
    const sqlite = createSqliteDatabase();
    try {
      const oldPart = partInfo('msg_old', 'prt_001', 'old body');
      const newPart = partInfo('msg_old', 'prt_001', 'new body');
      const bodies = new Map<string, unknown>([
        ['trigger-key', partInfo('msg_new', 'prt_001', 'trigger')],
        ['old-key', oldPart],
        ['new-key', newPart],
      ]);
      seedSession(sqlite, [
        {
          id: 'msg_old',
          created: 100,
          parts: [{ partId: 'prt_001', text: 'old', r2Key: 'old-key' }],
        },
        {
          id: 'msg_new',
          created: 200,
          parts: [{ partId: 'prt_001', text: 't', r2Key: 'trigger-key' }],
        },
      ]);
      let generation = 0;
      const r2 = createR2Mock({
        bodies,
        onHead: key => {
          if (key !== 'old-key') return;
          generation += 1;
          sqlite
            .prepare('UPDATE ingest_items SET item_data_r2_key = ? WHERE item_id = ?')
            .run('new-key', 'part/msg_old/prt_001');
        },
      });
      await expect(
        readKiloSdkMessages(
          asDrizzleDb(sqlite),
          r2.bucket,
          { limit: 10 },
          {
            getMutationGeneration: () => generation,
          }
        )
      ).resolves.toEqual({
        messages: [
          {
            info: messageInfo('msg_old', 100),
            parts: [newPart],
          },
          {
            info: messageInfo('msg_new', 200),
            parts: [partInfo('msg_new', 'prt_001', 'trigger')],
          },
        ],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(r2.getCalls).toContain('new-key');
      expect(r2.cancelCounts.get('old-key')).toBe(1);
    } finally {
      sqlite.close();
    }
  });
});

describe('Kilo SDK R2 byte length validation', () => {
  it('uses exact decoded UTF-8 bytes for BOM, multibyte, and malformed text', async () => {
    const validText = JSON.stringify({ text: 'é' });
    const validBytes = new TextEncoder().encode(validText).byteLength;
    const bomStrippedBody = {
      size: validBytes + 3,
      text: async () => validText,
      body: { cancel: vi.fn(async () => undefined) },
    };
    const bomBudget = createKiloSdkHistoryReadBudget(validBytes + 3);
    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'bom' },
        {
          head: async () => ({ size: validBytes + 3 }),
          get: async () => bomStrippedBody,
        } as unknown as R2Bucket,
        bomBudget,
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'value', value: { text: 'é' } });
    expect(bomBudget.consumedBytes).toBe(validBytes);

    const replacementText = JSON.stringify({ text: '\uFFFD' });
    const replacementBytes = new TextEncoder().encode(replacementText).byteLength;
    const malformedBody = {
      // A malformed input can report the UTF-16 length even though re-encoding is larger.
      size: replacementText.length,
      text: async () => replacementText,
      body: { cancel: vi.fn(async () => undefined) },
    };
    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'malformed' },
        {
          head: async () => ({ size: replacementText.length }),
          get: async () => malformedBody,
        } as unknown as R2Bucket,
        createKiloSdkHistoryReadBudget(replacementBytes - 1),
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'intrinsically_too_large' });
  });

  it('rejects a body whose get size exceeds the limit without reading it', async () => {
    const text = vi.fn(async () => '{}');
    const cancel = vi.fn(async () => undefined);
    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'changed-size' },
        {
          head: async () => ({ size: 2 }),
          get: async () => ({ size: 33, text, body: { cancel } }),
        } as unknown as R2Bucket,
        createKiloSdkHistoryReadBudget(32),
        'message_scan'
      )
    ).resolves.toEqual({ kind: 'intrinsically_too_large' });
    expect(text).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('latest assistant result structural work', () => {
  it('prefetches message and part bodies in bounded concurrent waves and preserves order', async () => {
    const sqlite = createSqliteDatabase();
    try {
      insertIngestItem(sqlite, {
        itemId: 'message/msg_assistant',
        itemType: 'message',
        itemData: '{}',
        itemDataR2Key: 'assistant-info',
        ingestedAt: 2,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_assistant/prt_001',
        itemType: 'part',
        itemData: '{"type":"text"}',
        itemDataR2Key: 'part-a',
        ingestedAt: 4,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_assistant/prt_002',
        itemType: 'part',
        itemData: '{"type":"text"}',
        itemDataR2Key: 'part-b',
        ingestedAt: 3,
      });
      const bodies = new Map<string, unknown>([
        ['assistant-info', { role: 'assistant' }],
        ['part-a', partInfo('msg_assistant', 'prt_001', 'B')],
        ['part-b', partInfo('msg_assistant', 'prt_002', 'A')],
      ]);
      const r2 = createR2Mock({ bodies });
      await expect(readLatestAssistantResult(asDrizzleDb(sqlite), r2.bucket)).resolves.toEqual({
        kind: 'value',
        text: 'AB',
      });
      expect(r2.maxInFlight()).toBeGreaterThanOrEqual(2);
    } finally {
      sqlite.close();
    }
  });

  it('cancels unused prefetched bodies and defers later errors until their row is applied', async () => {
    const sqlite = createSqliteDatabase();
    try {
      insertIngestItem(sqlite, {
        itemId: 'message/msg_assistant',
        itemType: 'message',
        itemData: JSON.stringify({ role: 'assistant' }),
        ingestedAt: 2,
      });
      for (const [partId, key] of [
        ['prt_001', 'first'],
        ['prt_002', 'error'],
        ['prt_003', 'unused'],
      ] as const) {
        insertIngestItem(sqlite, {
          itemId: `part/msg_assistant/${partId}`,
          itemType: 'part',
          itemData: JSON.stringify({ type: 'text' }),
          itemDataR2Key: key,
          ingestedAt: 3,
        });
      }
      const bodies = new Map<string, unknown>([
        ['first', partInfo('msg_assistant', 'prt_001', '12345678901')],
        ['error', partInfo('msg_assistant', 'prt_002', 'x')],
        ['unused', partInfo('msg_assistant', 'prt_003', 'y')],
      ]);
      const r2 = createR2Mock({ bodies, getErrors: new Set(['error']) });
      await expect(readLatestAssistantResult(asDrizzleDb(sqlite), r2.bucket)).resolves.toEqual({
        kind: 'too_large',
      });
      expect(r2.cancelCounts.get('unused')).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  it('rejects oversized R2 parts and unclassified blobs before consuming their bodies', async () => {
    const sqlite = createSqliteDatabase();
    try {
      insertIngestItem(sqlite, {
        itemId: 'message/msg_assistant',
        itemType: 'message',
        itemData: JSON.stringify({ role: 'assistant' }),
        ingestedAt: 2,
      });
      insertIngestItem(sqlite, {
        itemId: 'part/msg_assistant/prt_001',
        itemType: 'part',
        itemData: '{}',
        itemDataR2Key: 'unclassified-oversized',
        ingestedAt: 3,
      });
      const r2 = createR2Mock({
        headSizes: new Map([['unclassified-oversized', 2 * 1024 * 1024]]),
      });
      await expect(readLatestAssistantResult(asDrizzleDb(sqlite), r2.bucket)).resolves.toEqual({
        kind: 'unavailable',
      });
      expect(r2.getCalls).not.toContain('unclassified-oversized');
    } finally {
      sqlite.close();
    }
  });
});

describe('personal diff verification cache', () => {
  it('caches one inline reference with a finite TTL, size bound, and epoch invalidation', () => {
    let now = 1_000;
    const cache = new PersonalDiffVerificationCache(() => now);
    const ref = { item_data: '[]', item_data_r2_key: null };
    cache.setVerifiedInline(ref.item_data, 10, 'v1', 2, cache.currentEpoch());
    expect(cache.getByteLength(ref, 10, 'v1')).toBe(2);
    expect(cache.getByteLength({ ...ref, item_data: '[1]' }, 10, 'v1')).toBeUndefined();
    expect(cache.getByteLength({ ...ref, item_data_r2_key: 'key' }, 10, 'v1')).toBeUndefined();

    now += PERSONAL_DIFF_VERIFICATION_CACHE_TTL_MS;
    expect(cache.getByteLength(ref, 10, 'v1')).toBeUndefined();

    const epoch = cache.currentEpoch();
    cache.invalidate();
    cache.setVerifiedInline(ref.item_data, 10, 'v1', 2, epoch);
    expect(cache.getByteLength(ref, 10, 'v1')).toBeUndefined();

    cache.setVerifiedInline(
      ref.item_data,
      10,
      'v1',
      PERSONAL_DIFF_VERIFICATION_CACHE_MAX_BYTES + 1,
      cache.currentEpoch()
    );
    expect(cache.getByteLength(ref, 10, 'v1')).toBeUndefined();
  });
});
