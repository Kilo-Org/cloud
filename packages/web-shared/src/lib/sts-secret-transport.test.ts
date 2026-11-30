import { SecretUnavailableError, type Secrets } from '@kilocode/secrets-client';
import { LOCAL_STS_ISSUER, STS_ISSUERS, type BundleResult } from '@kilocode/sts-contracts';
import { getCache } from '@vercel/functions';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { installSelectedSecretRead, internalApiSecretFromSts } from './sts-secret-reader';
import {
  createStsSecretReader,
  stsEnvironmentOfDeployment,
  stsIssuerOfDeployment,
} from './sts-secret-transport';

// The shipped wiring end to end in one process: `installSelectedSecretRead` loads the
// real transport on the first STS read, which uses the real `createHttpSecrets` against a faked
// fetch.

const mockStsUrl = STS_ISSUERS.production;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get STS_URL() {
    return mockStsUrl;
  },
  INTERNAL_API_SECRET: 'env-only-secret',
}));

jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));

const IDENTITY_TOKEN = 'exchanged-identity-token';
const mockIdentity = jest.fn(async () => IDENTITY_TOKEN);
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => mockIdentity),
}));

const DELIVERED = 'sts-delivered-secret';
const mockFetch = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
const realFetch = global.fetch;
const runtimeNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV', 'SECRETS_SOURCE'] as const;
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));

function setRuntime(values: Partial<Record<(typeof runtimeNames)[number], string>>): void {
  for (const name of runtimeNames) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

function okBundle(secrets: Record<string, string>, missing: string[] = []): BundleResult {
  return {
    status: 'ok',
    workload: 'web',
    environment: 'production',
    etag: '"etag-0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

function answer(result: BundleResult, status: number): void {
  mockFetch.mockResolvedValue(new Response(JSON.stringify(result), { status }));
}

beforeEach(() => {
  mockFetch.mockReset();
  mockIdentity.mockClear();
  jest.mocked(getCache).mockClear();
  jest.mocked(vercelIdentity).mockClear();
  global.fetch = mockFetch as unknown as typeof fetch;
  setRuntime({});
});

afterEach(() => {
  global.fetch = realFetch;
  for (const name of runtimeNames) {
    const value = savedRuntime[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('stsEnvironmentOfDeployment', () => {
  it.each([
    ['production', 'production', 'production'],
    ['preview', 'staging', 'staging'],
    ['preview', 'preview', 'staging'],
    [undefined, undefined, 'staging'],
  ] as const)('maps VERCEL_ENV=%s VERCEL_TARGET_ENV=%s to %s', (environment, target, expected) => {
    expect(stsEnvironmentOfDeployment({ VERCEL_ENV: environment, VERCEL_TARGET_ENV: target })).toBe(
      expected
    );
  });

  it.each([
    ['production', 'staging'],
    ['production', undefined],
    ['preview', 'production'],
    ['preview', 'qa'],
    ['preview', undefined],
    ['development', 'development'],
    [undefined, 'production'],
  ])('refuses VERCEL_ENV=%s VERCEL_TARGET_ENV=%s', (environment, target) => {
    expect(() =>
      stsEnvironmentOfDeployment({ VERCEL_ENV: environment, VERCEL_TARGET_ENV: target })
    ).toThrow('This deployment environment has no STS environment');
  });
});

describe('stsIssuerOfDeployment', () => {
  const labels = (environment?: string, target?: string) => ({
    VERCEL_ENV: environment,
    VERCEL_TARGET_ENV: target,
  });

  it.each([
    ['production', labels('production', 'production'), STS_ISSUERS.production],
    ['staging', labels('preview', 'staging'), STS_ISSUERS.staging],
    ['a local run naming staging STS', labels(), STS_ISSUERS.staging],
    ['a local run naming the sts-local issuer', labels(), LOCAL_STS_ISSUER],
  ] as const)('accepts %s', (_case, runtime, stsUrl) => {
    expect(stsIssuerOfDeployment(runtime, stsUrl)).toBe(stsUrl);
  });

  it.each([
    [
      'production naming the sts-local issuer',
      labels('production', 'production'),
      LOCAL_STS_ISSUER,
    ],
    ['staging naming the sts-local issuer', labels('preview', 'staging'), LOCAL_STS_ISSUER],
    ['a local run naming production STS', labels(), STS_ISSUERS.production],
    ['a deployment naming no issuer', labels('production', 'production'), ''],
    ['a local run naming no issuer', labels(), ''],
  ] as const)('refuses %s', (_case, runtime, stsUrl) => {
    expect(stsIssuerOfDeployment(runtime, stsUrl)).toBeNull();
  });
});

describe('createStsSecretReader', () => {
  function fakeSecrets(): Secrets {
    return {
      get: jest.fn(async () => DELIVERED),
      snapshot: jest.fn(),
    };
  }

  it('drops the cause of an invalid STS response before rethrowing', async () => {
    const marker = 'synthetic-credential-marker';
    const secrets = fakeSecrets();
    jest
      .mocked(secrets.get)
      .mockRejectedValue(
        new SecretUnavailableError('unavailable', { cause: new SyntaxError(marker) })
      );
    const read = createStsSecretReader({
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      stsUrl: STS_ISSUERS.production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
    });
    const result = read('INTERNAL_API_SECRET');
    await expect(result).rejects.toMatchObject({ reason: 'unavailable', retryable: true });
    await expect(result).rejects.not.toHaveProperty('cause');
    await expect(result).rejects.not.toHaveProperty('message', expect.stringContaining(marker));
  });

  it.each([
    ['staging with production STS', 'staging', STS_ISSUERS.production],
    ['production with staging STS', 'production', STS_ISSUERS.staging],
    ['a preview with production STS', 'preview', STS_ISSUERS.production],
    ['production naming the loopback issuer', 'production', LOCAL_STS_ISSUER],
    ['staging naming the loopback issuer', 'staging', LOCAL_STS_ISSUER],
  ])('refuses %s before building a client', async (_case, target, stsUrl) => {
    const createSecrets = jest.fn(fakeSecrets);
    const read = createStsSecretReader({
      runtime: {
        VERCEL_ENV: target === 'production' ? 'production' : 'preview',
        VERCEL_TARGET_ENV: target,
      },
      stsUrl,
      createSecrets,
      waitUntil: () => undefined,
    });
    await expect(read('INTERNAL_API_SECRET')).rejects.toThrow(
      'STS_URL is not the STS issuer of this deployment environment'
    );
    expect(createSecrets).not.toHaveBeenCalled();
  });

  it('refuses a local run naming another environment STS before building a client', async () => {
    const createSecrets = jest.fn(fakeSecrets);
    const read = createStsSecretReader({
      runtime: {},
      stsUrl: STS_ISSUERS.production,
      createSecrets,
      waitUntil: () => undefined,
    });
    await expect(read('INTERNAL_API_SECRET')).rejects.toThrow(
      'STS_URL is not the STS issuer of this deployment environment'
    );
    expect(createSecrets).not.toHaveBeenCalled();
  });

  it('builds one client for the staging issuer and reads through it', async () => {
    const secrets = fakeSecrets();
    const createSecrets = jest.fn(() => secrets);
    const keepAlive = () => undefined;
    const read = createStsSecretReader({
      runtime: { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
      stsUrl: STS_ISSUERS.staging,
      createSecrets,
      waitUntil: keepAlive,
    });
    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    expect(createSecrets).toHaveBeenCalledTimes(1);
    expect(createSecrets).toHaveBeenCalledWith(STS_ISSUERS.staging);
    expect(secrets.get).toHaveBeenCalledWith('INTERNAL_API_SECRET', { waitUntil: keepAlive });
  });

  it.each([
    ['a local run naming staging STS', STS_ISSUERS.staging],
    ['a local run naming the sts-local issuer', LOCAL_STS_ISSUER],
  ])('builds one client for the issuer %s names', async (_case, stsUrl) => {
    const secrets = fakeSecrets();
    const createSecrets = jest.fn(() => secrets);
    const read = createStsSecretReader({
      runtime: {},
      stsUrl,
      createSecrets,
      waitUntil: () => undefined,
    });
    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    expect(createSecrets).toHaveBeenCalledTimes(1);
    expect(createSecrets).toHaveBeenCalledWith(stsUrl);
  });
});

describe('internalApiSecretFromSts', () => {
  it.each(['sts', 'secrets-store'])(
    'is false without the installed read, whatever SECRETS_SOURCE says (%s)',
    source => {
      setRuntime({ SECRETS_SOURCE: source });
      expect(internalApiSecretFromSts()).toBe(false);
    }
  );

  it('follows the selector once the read is installed', () => {
    installSelectedSecretRead();
    expect(internalApiSecretFromSts()).toBe(false);
    setRuntime({ SECRETS_SOURCE: 'sts' });
    expect(internalApiSecretFromSts()).toBe(true);
    setRuntime({ SECRETS_SOURCE: 'secrets-store' });
    expect(() => internalApiSecretFromSts()).toThrow('SECRETS_SOURCE must be either');
  });
});

describe('installSelectedSecretRead', () => {
  beforeEach(() => {
    installSelectedSecretRead();
  });

  it.each([undefined, 'env'])(
    'constructs nothing and calls nothing while the source is %s',
    async source => {
      setRuntime({
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SECRETS_SOURCE: source,
      });
      const envBytes = '  env-fallback\r\nwith spacing  ';
      installSelectedSecretRead(['MISTRAL_API_KEY'], { requireCompleteBundle: true });
      await expect(readServerSecret('MISTRAL_API_KEY', envBytes)).resolves.toBe(envBytes);
      await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
      expect(getCache).not.toHaveBeenCalled();
      expect(vercelIdentity).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it.each(['', 'STS', 'secrets-store'])(
    'refuses SECRETS_SOURCE=%j without reading either source',
    async source => {
      setRuntime({
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SECRETS_SOURCE: source,
      });
      await expect(readInternalApiSecret()).rejects.toThrow(
        'SECRETS_SOURCE must be either "env" or "sts"'
      );
      expect(vercelIdentity).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    }
  );

  it('reads the delivered value from production STS with the exchanged Vercel identity', async () => {
    setRuntime({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      SECRETS_SOURCE: 'sts',
    });
    answer(okBundle({ INTERNAL_API_SECRET: DELIVERED }), 200);

    await expect(readInternalApiSecret()).resolves.toBe(DELIVERED);

    expect(getCache).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'sts-exchange' }));
    expect(vercelIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ stsAudience: STS_ISSUERS.production })
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(`${STS_ISSUERS.production}/v1/bundle`);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${IDENTITY_TOKEN}`);
  });

  it('shares one complete bundle across named reads', async () => {
    setRuntime({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      SECRETS_SOURCE: 'sts',
    });
    installSelectedSecretRead(['MISTRAL_API_KEY', 'O11Y_KILO_GATEWAY_CLIENT_SECRET'], {
      requireCompleteBundle: true,
    });
    answer(
      okBundle({
        INTERNAL_API_SECRET: DELIVERED,
        MISTRAL_API_KEY: 'delivered-mistral',
        O11Y_KILO_GATEWAY_CLIENT_SECRET: 'delivered-o11y',
      }),
      200
    );

    await expect(
      Promise.all([readInternalApiSecret(), readServerSecret('MISTRAL_API_KEY', 'legacy-mistral')])
    ).resolves.toEqual([DELIVERED, 'delivered-mistral']);
    await expect(readServerSecret('O11Y_KILO_GATEWAY_CLIENT_SECRET', 'legacy-o11y')).resolves.toBe(
      'delivered-o11y'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each(['missing', 'not_granted'] as const)(
    'refuses even an available name on the first request when another required name is %s',
    async reason => {
      setRuntime({
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SECRETS_SOURCE: 'sts',
      });
      installSelectedSecretRead(['MISTRAL_API_KEY'], { requireCompleteBundle: true });
      answer(
        okBundle(
          { INTERNAL_API_SECRET: DELIVERED },
          reason === 'missing' ? ['MISTRAL_API_KEY'] : []
        ),
        200
      );
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await expect(readInternalApiSecret()).rejects.toMatchObject({ reason });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls).toEqual([
          [JSON.stringify({ event: 'sts_secret_read_failed', reason })],
        ]);
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('rejects a bundle with an empty enrolled replica URL rather than using env', async () => {
    setRuntime({
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
      SECRETS_SOURCE: 'sts',
    });
    installSelectedSecretRead(['POSTGRES_REPLICA_US_URL'], { requireCompleteBundle: true });
    answer(okBundle({ INTERNAL_API_SECRET: DELIVERED, POSTGRES_REPLICA_US_URL: '' }), 200);

    await expect(readInternalApiSecret()).rejects.toMatchObject({ reason: 'missing' });
    await expect(
      readServerSecret('POSTGRES_REPLICA_US_URL', 'postgres://legacy.example.test/db')
    ).rejects.toMatchObject({ reason: 'missing' });
  });

  it('refuses a staging deployment whose STS_URL is production without any request', async () => {
    setRuntime({ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging', SECRETS_SOURCE: 'sts' });
    await expect(readInternalApiSecret()).rejects.toThrow(
      'STS_URL is not the STS issuer of this deployment environment'
    );
    expect(vercelIdentity).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['a denial', { status: 'denied', reason: 'identity_rejected' } as const, 401, 'denied'],
    ['a secret the policy does not grant', okBundle({ OTHER_SECRET: 'x' }), 200, 'not_granted'],
    ['a granted secret the manager lacks', okBundle({}, ['INTERNAL_API_SECRET']), 200, 'missing'],
    [
      'an outage',
      {
        status: 'unavailable',
        reason: 'manager_unreachable_no_copy',
        retryAfterSeconds: 3600,
      } as const,
      503,
      'unavailable',
    ],
  ])(
    'rejects on %s and never falls back to the environment value',
    async (_case, result, status, reason) => {
      setRuntime({
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
        SECRETS_SOURCE: 'sts',
      });
      answer(result, status);
      const read = readInternalApiSecret();
      await expect(read).rejects.toBeInstanceOf(SecretUnavailableError);
      await expect(read).rejects.toMatchObject({ reason });
    }
  );
});
