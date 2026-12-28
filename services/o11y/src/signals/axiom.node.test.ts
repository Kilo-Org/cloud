import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAxiomClient, MAX_AXIOM_RESPONSE_BYTES } from './axiom';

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
});
