import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createAxiomClient, type AxiomQuery, MAX_AXIOM_RESPONSE_BYTES } from './axiom';

const query = {
  apl: "['vercel'] | take 1",
  startMs: 0,
  endMs: 60_000,
  rowSchema: z.object({ route: z.string() }),
  maxRows: 10,
};

/** A 200 response whose body streams `totalBytes` of padding inside a JSON string. */
function streamingResponse(totalBytes: number): Response {
  const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === 0) controller.enqueue(new TextEncoder().encode('{"pad":"'));
      if (sent >= totalBytes) {
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
        return;
      }
      controller.enqueue(chunk);
      sent += chunk.byteLength;
    },
  });
  return new Response(body, { status: 200 });
}

function trackedColumn<T>(values: T[], onRead: () => void): T[] {
  return new Proxy(values, {
    get(target, property, receiver) {
      if (typeof property === 'string' && /^\d+$/.test(property)) onRead();
      return Reflect.get(target, property, receiver);
    },
  });
}

async function runWithParsedBody<Row>(body: unknown, query: AxiomQuery<Row>) {
  const client = createAxiomClient((async () => new Response('ignored')) as typeof fetch, 'token');
  const parseSpy = vi.spyOn(JSON, 'parse').mockImplementationOnce(() => body);
  try {
    return await client(query);
  } finally {
    parseSpy.mockRestore();
  }
}

describe('createAxiomClient', () => {
  it('stops reading a response past the byte cap and reports it unavailable', async () => {
    const client = createAxiomClient(
      (async () => streamingResponse(MAX_AXIOM_RESPONSE_BYTES + 1024 * 1024)) as typeof fetch,
      'token'
    );
    expect(await client(query)).toEqual({ status: 'unavailable', reason: 'response_too_large' });
  });

  it('returns validated rows from a tabular response within the cap', async () => {
    const client = createAxiomClient(
      (async () =>
        Response.json({
          status: { isPartial: false },
          tables: [{ name: '0', fields: [{ name: 'route' }], columns: [['/a', '/b']] }],
        })) as typeof fetch,
      'token'
    );
    expect(await client(query)).toEqual({
      status: 'ok',
      rows: [{ route: '/a' }, { route: '/b' }],
    });
  });

  it('returns no rows for empty or nullish columns and excludes totals tables', async () => {
    for (const columns of [undefined, null, []]) {
      const result = await runWithParsedBody(
        {
          status: { isPartial: false },
          tables: [
            { name: '_totals', fields: [{ name: 'route' }], columns: [['ignored']] },
            { name: '0', fields: [{ name: 'route' }], columns },
          ],
        },
        query
      );
      expect(result).toEqual({ status: 'ok', rows: [] });
    }
  });

  it.each([
    [
      'non-array column',
      {
        status: { isPartial: false },
        tables: [{ name: '0', fields: [{ name: 'route' }], columns: ['/a'] }],
      },
    ],
    [
      'column count mismatch',
      {
        status: { isPartial: false },
        tables: [{ name: '0', fields: [{ name: 'route' }], columns: [['/a'], ['/b']] }],
      },
    ],
    [
      'ragged columns',
      {
        status: { isPartial: false },
        tables: [
          {
            name: '0',
            fields: [{ name: 'route' }, { name: 'status' }],
            columns: [['/a', '/b'], ['200']],
          },
        ],
      },
    ],
    [
      'malformed totals columns',
      {
        status: { isPartial: false },
        tables: [
          { name: '_totals', fields: [{ name: 'route' }], columns: 'bad' },
          { name: '0', fields: [{ name: 'route' }], columns: [['/a']] },
        ],
      },
    ],
  ])('rejects malformed tabular columns: %s', async (_, body) => {
    expect(await runWithParsedBody(body, query)).toEqual({
      status: 'unavailable',
      reason: 'invalid_response',
    });
  });

  it('reads each cell once and passes cell values by reference', async () => {
    let cellReads = 0;
    const parseSnapshots: number[] = [];
    const meta = { trace: 't1' };
    const rowSchema = z.object({ route: z.string(), meta: z.unknown() });
    const originalSafeParse = rowSchema.safeParse.bind(rowSchema);
    const safeParse = vi.spyOn(rowSchema, 'safeParse').mockImplementation(input => {
      parseSnapshots.push(cellReads);
      return originalSafeParse(input);
    });
    const body = {
      status: { isPartial: false },
      tables: [
        {
          name: '0',
          fields: [{ name: 'route' }, { name: 'meta' }],
          columns: [
            trackedColumn(['/a', '/b'], () => {
              cellReads += 1;
            }),
            trackedColumn([meta, meta], () => {
              cellReads += 1;
            }),
          ],
        },
      ],
    };
    const result = await runWithParsedBody(body, { ...query, rowSchema });
    expect(result).toEqual({
      status: 'ok',
      rows: [
        { route: '/a', meta },
        { route: '/b', meta },
      ],
    });
    if (result.status === 'ok') {
      expect(result.rows[0]?.meta).toBe(meta);
    }
    expect(safeParse).toHaveBeenCalledTimes(2);
    expect(cellReads).toBe(4);
    expect(parseSnapshots).toEqual([2, 4]);
  });

  it('checks maxRows before parsing or materializing rows', async () => {
    let cellReads = 0;
    const rowSchema = z.object({ route: z.string() });
    const safeParse = vi.spyOn(rowSchema, 'safeParse');
    const body = {
      status: { isPartial: false },
      tables: [
        {
          name: '0',
          fields: [{ name: 'route' }],
          columns: [
            trackedColumn(['/a', '/b', '/c'], () => {
              cellReads += 1;
            }),
          ],
        },
      ],
    };
    const result = await runWithParsedBody(body, { ...query, maxRows: 2, rowSchema });
    expect(result).toEqual({ status: 'unavailable', reason: 'row_limit_exceeded' });
    expect(safeParse).not.toHaveBeenCalled();
    expect(cellReads).toBe(0);
  });

  it('parses each row once and stops at the first invalid row', async () => {
    const rowSchema = z.object({ route: z.string() });
    const safeParse = vi.spyOn(rowSchema, 'safeParse');
    const body = {
      status: { isPartial: false },
      tables: [{ name: '0', fields: [{ name: 'route' }], columns: [['/a', 42, '/c']] }],
    };
    const result = await runWithParsedBody(body, { ...query, rowSchema });
    expect(result).toEqual({ status: 'unavailable', reason: 'invalid_response' });
    expect(safeParse).toHaveBeenCalledTimes(2);
  });
});
