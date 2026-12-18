import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import type { User } from '@kilocode/db/schema';
import { MARKETPLACE_CATALOG_URLS } from '@/lib/marketplace/catalog';
import { rootRouter } from './root-router';

const createCaller = createCallerFactory(rootRouter);
const fetchMock = jest.fn();
const originalFetch = global.fetch;

function createMarketplaceCaller() {
  return createCaller({ user: { id: 'marketplace-user' } as User });
}

describe('marketplaceRouter', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it.each([
    ['agents', 'agents'],
    ['mcps', 'mcps'],
    ['modes', 'modes'],
    ['plugins', 'plugins'],
    ['skills', 'skills'],
  ] as const)(
    'reads the %s catalog from its allowlisted GitHub URL with a bounded timeout',
    async (kind, procedure) => {
      const yaml = `items:\n  - id: ${kind}-one\n    name: Example ${kind}\n`;
      fetchMock.mockResolvedValueOnce(new Response(yaml, { status: 200 }));

      const result = await createMarketplaceCaller().marketplace[procedure]();

      expect(result).toEqual({
        items: [{ id: `${kind}-one`, name: `Example ${kind}` }],
        yaml,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe(MARKETPLACE_CATALOG_URLS[kind]);
      expect(url).toBe(
        `https://raw.githubusercontent.com/Kilo-Org/kilo-marketplace/main/${kind}/marketplace.yaml`
      );
      expect(init).toMatchObject({ signal: expect.any(AbortSignal) });
    }
  );

  it('rejects with BAD_GATEWAY when the upstream responds with a non-OK status', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('not found', { status: 404, statusText: 'Not Found' })
    );

    await expect(createMarketplaceCaller().marketplace.agents()).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
  });

  it.each([
    ['malformed YAML', 'items: [unterminated'],
    ['an unexpected shape', 'items: not-a-list'],
  ])('rejects with BAD_GATEWAY on %s', async (_label, yaml) => {
    fetchMock.mockResolvedValueOnce(new Response(yaml, { status: 200 }));

    await expect(createMarketplaceCaller().marketplace.modes()).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
  });

  it('rejects with BAD_GATEWAY when the upstream fetch fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(createMarketplaceCaller().marketplace.plugins()).rejects.toMatchObject({
      code: 'BAD_GATEWAY',
    });
  });
});
