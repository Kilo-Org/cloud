import { describe, expect, it } from 'vitest';
import { vercelExchange, VERCEL_EXCHANGE_MAX_BYTES } from '../src/vercel/index';

describe('vercelExchange response bound', () => {
  it('refuses an oversized 2xx body instead of buffering it whole', async () => {
    expect(VERCEL_EXCHANGE_MAX_BYTES).toBe(32 * 1024);
    const exchange = vercelExchange(
      async () =>
        new Response(JSON.stringify({ token: 'x'.repeat(32 * 1024 + 1) }), {
          status: 200,
        })
    );
    const answer = await exchange('base-token', 'audience', new AbortController().signal);
    expect(answer.kind).toBe('failed');
  });

  it('accepts a small token answer', async () => {
    const exchange = vercelExchange(
      async () => new Response(JSON.stringify({ token: 'tok' }), { status: 200 })
    );
    await expect(exchange('base-token', 'audience', new AbortController().signal)).resolves.toEqual(
      {
        kind: 'token',
        token: 'tok',
      }
    );
  });
});
