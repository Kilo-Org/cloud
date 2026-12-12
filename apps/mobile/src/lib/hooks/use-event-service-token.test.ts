import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mobileAccessToken: vi.fn<(scope: string, origin: string, epoch: number) => Promise<string>>(),
}));

vi.mock('react', () => ({
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('@/lib/config', () => ({ EVENT_SERVICE_URL: 'wss://events.example.com' }));
vi.mock('@/lib/auth/uts-config', () => ({ EVENT_SCOPE: 'event-service:events.subscribe' }));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 7 }));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: mocks.mobileAccessToken }));

const { clearEventServiceTokenCache, useEventServiceTokenGetter } =
  await import('./use-event-service-token');

describe('event-service authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mobileAccessToken.mockResolvedValue('event-token');
  });

  it('mints one token per call under the Event Service scope and HTTP origin', async () => {
    const getToken = useEventServiceTokenGetter();

    await expect(Promise.all([getToken(), getToken()])).resolves.toEqual([
      'event-token',
      'event-token',
    ]);

    expect(mocks.mobileAccessToken).toHaveBeenCalledTimes(2);
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.example.com',
      7
    );
  });

  it('asks for a fresh token on the next call instead of serving a cache', async () => {
    const getToken = useEventServiceTokenGetter();

    await getToken();
    mocks.mobileAccessToken.mockResolvedValue('second-token');
    await expect(getToken()).resolves.toBe('second-token');
    expect(mocks.mobileAccessToken).toHaveBeenCalledTimes(2);
  });

  it('propagates the grant refusal so the connection can end', async () => {
    mocks.mobileAccessToken.mockRejectedValue(new Error('not authenticated'));
    const getToken = useEventServiceTokenGetter();

    await expect(getToken()).rejects.toThrow('not authenticated');
  });

  it('keeps the clear seam a no-op because the grant expires on its own', () => {
    expect(() => {
      clearEventServiceTokenCache();
    }).not.toThrow();
  });
});
