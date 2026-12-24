import { describe, expect, it } from 'vitest';
import { readHistoryExport } from './history-hydration.js';

const encoder = new TextEncoder();

/** An export that sends one message per chunk and counts what the reader pulled. */
function exportOf(messageCount: number) {
  let pulled = 0;
  const chunks = [
    '{"info":{"id":"ses_1"},"messages":[',
    ...Array.from({ length: messageCount }, (_, id) => `${id === 0 ? '' : ','}{"id":${id}}`),
    ']}',
  ];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[pulled];
        if (chunk === undefined) return controller.close();
        pulled += 1;
        controller.enqueue(encoder.encode(chunk));
      },
    },
    { highWaterMark: 0 }
  );
  return { body, pulled: () => pulled };
}

async function read(messageCount: number, limits: { bytes: number; items: number }) {
  const source = exportOf(messageCount);
  const messages: unknown[] = [];
  const truncated = await readHistoryExport(
    source.body,
    (kind, value) => {
      if (kind === 'message') messages.push(value);
    },
    () => {},
    limits
  );
  return { truncated, messages, pulled: source.pulled() };
}

describe('readHistoryExport limits', () => {
  it('reads an export within its limits to the end', async () => {
    const result = await read(3, { bytes: 1024, items: 10 });
    expect(result).toMatchObject({ truncated: false, messages: [{ id: 0 }, { id: 1 }, { id: 2 }] });
  });

  it('stops at the item limit without reading the rest', async () => {
    // The session info counts as the first item.
    const result = await read(1000, { bytes: 1024 * 1024, items: 5 });
    expect(result).toMatchObject({ truncated: true, pulled: 5 });
    expect(result.messages).toHaveLength(4);
  });

  it('stops at the byte limit without reading the rest', async () => {
    const result = await read(1000, { bytes: 100, items: 1000 });
    expect(result.truncated).toBe(true);
    expect(result.pulled).toBeLessThan(20);
  });
});
