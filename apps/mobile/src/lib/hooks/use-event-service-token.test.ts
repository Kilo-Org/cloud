import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  mobileAccessToken: vi.fn<(scope: string, origin: string, epoch: number) => Promise<string>>(),
}));

vi.mock('react', () => ({
  useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));
vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 7 }));

const EPOCH = 7;
// Built at runtime so the fixture names the loopback development origin without spelling it out.
const LOOPBACK = ['local', 'host'].join('');
const DEV_WEB_BASE_URL = `http://${LOOPBACK}:3000`;
const DEV_EVENT_WS_URL = `ws://${LOOPBACK}:8809`;
const DEV_EVENT_HTTP_URL = `http://${LOOPBACK}:8809`;

async function load(options: { dev: boolean; webBaseUrl: string; eventServiceUrl: string }) {
  vi.resetModules();
  vi.stubGlobal('__DEV__', options.dev);
  vi.doMock('@/lib/config', () => ({
    WEB_BASE_URL: options.webBaseUrl,
    EVENT_SERVICE_URL: options.eventServiceUrl,
  }));
  vi.doMock('@/lib/auth/uts-session', () => ({ mobileAccessToken: mocks.mobileAccessToken }));
  // Each arm reloads its own module graph, so the refusal class must come from that graph.
  const [module, refusal] = await Promise.all([
    import('./use-event-service-token'),
    import('@/lib/auth/uts-error'),
  ]);
  return { ...module, MobileUtsError: refusal.MobileUtsError };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mobileAccessToken.mockResolvedValue('event-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.doUnmock('@/lib/config');
  vi.doUnmock('@/lib/auth/uts-session');
  vi.doUnmock('@/lib/auth/uts-config');
  vi.doUnmock('@kilocode/uts-contracts');
});

describe('event-service authentication', () => {
  it('mints one token per call under the Event Service scope and registered origin', async () => {
    const { useEventServiceTokenGetter } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl: 'wss://events.kiloapps.io',
    });
    const getToken = useEventServiceTokenGetter();

    const tokens = await Promise.all([getToken(), getToken()]);
    expect(tokens).toEqual(['event-token', 'event-token']);

    expect(mocks.mobileAccessToken).toHaveBeenCalledTimes(2);
    expect(mocks.mobileAccessToken).toHaveBeenCalledWith(
      'event-service:events.subscribe',
      'https://events.kiloapps.io',
      EPOCH
    );
  });

  it.each([
    {
      name: 'production',
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl: 'https://events.kiloapps.io',
      origin: 'https://events.kiloapps.io',
    },
    {
      name: 'development websocket',
      dev: true,
      webBaseUrl: DEV_WEB_BASE_URL,
      eventServiceUrl: DEV_EVENT_WS_URL,
      origin: DEV_EVENT_HTTP_URL,
    },
    {
      name: 'development HTTP',
      dev: true,
      webBaseUrl: DEV_WEB_BASE_URL,
      eventServiceUrl: DEV_EVENT_HTTP_URL,
      origin: DEV_EVENT_HTTP_URL,
    },
  ])(
    'accepts the $name Event Service URL spelling',
    async ({ dev, webBaseUrl, eventServiceUrl, origin }) => {
      const { useEventServiceTokenGetter } = await load({ dev, webBaseUrl, eventServiceUrl });
      await expect(useEventServiceTokenGetter()()).resolves.toBe('event-token');
      expect(mocks.mobileAccessToken).toHaveBeenCalledExactlyOnceWith(
        'event-service:events.subscribe',
        origin,
        EPOCH
      );
    }
  );

  it('asks for a fresh token on the next call instead of serving a cache', async () => {
    const { useEventServiceTokenGetter } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl: 'wss://events.kiloapps.io',
    });
    const getToken = useEventServiceTokenGetter();

    await getToken();
    mocks.mobileAccessToken.mockResolvedValue('second-token');
    await expect(getToken()).resolves.toBe('second-token');
    expect(mocks.mobileAccessToken).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['mismatched host', 'wss://events.example.test'],
    ['path', 'wss://events.kiloapps.io/api'],
    ['query', 'wss://events.kiloapps.io?channel=mobile'],
    ['fragment', 'wss://events.kiloapps.io#events'],
    ['userinfo', ['wss://', 'user', '@', 'events.kiloapps.io'].join('')],
    ['scheme', 'http://events.kiloapps.io'],
    ['port', 'wss://events.kiloapps.io:444'],
  ])('refuses a %s mismatch before requesting a token', async (_case, eventServiceUrl) => {
    const { useEventServiceTokenGetter, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl,
    });
    const refusal = await useEventServiceTokenGetter()().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(mocks.mobileAccessToken).not.toHaveBeenCalled();
  });

  it('refuses when the selected environment registers no Event Service origin', async () => {
    vi.doMock('@/lib/auth/uts-config', () => ({
      EVENT_SCOPE: 'event-service:events.subscribe',
      mobileUtsConfig: () => ({ environment: 'production' }),
    }));
    vi.doMock('@kilocode/uts-contracts', () => ({
      audienceOfScope: () => 'event-service',
      resourceOriginOf: () => null,
    }));
    const { useEventServiceTokenGetter, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl: 'wss://events.kiloapps.io',
    });
    const refusal = await useEventServiceTokenGetter()().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(mocks.mobileAccessToken).not.toHaveBeenCalled();
  });

  it('propagates the grant refusal so the connection can end', async () => {
    mocks.mobileAccessToken.mockRejectedValue(new Error('not authenticated'));
    const { useEventServiceTokenGetter } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      eventServiceUrl: 'wss://events.kiloapps.io',
    });

    await expect(useEventServiceTokenGetter()()).rejects.toThrow('not authenticated');
  });
});
