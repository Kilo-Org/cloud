import { describe, expect, it, vi } from 'vitest';
import { hydrateSessionHistory, readHistoryExport } from './history-hydration.js';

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
    // The sixth chunk proves that another item exists.
    expect(result).toMatchObject({ truncated: true, pulled: 6 });
    expect(result.messages).toHaveLength(4);
  });

  it('reads an export of exactly the item limit as complete', async () => {
    const result = await read(4, { bytes: 1024, items: 5 });
    expect(result.truncated).toBe(false);
    expect(result.messages).toHaveLength(4);
  });

  it('stops at the byte limit without reading the rest', async () => {
    const result = await read(1000, { bytes: 100, items: 1000 });
    expect(result.truncated).toBe(true);
    expect(result.pulled).toBeLessThan(20);
  });
});

describe('hydrateSessionHistory', () => {
  it('fails a child import whose export is cut before it names the session', async () => {
    const put = vi.fn();
    const run = vi.fn();
    // One chunk past the byte limit, so nothing of it is read.
    const body = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(new Uint8Array(64 * 1024 * 1024 + 1)),
    });
    const input = {
      db: { delete: () => ({ where: () => ({ run }) }) },
      storage: { kv: { get: () => undefined, put } },
      ingest: { fetch: async () => new Response(body) },
      sessionId: 'workspace_1',
      kiloSessionId: 'ses_child',
      rootKiloSessionId: 'ses_root',
      userId: 'usr_1',
      isCurrent: () => true,
      broadcast: vi.fn(),
    } as unknown as Parameters<typeof hydrateSessionHistory>[0];

    await expect(hydrateSessionHistory(input)).rejects.toThrow('identity mismatch');
    expect(put).not.toHaveBeenCalled();
  });
});
