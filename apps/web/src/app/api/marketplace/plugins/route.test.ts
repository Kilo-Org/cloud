import * as route from './route';

describe('GET /api/marketplace/plugins', () => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;

  beforeEach(() => {
    console.error = jest.fn();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    jest.restoreAllMocks();
  });

  it('enables force-static ISR caching for the route', () => {
    expect(route.dynamic).toBe('force-static');
    expect(route.revalidate).toBe(3600);
  });

  it('uses the Next.js Data Cache and a bounded timeout for the upstream fetch', async () => {
    const timeoutSignal = new AbortController().signal;
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutSignal);
    const fetchMock = jest.fn().mockResolvedValue(
      new Response('items:\n  - id: example-plugin\n    name: Example Plugin\n', {
        status: 200,
        headers: { 'Content-Type': 'application/x-yaml' },
      })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const response = await route.GET();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://raw.githubusercontent.com/Kilo-Org/kilo-marketplace/main/plugins/marketplace.yaml'
    );
    expect(init).toMatchObject({ next: { revalidate: 3600 }, signal: timeoutSignal });
    expect(timeoutSpy).toHaveBeenCalledWith(10_000);

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('application/x-yaml');
    expect(await response.text()).toBe(
      'items:\n  - id: example-plugin\n    name: Example Plugin\n'
    );
    const cacheControl = response.headers.get('Cache-Control');
    expect(cacheControl).toContain('public');
    expect(cacheControl).toContain('max-age=3600');
    expect(cacheControl).toContain('s-maxage=3600');
    expect(cacheControl).toMatch(/stale-while-revalidate=\d+/);
    expect(Number(cacheControl?.match(/stale-while-revalidate=(\d+)/)?.[1])).toBeGreaterThan(0);
  });

  it('returns an uncached yaml fallback for non-OK upstream responses', async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response('not found', {
        status: 404,
        statusText: 'Not Found',
      })
    ) as unknown as typeof fetch;

    const response = await route.GET();

    expect(response.status).toBe(404);
    expect(response.headers.get('Content-Type')).toBe('application/x-yaml');
    const cacheControl = response.headers.get('Cache-Control');
    expect(cacheControl).toBe('no-store');
    expect(cacheControl).not.toContain('public');
    expect(await response.text()).toBe('items: []\n');
  });

  it.each([
    ['timeout', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ['network error', new TypeError('fetch failed')],
  ])('returns an uncached 500 yaml fallback on upstream %s', async (_label, error) => {
    globalThis.fetch = jest.fn().mockRejectedValue(error) as unknown as typeof fetch;

    const response = await route.GET();

    expect(response.status).toBe(500);
    expect(response.headers.get('Content-Type')).toBe('application/x-yaml');
    const cacheControl = response.headers.get('Cache-Control');
    expect(cacheControl).toBe('no-store');
    expect(cacheControl).not.toContain('public');
    expect(await response.text()).toBe('items: []\n');
  });
});
