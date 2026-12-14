import { describe, expect, it } from 'vitest';
import { readCapped } from './read-capped';

function fragmented(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream);
}

describe('readCapped', () => {
  it('joins fragmented chunks and skips empty ones', async () => {
    const bytes = await readCapped(
      fragmented([
        new Uint8Array([1]),
        new Uint8Array([]),
        new Uint8Array([2, 3]),
        new Uint8Array([]),
        new Uint8Array([4]),
      ]),
      16
    );
    expect([...bytes]).toEqual([1, 2, 3, 4]);
  });

  it('throws once fragmented chunks pass the byte cap', async () => {
    const chunks = Array.from({ length: 64 }, () => new Uint8Array([1]));
    await expect(readCapped(fragmented(chunks), 16)).rejects.toThrow('exceeds 16 bytes');
  });

  it('releases the reader after an over-cap body', async () => {
    const response = fragmented([new Uint8Array([1, 2, 3, 4, 5])]);
    await expect(readCapped(response, 2)).rejects.toThrow();
    expect(response.body?.locked).toBe(false);
  });
});
