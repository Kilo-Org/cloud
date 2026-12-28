import { SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';

it('keeps a shared cold mint alive after the caller aborts and returns', async () => {
  const first = await SELF.fetch('https://egress.test/start');
  expect(await first.json()).toEqual({
    rejected: true,
    sameReason: true,
    mintCount: 1,
    transportCalls: 0,
    waitUntilCalls: 1,
  });

  const second = await SELF.fetch('https://egress.test/next');
  expect(await second.json()).toEqual({
    status: 200,
    mintCount: 1,
    transportCalls: 1,
    authHeader: 'Bearer token-1',
  });
});
