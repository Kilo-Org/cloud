import { SELF } from 'cloudflare:test';
import { expect, it } from 'vitest';

it('keeps a shared cold mint alive after the caller aborts and returns', async () => {
  const first = await SELF.fetch('https://egress.test/start');
  expect(await first.text()).toBe('aborted');

  const second = await SELF.fetch('https://egress.test/next');
  expect(await second.text()).toBe('1:{}');
});
