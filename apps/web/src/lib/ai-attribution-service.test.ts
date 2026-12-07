import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  deleteAIAttribution,
  getAIAttributionDebugData,
  getFileAttributionEvents,
} from './ai-attribution-service';

const mockStsToken = jest.fn<Promise<string>, [string, { audience: string; scope: string }]>();

// The switch's STS arm, with the token client faked: the test observes only which contract
// reached the issuer.
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: (environment: string, request: { audience: string; scope: string }) =>
    mockStsToken(environment, request),
  stsCallerToken: (environment: string, request: { audience: string; scope: string }) =>
    mockStsToken(environment, request),
  stsServiceTokenFrom: jest.fn(),
  stsTokenFailure: (error: unknown) => ({
    errorName: error instanceof Error ? error.name : typeof error,
    reason: 'mint_failed',
  }),
}));

const fixture = {
  organization_id: 'org-example',
  project_id: 'project-example',
  file_path: 'a.ts',
};
const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const SECRET = 'legacy-attribution-secret';
const TOKEN = 'sts-attribution-token';
const originalRead = globalThis.__kilocodeServerSecretRead;

function setRuntime(values: Record<string, string | undefined>): void {
  jest.replaceProperty(process, 'env', { ...process.env, ...values });
}

/** The secret read the `legacy` arm uses; under `sts` it must never run. */
function installSecretReadSpy(): jest.Mock {
  const read = jest.fn(async () => {
    throw new Error('the legacy secret was read under sts');
  });
  installServerSecretRead(Object.assign(read, { fromSts: () => true }));
  return read;
}

let fetchSpy: jest.SpiedFunction<typeof fetch>;
let consoleError: jest.SpyInstance;

beforeEach(() => {
  mockStsToken.mockReset();
  fetchSpy = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ success: false, error: 'fixture' })));
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  jest.restoreAllMocks();
});

it('keeps the legacy attribution authorization header bytes', async () => {
  const env = 'fixture-env-key';
  setRuntime({ AI_ATTRIBUTION_ADMIN_SECRET: env, AI_ATTRIBUTION_ADMIN_SENDER_AUTH: undefined });
  fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    'AI Attribution service error (503)'
  );
  expect(fetchSpy).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
  expect(headers.get('x-admin-secret')).toBe(env);
  expect(headers.has('authorization')).toBe(false);
  expect(mockStsToken).not.toHaveBeenCalled();
});

it.each([undefined, 'legacy'] as const)(
  'pins the confirmed production sender to STS when the switch is %s',
  async mode => {
    setRuntime({
      ...PRODUCTION,
      AI_ATTRIBUTION_ADMIN_SENDER_AUTH: mode,
      AI_ATTRIBUTION_ADMIN_SECRET: SECRET,
    });
    const secretRead = installSecretReadSpy();
    mockStsToken.mockResolvedValue(TOKEN);

    await getFileAttributionEvents(fixture).catch(() => undefined);

    expect(mockStsToken).toHaveBeenCalledWith('production', {
      audience: 'ai-attribution',
      scope: 'ai-attribution:admin.read',
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const headers = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    expect(headers.has('x-admin-secret')).toBe(false);
    expect(secretRead).not.toHaveBeenCalled();
  }
);

it('sends nothing when the selected credential cannot be read', async () => {
  setRuntime({ AI_ATTRIBUTION_ADMIN_SENDER_AUTH: undefined });
  installServerSecretRead(
    Object.assign(
      async () => {
        throw new Error('selected read unavailable');
      },
      { fromSts: () => true }
    )
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow('selected read unavailable');
  expect(fetchSpy).not.toHaveBeenCalled();
});

it('does not send or disclose a malformed selected authorization value', async () => {
  setRuntime({ AI_ATTRIBUTION_ADMIN_SENDER_AUTH: undefined });
  installServerSecretRead(
    Object.assign(async () => 'attribution-first\r\nattribution-second', { fromSts: () => true })
  );

  await expect(getFileAttributionEvents(fixture)).rejects.toThrow(
    /^AI Attribution authorization header is invalid$/
  );
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe('sts', () => {
  const calls = [
    {
      name: 'GET /admin/attribution-events',
      path: '/admin/attribution-events',
      method: 'GET',
      scope: 'ai-attribution:admin.read',
      run: () => getFileAttributionEvents(fixture),
    },
    {
      name: 'GET /admin/debug-data',
      path: '/admin/debug-data',
      method: 'GET',
      scope: 'ai-attribution:admin.read',
      run: () => getAIAttributionDebugData(fixture),
    },
    {
      name: 'DELETE /admin/attribution/7',
      path: '/admin/attribution/7',
      method: 'DELETE',
      scope: 'ai-attribution:admin.write',
      run: () => deleteAIAttribution({ ...fixture, attribution_id: 7 }),
    },
  ];

  test.each(calls)(
    '$name sends only the $scope token, never the secret',
    async ({ path, method, scope, run }) => {
      setRuntime({
        ...PRODUCTION,
        AI_ATTRIBUTION_ADMIN_SENDER_AUTH: 'sts',
        AI_ATTRIBUTION_ADMIN_SECRET: SECRET,
      });
      const secretRead = installSecretReadSpy();
      mockStsToken.mockResolvedValue(TOKEN);

      // The fixture body answers `success: false`, which the GETs surface as their own error; the
      // request itself is what this test pins.
      await run().catch(() => undefined);

      expect(mockStsToken).toHaveBeenCalledWith('production', {
        audience: 'ai-attribution',
        scope,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [requestUrl, init] = fetchSpy.mock.calls[0] ?? [];
      if (typeof requestUrl !== 'string') throw new Error('expected a URL string');
      const request = new URL(requestUrl);
      expect(request.origin).toBe('https://ai-attribution.kiloapps.io');
      expect(request.pathname).toBe(path);
      expect(init?.method).toBe(method);
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(headers.has('x-admin-secret')).toBe(false);
      expect(JSON.stringify(init)).not.toContain(SECRET);
      expect(secretRead).not.toHaveBeenCalled();
    }
  );

  it('a refused mint fails closed with no fetch and no legacy fallback', async () => {
    setRuntime({
      ...PRODUCTION,
      AI_ATTRIBUTION_ADMIN_SENDER_AUTH: 'sts',
      AI_ATTRIBUTION_ADMIN_SECRET: SECRET,
    });
    const secretRead = installSecretReadSpy();
    mockStsToken.mockRejectedValue(new Error('mint denied'));

    await expect(getFileAttributionEvents(fixture)).rejects.toMatchObject({
      name: 'ServiceSenderCredentialError',
      failure: { kind: 'unavailable', reason: 'mint_failed' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'ai attribution admin: no STS token; request refused',
      {
        variable: 'AI_ATTRIBUTION_ADMIN_SENDER_AUTH',
        errorName: 'Error',
        reason: 'mint_failed',
      }
    );
  });

  it('refuses sts outside the production deployment before minting', async () => {
    setRuntime({
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'staging',
      AI_ATTRIBUTION_ADMIN_SENDER_AUTH: 'sts',
    });
    const secretRead = installSecretReadSpy();

    await expect(deleteAIAttribution({ ...fixture, attribution_id: 7 })).rejects.toMatchObject({
      name: 'ServiceSenderCredentialError',
      failure: { kind: 'refused', reason: 'sts_production_only' },
    });
    expect(mockStsToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();
  });
});
