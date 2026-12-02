import { afterEach, describe, expect, it, vi } from 'vitest';

const token = vi.hoisted(() => vi.fn());
const EPOCH = 5;

async function load(options: { dev: boolean; webBaseUrl: string; sessionIngestWsUrl: string }) {
  vi.resetModules();
  vi.stubGlobal('__DEV__', options.dev);
  vi.doMock('@/lib/config', () => ({
    WEB_BASE_URL: options.webBaseUrl,
    SESSION_INGEST_WS_URL: options.sessionIngestWsUrl,
  }));
  vi.doMock('./uts-session', () => ({ mobileAccessToken: token }));
  // Each arm reloads its own module graph, so the refusal class must come from that graph.
  const [module, refusal] = await Promise.all([
    import('./uts-session-ingest'),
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

describe('the Session Ingest diff credential', () => {
  it('asks for the diff scope on the registered origin of the selected environment', async () => {
    token.mockResolvedValue('diff-credential');
    const { mobileSessionIngestDiffCredential } = await load({
      dev: true,
      webBaseUrl: 'http://localhost:3000',
      sessionIngestWsUrl: 'ws://localhost:8821',
    });
    await expect(mobileSessionIngestDiffCredential(EPOCH)).resolves.toEqual({
      origin: 'http://localhost:8821',
      token: 'diff-credential',
    });
    expect(token).toHaveBeenCalledExactlyOnceWith(
      'session-ingest:sessions.diff',
      'http://localhost:8821',
      EPOCH
    );
  });

  it('names the production ingest origin over http, not the websocket base', async () => {
    token.mockResolvedValue('diff-credential');
    const { mobileSessionIngestDiffCredential } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      sessionIngestWsUrl: 'wss://ingest.kilosessions.ai',
    });
    await expect(mobileSessionIngestDiffCredential(EPOCH)).resolves.toEqual({
      origin: 'https://ingest.kilosessions.ai',
      token: 'diff-credential',
    });
  });

  it('refuses an ingest origin the contract does not register', async () => {
    const { mobileSessionIngestDiffCredential, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://app.kilo.ai',
      sessionIngestWsUrl: 'wss://ingest.example.invalid',
    });
    const refusal = await mobileSessionIngestDiffCredential(EPOCH).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(token).not.toHaveBeenCalled();
  });

  it('refuses an environment that registers no Session Ingest origin', async () => {
    const { mobileSessionIngestDiffCredential, MobileUtsError } = await load({
      dev: false,
      webBaseUrl: 'https://staging-app.kilo.ai',
      sessionIngestWsUrl: 'wss://ingest.kilosessions.ai',
    });
    const refusal = await mobileSessionIngestDiffCredential(EPOCH).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MobileUtsError);
    expect((refusal as InstanceType<typeof MobileUtsError>).code).toBe('resource_not_available');
    expect(token).not.toHaveBeenCalled();
  });
});
