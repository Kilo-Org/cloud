import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
}));

import {
  KILO_SDK_HISTORY_CANDIDATE_OVERHEAD_BYTES,
  createKiloSdkHistoryReadBudget,
  readKiloSdkHistoryCandidate,
  readKiloSdkHistoryItem,
  readKiloSdkMessages,
  readKiloSdkSessionItem,
} from './kilo-sdk-materialization';

function r2Body(value: Record<string, unknown>) {
  const data = JSON.stringify(value);
  return {
    size: new TextEncoder().encode(data).byteLength,
    text: vi.fn(async () => data),
    body: new ReadableStream<Uint8Array>(),
  };
}

type FakeQuery = { keys: string[]; terminal: 'all' | 'get' };

interface FakeBuilder {
  from: () => FakeBuilder;
  where: () => FakeBuilder;
  orderBy: () => FakeBuilder;
  limit: () => FakeBuilder;
  all: () => unknown[];
  get: () => unknown;
}

function createFakeDb(respond: (keys: string[], terminal: 'all' | 'get') => unknown) {
  const queries: FakeQuery[] = [];
  const select = (selection: Record<string, unknown>) => {
    const keys = Object.keys(selection);
    const builder: FakeBuilder = {
      from: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: () => builder,
      all: () => {
        queries.push({ keys, terminal: 'all' });
        return respond(keys, 'all') as unknown[];
      },
      get: () => {
        queries.push({ keys, terminal: 'get' });
        return respond(keys, 'get');
      },
    };
    return builder;
  };
  return {
    db: { select } as unknown as Parameters<typeof readKiloSdkMessages>[0],
    queries,
  };
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function pointReads(queries: FakeQuery[]): FakeQuery[] {
  return queries.filter(
    query =>
      query.terminal === 'get' &&
      query.keys.length === 2 &&
      query.keys.includes('item_data') &&
      query.keys.includes('item_data_r2_key')
  );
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
    const bucket = { get } as unknown as R2Bucket;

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
    expect(get).toHaveBeenNthCalledWith(1, 'snapshot-old');
    expect(get).toHaveBeenNthCalledWith(2, 'snapshot-new');
  });

  it('fails deliberately after one unresolved R2 snapshot attempt', async () => {
    const resolveCurrent = vi.fn(() => ({ item_data: '{}', item_data_r2_key: 'snapshot-new' }));
    const get = vi.fn(async () => null);
    const bucket = { get } as unknown as R2Bucket;

    await expect(
      readKiloSdkSessionItem(
        { item_data: '{}', item_data_r2_key: 'snapshot-old' },
        resolveCurrent,
        bucket,
        4096
      )
    ).resolves.toEqual({ kind: 'retryable_failure' });
    expect(resolveCurrent).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenNthCalledWith(1, 'snapshot-old');
    expect(get).toHaveBeenNthCalledWith(2, 'snapshot-new');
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

  it('rejects an oversized R2-backed part by cancelling its body without reading it', async () => {
    const cancel = vi.fn(async () => undefined);
    const text = vi.fn(async () => 'must not be read');
    const get = vi.fn(async () => ({
      size: 33,
      text,
      body: { cancel },
    }));
    const bucket = { get } as unknown as R2Bucket;

    await expect(
      readKiloSdkHistoryItem(
        { item_data: '{}', item_data_r2_key: 'large-part' },
        bucket,
        createKiloSdkHistoryReadBudget(32),
        'page_parts'
      )
    ).resolves.toEqual({ kind: 'intrinsically_too_large' });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith('large-part');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(text).not.toHaveBeenCalled();
  });

  it('re-reads a replaced R2-backed message once instead of returning empty data', async () => {
    const replacement = { id: 'msg_new', time: { created: 100 } };
    const resolveItem = vi
      .fn<(_rowId: number) => { item_data: string; item_data_r2_key: string }>()
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'missing-old' })
      .mockReturnValueOnce({ item_data: '{}', item_data_r2_key: 'current-new' });
    const get = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(r2Body(replacement));
    const bucket = { get } as unknown as R2Bucket;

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
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(1, 'missing-old');
    expect(get).toHaveBeenNthCalledWith(2, 'current-new');
  });

  it('returns a retryable failure when an R2-backed part still has no materialized object', async () => {
    const resolveItem = vi.fn(() => ({ item_data: '{}', item_data_r2_key: 'missing-part' }));
    const get = vi.fn(async () => null);
    const bucket = { get } as unknown as R2Bucket;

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
  });

  it('measures inline UTF-8 byte lengths without allocating encoded buffers', async () => {
    const inlineData = JSON.stringify({ text: 'é😀' });
    const r2Data = JSON.stringify({ ok: 'plain' });
    const r2Object = {
      size: byteLength(r2Data),
      text: vi.fn(async () => r2Data),
      body: { cancel: vi.fn(async () => undefined) },
    };
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');

    try {
      await expect(
        readKiloSdkHistoryItem(
          { item_data: inlineData, item_data_r2_key: null },
          {} as R2Bucket,
          createKiloSdkHistoryReadBudget(4096),
          'message_scan'
        )
      ).resolves.toEqual({ kind: 'value', value: { text: 'é😀' } });
      await expect(
        readKiloSdkHistoryItem(
          { item_data: '', item_data_r2_key: 'key' },
          { get: vi.fn(async () => r2Object) } as unknown as R2Bucket,
          createKiloSdkHistoryReadBudget(4096),
          'message_scan'
        )
      ).resolves.toEqual({ kind: 'value', value: { ok: 'plain' } });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('matches TextEncoder byte lengths for ASCII, multi-byte, and unpaired surrogate text', async () => {
    for (const sample of [
      'plain ascii',
      'café',
      '😀 surrogate pair',
      'lone \uD800 high surrogate',
      'lone \uDC00 low surrogate',
    ]) {
      const data = `{"title":"${sample}"}`;
      await expect(
        readKiloSdkSessionItem(
          { item_data: data, item_data_r2_key: null },
          () => undefined,
          {} as R2Bucket,
          4096
        )
      ).resolves.toEqual({
        kind: 'value',
        info: { title: sample },
        byteLength: byteLength(data),
      });
    }
  });

  it('enumerates messages and hydrates parts from batch page queries without point reads', async () => {
    const message = { id: 'msg_1', time: { created: 1 } };
    const messageData = JSON.stringify(message);
    const part = { id: 'prt_1', messageID: 'msg_1', sessionID: 'ses_1', type: 'text', text: 'hi' };
    const partData = JSON.stringify(part);
    const messageRow = {
      id: 1,
      item_id: 'message/msg_1',
      item_data_r2_key: null,
      inline_byte_length: byteLength(messageData),
      batched_item_data: messageData,
    };
    const partRow = {
      id: 2,
      item_id: 'part/msg_1/prt_1',
      ingested_at: 1,
      item_data_r2_key: null,
      inline_byte_length: byteLength(partData),
      batched_item_data: partData,
    };

    const run = async (params: { limit?: number; before?: string }) => {
      let partPages = 0;
      const { db, queries } = createFakeDb((keys, terminal) => {
        if (keys.includes('batched_item_data') && keys.includes('ingested_at')) {
          partPages += 1;
          return partPages === 1 ? [partRow] : [];
        }
        if (keys.includes('batched_item_data')) return [messageRow];
        if (terminal === 'get') return undefined;
        return [];
      });
      const result = await readKiloSdkMessages(db, {} as R2Bucket, params);
      expect(result).toEqual({
        messages: [{ info: message, parts: [part] }],
        nextCursor: null,
        omittedItemCount: 0,
      });
      expect(pointReads(queries)).toHaveLength(0);
      expect(queries.filter(query => query.keys.includes('batched_item_data'))).toHaveLength(3);
    };

    await run({ limit: 1 });
    await run({});
  });

  it('falls back to one point read for oversized inline rows within budget but not beyond it', async () => {
    const message = { id: 'msg_big', time: { created: 1 }, pad: 'x'.repeat(70_000) };
    const messageData = JSON.stringify(message);
    const messageRow = {
      id: 1,
      item_id: 'message/msg_big',
      item_data_r2_key: null,
      inline_byte_length: byteLength(messageData),
      batched_item_data: null,
    };
    const fallback = createFakeDb((keys, terminal) => {
      if (keys.includes('batched_item_data') && keys.includes('ingested_at')) return [];
      if (keys.includes('batched_item_data')) return [messageRow];
      if (terminal === 'get' && keys.includes('item_data')) {
        return { item_data: messageData, item_data_r2_key: null };
      }
      return undefined;
    });
    await expect(readKiloSdkMessages(fallback.db, {} as R2Bucket, { limit: 1 })).resolves.toEqual({
      messages: [{ info: message, parts: [] }],
      nextCursor: null,
      omittedItemCount: 0,
    });
    expect(pointReads(fallback.queries)).toHaveLength(1);

    const tooLarge = createFakeDb((keys, terminal) => {
      if (keys.includes('batched_item_data') && keys.includes('ingested_at')) return [];
      if (keys.includes('batched_item_data')) {
        return [
          {
            id: 1,
            item_id: 'message/msg_huge',
            item_data_r2_key: null,
            inline_byte_length: 9 * 1024 * 1024,
            batched_item_data: null,
          },
        ];
      }
      if (terminal === 'get' && keys.includes('item_data')) {
        throw new Error('point read must not run for an over-budget inline item');
      }
      return terminal === 'get' ? undefined : [];
    });
    await expect(readKiloSdkMessages(tooLarge.db, {} as R2Bucket, { limit: 1 })).resolves.toEqual({
      messages: [],
      nextCursor: null,
      omittedItemCount: 1,
    });
    expect(pointReads(tooLarge.queries)).toHaveLength(0);
  });
});
