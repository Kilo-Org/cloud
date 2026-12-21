import { afterEach, describe, expect, it, vi } from 'vitest';
import { factoryDevOrigin, liveFactoryRepositories } from './factory-dev-inventory';

const origin = 'https://example.test';
const installation = { id: '1001', login: 'Example-Alpha', access: 'all', repositories: null };

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('liveFactoryRepositories', () => {
  it('clears its request timeout once a fast response body has been read', async () => {
    vi.spyOn(factoryDevOrigin, 'parse').mockReturnValue(origin);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        installation_id: 1001,
        account: { login: 'Example-Alpha' },
        suspended_at: null,
        repositories: [
          { id: 101, full_name: 'Example-Alpha/First', archived: false, disabled: false },
        ],
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');

    await expect(liveFactoryRepositories(origin, installation)).resolves.toEqual([
      { id: 101, full_name: 'Example-Alpha/First', archived: false, disabled: false },
    ]);
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/app/installations/1001/repositories`, {
      redirect: 'manual',
      signal: expect.any(AbortSignal),
    });
    // Assert on the fetch timeout's own timer id: `readBoundedStream` also calls
    // `clearTimeout(undefined)`, which would satisfy a bare `toHaveBeenCalled()`.
    const timerId = setTimeoutSpy.mock.results[0]?.value;
    expect(timerId).toBeDefined();
    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerId);
  });
});
