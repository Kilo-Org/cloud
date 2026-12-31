import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mobileAccessToken: vi.fn<(scope: string, origin: string, epoch: number) => Promise<string>>(),
  eventServiceUrl: { value: 'wss://events.kiloapps.io' },
  environment: { value: 'production' as 'production' | 'development' },
}));

vi.mock('react', () => ({
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('@/lib/config', () => ({
  get EVENT_SERVICE_URL() {
    return mocks.eventServiceUrl.value;
  },
}));
vi.mock('@/lib/auth/uts-config', () => ({
  EVENT_SCOPE: 'event-service:events.subscribe',
  mobileUtsConfig: () => ({ environment: mocks.environment.value }),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 7 }));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: mocks.mobileAccessToken }));

const { useEventServiceTokenGetter } = await import('./use-event-service-token');

describe('event-service authentication', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventServiceUrl.value = 'wss://events.kiloapps.io';
    mocks.environment.value = 'production';
    mocks.mobileAccessToken.mockResolvedValue('event-token');
  });

  it('mints one token per call for the Event Service scope and canonical origin', async () => {
    const getToken = useEventServiceTokenGetter();

    await expect(Promise.all([getToken(), getToken()])).resolves.toEqual([
      'event-token',
      'event-token',
    ]);

    expect(mocks.mobileAccessToken).toHaveBeenCalledTimes(2);
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.kiloapps.io',
      7
    );
  });

  it('drops the path from a path-bearing registered URL to mint the canonical origin', async () => {
    mocks.eventServiceUrl.value = 'wss://events.kiloapps.io/api/events';
    const getToken = useEventServiceTokenGetter();

    await expect(getToken()).resolves.toBe('event-token');
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.kiloapps.io',
      7
    );
  });

  it('accepts an https: Event Service URL for the registered origin', async () => {
    mocks.eventServiceUrl.value = 'https://events.kiloapps.io/api/events';
    const getToken = useEventServiceTokenGetter();

    await expect(getToken()).resolves.toBe('event-token');
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.kiloapps.io',
      7
    );
  });

  it('refuses a mismatched host without requesting a token', async () => {
    mocks.eventServiceUrl.value = 'wss://events.example.com';
    const getToken = useEventServiceTokenGetter();

    await expect(getToken()).rejects.toMatchObject({ code: 'resource_not_available' });
    expect(mocks.mobileAccessToken).not.toHaveBeenCalled();
  });

  it('refuses a scheme that does not match the registered origin', async () => {
    mocks.eventServiceUrl.value = 'ws://events.kiloapps.io';
    const getToken = useEventServiceTokenGetter();

    await expect(getToken()).rejects.toMatchObject({ code: 'resource_not_available' });
    expect(mocks.mobileAccessToken).not.toHaveBeenCalled();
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
});
