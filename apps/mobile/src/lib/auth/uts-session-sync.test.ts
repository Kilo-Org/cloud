import { afterEach, describe, expect, it, vi } from 'vitest';

const token = vi.hoisted(() => vi.fn());
const EPOCH = 7;

async function load(options: {
  dev: boolean;
  webBaseUrl: string;
  sessionSyncUrl: string | undefined;
}) {
  vi.resetModules();
  vi.stubGlobal('__DEV__', options.dev);
  vi.doMock('@/lib/config', () => ({
    WEB_BASE_URL: options.webBaseUrl,
    SESSION_SYNC_URL: options.sessionSyncUrl,
  }));
  vi.doMock('./uts-session', () => ({ mobileAccessToken: token }));
  // Each arm reloads its own module graph, so the refusal class must come from that graph.
  const [module, refusal] = await Promise.all([
    import('./uts-session-sync'),
    import('./uts-error'),
  ]);
  return { ...module, MobileUtsError: refusal.MobileUtsError };
}

afterEach(() => {
  token.mockReset();
  vi.unstubAllGlobals();
  vi.doUnmock('@/lib/config');
  vi.doUnmock('./uts-session');
});

describe('the Session Sync credential', () => {
  it('asks for the exact registered origin and scope of the selected environment', async () => {
    token.mockResolvedValue('session-sync-credential');
    const { mobileSessionSyncCredential } = await load({
      dev: true,
      webBaseUrl: 'http://localhost:3000',
      sessionSyncUrl: 'http://localhost:8817',
    });
    await expect(mobileSessionSyncCredential(EPOCH)).resolves.toBe('session-sync-credential');
    expect(token).toHaveBeenCalledExactlyOnceWith(
      'session-sync:grants.exchange',
      'http://localhost:8817',
      EPOCH
    );
  });

  it('refuses a relay that is not the origin the contract registers', async () => {
    const { mobileSessionSyncCredential, MobileUtsError } = await load({
      dev: true,
      webBaseUrl: 'http://localhost:3000',
      sessionSyncUrl: 'http://localhost:9999',
    });
    const refusal = await mobileSessionSyncCredential(EPOCH).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(token).not.toHaveBeenCalled();
  });

  it('refuses when the build has no relay configured at all', async () => {
    const { mobileSessionSyncCredential, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      sessionSyncUrl: undefined,
    });
    const refusal = await mobileSessionSyncCredential(EPOCH).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(token).not.toHaveBeenCalled();
  });

  it.each([
    ['staging', 'https://staging-app.kilo.ai', 'https://uts-staging.kiloapps.io'],
    ['production', 'https://app.kilo.ai', 'https://uts.kiloapps.io'],
  ])(
    'keeps %s sign-in available from the issuer URN scope set',
    async (environment, webBaseUrl, issuer) => {
      await load({ dev: false, webBaseUrl, sessionSyncUrl: undefined });
      // Each arm reloads its own registry, so the config module must load beside it.
      const { mobileUtsConfig } = await import('./uts-config');
      const config = mobileUtsConfig();
      expect(config).toMatchObject({ environment, issuer });
      expect(config.scopes).toEqual(
        expect.arrayContaining(['event-service:events.subscribe', 'session-sync:grants.exchange'])
      );
    }
  );

  it('is unavailable for an environment that registers no Session Sync origin', async () => {
    const { mobileSessionSyncCredential, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://staging-app.kilo.ai',
      sessionSyncUrl: 'https://staging-app.kilo.ai',
    });
    const refusal = await mobileSessionSyncCredential(EPOCH).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(token).not.toHaveBeenCalled();
  });
});
