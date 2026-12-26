import { describe, expect, it } from 'vitest';
import { readBoundedBody } from './read-bounded-body.js';

describe('readBoundedBody', () => {
  it('rejects an over-limit cloned request body without waiting for its sibling branch', async () => {
    const request = new Request('https://worker.test/trpc/start', {
      method: 'POST',
      body: 'x'.repeat(64),
    });
    const clone = request.clone();

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        readBoundedBody(clone, 16),
        new Promise<'timeout'>(resolve => {
          timer = setTimeout(() => resolve('timeout'), 1_000);
        }),
      ]);
      expect(result).toBeNull();
      // The original body stays unconsumed, matching the middleware's 400 path.
      expect(request.bodyUsed).toBe(false);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });
});
