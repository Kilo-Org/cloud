import type { GET as getBrowserSession } from '../app/api/auth/uts/session/route';

describe('session-sync account-erasure destination', () => {
  const original = {
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
    SESSION_SYNC_WORKER_URL: process.env.SESSION_SYNC_WORKER_URL,
  };

  afterEach(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it.each([
    {
      environment: 'production',
      target: 'production',
      expected: 'https://session-sync.kiloapps.io',
    },
    { environment: 'production', target: undefined, expected: 'https://session-sync.kiloapps.io' },
    { environment: 'production', target: 'staging', expected: '' },
    { environment: 'production', target: 'custom-test', expected: '' },
    { environment: 'preview', target: undefined, expected: '' },
    { environment: 'development', target: undefined, expected: '' },
    { environment: undefined, target: undefined, expected: '' },
  ])(
    'resolves deployment $environment/$target without crossing environments',
    ({ environment, target, expected }) => {
      delete process.env.SESSION_SYNC_WORKER_URL;
      if (environment === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = environment;
      if (target === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = target;
      jest.isolateModules(() => {
        const config = jest.requireActual<{ SESSION_SYNC_WORKER_URL: string }>(
          './web-config.server'
        );
        expect(config.SESSION_SYNC_WORKER_URL).toBe(expected);
      });
    }
  );

  it('uses an explicitly configured isolated destination', () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'staging';
    process.env.SESSION_SYNC_WORKER_URL = 'http://127.0.0.1:8817';
    jest.isolateModules(() => {
      const config = jest.requireActual<{ SESSION_SYNC_WORKER_URL: string }>('./web-config.server');
      expect(config.SESSION_SYNC_WORKER_URL).toBe('http://127.0.0.1:8817');
    });
  });
});

describe('PostHog analytics configuration', () => {
  it('exposes the canonical US API base and project ID', () => {
    jest.isolateModules(() => {
      const config = jest.requireActual<{
        POSTHOG_API_BASE: string;
        POSTHOG_PROJECT_ID: string;
      }>('./web-config.server');
      expect(config.POSTHOG_API_BASE).toBe('https://us.posthog.com');
      expect(config.POSTHOG_PROJECT_ID).toBe('141915');
    });
  });
});

describe('NEXTAUTH_SECRET', () => {
  it('loads web configuration without an environment signer and does not hydrate an unscoped cookie', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, UTS_BROWSER_SESSIONS: 'on' };
    delete env.NEXTAUTH_SECRET;
    delete env.KILO_BROWSER_SESSIONS;
    delete env.VERCEL;
    delete env.VERCEL_ENV;
    delete env.VERCEL_TARGET_ENV;
    const replacedEnv = jest.replaceProperty(process, 'env', env);
    const priorRead = globalThis.__kilocodeServerSecretRead;
    globalThis.__kilocodeServerSecretRead = undefined;
    const headers = new Headers({ cookie: 'next-auth.session-token=existing-session' });
    jest.doMock('next/headers', () => ({ headers: async () => headers }));
    try {
      await jest.isolateModulesAsync(async () => {
        expect(() => jest.requireActual('./web-config.server')).not.toThrow();
        const { GET } = jest.requireActual<{ GET: typeof getBrowserSession }>(
          '../app/api/auth/uts/session/route'
        );
        const response = await GET(
          new Request('http://localhost/api/auth/uts/session', { headers })
        );
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ status: 'signed_out' });
        expect(response.headers.getSetCookie()).toEqual([]);
      });
    } finally {
      jest.dontMock('next/headers');
      globalThis.__kilocodeServerSecretRead = priorRead;
      replacedEnv.restore();
    }
  });
});
