import { describe, expect, it } from 'vitest';
import { readBoundedResponseText } from './bounded-response';

describe('readBoundedResponseText', () => {
  it('reads a body up to the limit, joining characters split across chunks', async () => {
    const bytes = new TextEncoder().encode('a€b');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, 2));
        controller.enqueue(bytes.slice(2));
        controller.close();
      },
    });
    await expect(readBoundedResponseText(new Response(stream), bytes.length)).resolves.toBe('a€b');
  });

  it('stops reading and cancels a body that exceeds the limit', async () => {
    let pulls = 0;
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(10));
        },
        cancel() {
          canceled = true;
        },
      },
      { highWaterMark: 0 }
    );
    await expect(readBoundedResponseText(new Response(stream), 25)).resolves.toBeNull();
    expect(pulls).toBe(3);
    expect(canceled).toBe(true);
  });

  it('counts UTF-8 bytes when the runtime exposes no body stream', async () => {
    const withoutStream = () => {
      const response = new Response('€€');
      Object.defineProperty(response, 'body', { value: null });
      return response;
    };
    await expect(readBoundedResponseText(withoutStream(), 6)).resolves.toBe('€€');
    await expect(readBoundedResponseText(withoutStream(), 5)).resolves.toBeNull();
  });

  it('refuses a declared length above the limit without reading', async () => {
    const response = new Response('small', { headers: { 'content-length': '1000' } });
    await expect(readBoundedResponseText(response, 100)).resolves.toBeNull();
  });
});
