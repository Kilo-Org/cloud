import { SecretUnavailableError, type Secrets } from '@kilocode/secrets-client';
import { LOCAL_STS_ISSUER, STS_ISSUERS, type BundleResult } from '@kilocode/sts-contracts';
import { getCache } from '@vercel/functions';
import { vercelIdentity } from '@kilocode/service-token-client/vercel';
import { GATEWAY_PRODUCTION_SECRET_NAMES } from '@kilocode/web-shared/lib/ai-gateway/production-secret-names';
import { resetReportWindowsForTest } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { installStsSecretRead } from './sts-secret-reader';
import {
  createStsSecretReader,
  createVercelStsSecretReader,
  resetStsSecretClientsForTest,
  stsEnvironmentOfDeployment,
  stsIssuerOfDeployment,
} from './sts-secret-transport';

// The shipped wiring end to end in one process: `installStsSecretRead` loads the
// real transport on the first STS read, which uses the real `createHttpSecrets` against a faked
// fetch.

const mockStsUrl = STS_ISSUERS.production;

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get STS_URL() {
    return mockStsUrl;
  },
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
const runtimeNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
const originalEnv = process.env;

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
  resetReportWindowsForTest();
  resetStsSecretClientsForTest();
  global.fetch = mockFetch as unknown as typeof fetch;
  process.env = { ...originalEnv, INTERNAL_API_SECRET: 'env-only-secret' };
  setRuntime({});
});

afterEach(() => {
  global.fetch = realFetch;
  process.env = originalEnv;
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
      getMany: jest.fn(),
      snapshot: jest.fn(),
    };
  }

  const production = {
    runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
    stsUrl: STS_ISSUERS.production,
  };

  function bundleValues(etag: string, values: Record<string, string>, missing: string[] = []) {
    return {
      etag,
      fetchedAt: new Date().toISOString(),
      stale: false,
      values,
      missing: new Set(missing),
    };
  }

  it('serves a multi-name read from one getMany snapshot and marks missing names', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'from-a-later-bundle'),
      getMany: jest.fn(async () =>
        bundleValues(
          '"etag-pair"',
          {
            REQUIRED_NAME: 'required',
            FIRST_HALF: 'first',
            SECOND_HALF: 'second',
          },
          ['ABSENT_NAME']
        )
      ),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const readMany = read.readMany;
    if (readMany === undefined) throw new Error('expected a snapshot read');

    await expect(readMany(['FIRST_HALF', 'SECOND_HALF', 'ABSENT_NAME'])).resolves.toEqual({
      values: { FIRST_HALF: 'first', SECOND_HALF: 'second' },
      missing: new Set(['ABSENT_NAME']),
    });
    expect(secrets.getMany).toHaveBeenCalledTimes(1);
    expect(secrets.getMany).toHaveBeenCalledWith(
      ['REQUIRED_NAME', 'FIRST_HALF', 'SECOND_HALF', 'ABSENT_NAME'],
      {
        waitUntil: expect.any(Function),
      }
    );
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('refuses a snapshot read whose bundle marks a required name missing', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'rotated-required'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-pair-missing"', { FIRST_HALF: 'first' }, ['REQUIRED_NAME'])
      ),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const readMany = read.readMany;
    if (readMany === undefined) throw new Error('expected a snapshot read');

    await expect(readMany(['FIRST_HALF'])).rejects.toMatchObject({ reason: 'missing' });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('refuses a snapshot read whose bundle does not grant a required name', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'from-a-later-bundle'),
      getMany: jest.fn(async () => bundleValues('"etag-pair-ungranted"', { FIRST_HALF: 'first' })),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const readMany = read.readMany;
    if (readMany === undefined) throw new Error('expected a snapshot read');

    await expect(readMany(['FIRST_HALF'])).rejects.toMatchObject({ reason: 'not_granted' });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('validates the required names and serves the requested value from one getMany read', async () => {
    const secrets: Secrets = {
      // A background refresh could serve this later bundle; the read below must not use it for a
      // name the same `getMany` already delivered.
      get: jest.fn(async () => 'from-a-later-bundle'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-a"', { REQUIRED_NAME: 'required', INTERNAL_API_SECRET: DELIVERED })
      ),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });

    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);

    expect(secrets.getMany).toHaveBeenCalledWith(['REQUIRED_NAME', 'INTERNAL_API_SECRET'], {
      waitUntil: expect.any(Function),
    });
    expect(secrets.get).not.toHaveBeenCalled();
    expect(secrets.snapshot).not.toHaveBeenCalled();
  });

  it('refuses an incomplete snapshot as missing even when a rotation completes the name', async () => {
    const secrets: Secrets = {
      // The second call sees the rotated name. The snapshot validated now is still incomplete,
      // so it must not become the checked version.
      get: jest.fn(async () => 'rotated-required'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-b"', { INTERNAL_API_SECRET: DELIVERED }, ['REQUIRED_NAME'])
      ),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });

    await expect(read('INTERNAL_API_SECRET')).rejects.toMatchObject({ reason: 'missing' });
    await expect(read('INTERNAL_API_SECRET')).rejects.toMatchObject({ reason: 'missing' });

    // The snapshot names the reason; no later read may complete the refused name.
    expect(secrets.get).not.toHaveBeenCalled();
    // The etag of the refused bundle was not cached, so the next read validates it again.
    expect(secrets.getMany).toHaveBeenCalledTimes(2);
  });

  it('refuses a requested name missing from the checked bundle even when a rotation completes it', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'rotated-secret'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-c"', { REQUIRED_NAME: 'required' }, ['INTERNAL_API_SECRET'])
      ),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });

    await expect(read('INTERNAL_API_SECRET')).rejects.toMatchObject({ reason: 'missing' });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('serves nothing for a prototype-named secret the bundle lacks', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'rotated-secret'),
      getMany: jest.fn(async () => bundleValues('"etag-d"', { REQUIRED_NAME: 'required' })),
      snapshot: jest.fn(),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });

    await expect(read('constructor')).rejects.toMatchObject({ reason: 'not_granted' });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('drops the cause of an invalid STS response but keeps its failure code', async () => {
    const marker = 'synthetic-credential-marker';
    const secrets = fakeSecrets();
    jest.mocked(secrets.get).mockRejectedValue(
      new SecretUnavailableError('unavailable', {
        cause: new SyntaxError(marker),
        code: 'malformed_response',
        retryAfterSeconds: 30,
      })
    );
    const read = createStsSecretReader({
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      stsUrl: STS_ISSUERS.production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
    });
    const result = read('INTERNAL_API_SECRET');
    await expect(result).rejects.toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'malformed_response',
      retryAfterSeconds: 30,
    });
    await expect(result).rejects.not.toHaveProperty('cause');
    await expect(result).rejects.not.toHaveProperty('message', expect.stringContaining(marker));
  });

  it.each([
    ['unavailable', true],
    ['denied', false],
  ] as const)(
    'drops the cause of a failed snapshot read and keeps the %s reason',
    async (reason, retryable) => {
      const marker = 'synthetic-credential-marker';
      const secrets: Secrets = {
        get: jest.fn(),
        getMany: jest.fn(async () => {
          throw new SecretUnavailableError(reason, { cause: new SyntaxError(marker) });
        }),
        snapshot: jest.fn(),
      };
      const read = createStsSecretReader({
        ...production,
        createSecrets: () => secrets,
        waitUntil: () => undefined,
      });
      const readMany = read.readMany;
      if (readMany === undefined) throw new Error('expected a snapshot read');

      const result = readMany(['INTERNAL_API_SECRET']);
      await expect(result).rejects.toMatchObject({ reason, retryable });
      await expect(result).rejects.not.toHaveProperty('cause');
      await expect(result).rejects.not.toHaveProperty('message', expect.stringContaining(marker));
    }
  );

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

describe('createVercelStsSecretReader', () => {
  it('shares one bundle client, and one bundle request, between readers of one issuer', async () => {
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    answer(okBundle({ INTERNAL_API_SECRET: DELIVERED, MISTRAL_API_KEY: 'delivered-mistral' }), 200);
    const first = createVercelStsSecretReader(new Set(['INTERNAL_API_SECRET']));
    const second = createVercelStsSecretReader(new Set(['MISTRAL_API_KEY']));

    await expect(first('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    await expect(second('MISTRAL_API_KEY')).resolves.toBe('delivered-mistral');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(vercelIdentity).toHaveBeenCalledTimes(1);
  });
});

describe('installStsSecretRead', () => {
  it.each([
    ['a plain preview target', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
    ['the staging custom target', { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' }],
    ['no deployment labels', {}],
  ])('constructs nothing and calls nothing on %s', async (_label, labels) => {
    setRuntime(labels);
    installStsSecretRead(GATEWAY_PRODUCTION_SECRET_NAMES, { requireCompleteBundle: true });
    const envBytes = '  env-fallback\r\nwith spacing  ';
    await expect(readServerSecret('MISTRAL_API_KEY', envBytes)).resolves.toBe(envBytes);
    await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
    expect(getCache).not.toHaveBeenCalled();
    expect(vercelIdentity).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('reads the delivered value from production STS with the exchanged Vercel identity', async () => {
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    installStsSecretRead(['INTERNAL_API_SECRET']);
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
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    installStsSecretRead(['INTERNAL_API_SECRET', 'MISTRAL_API_KEY', 'STRIPE_SECRET_KEY'], {
      requireCompleteBundle: true,
    });
    answer(
      okBundle({
        INTERNAL_API_SECRET: DELIVERED,
        MISTRAL_API_KEY: 'delivered-mistral',
        STRIPE_SECRET_KEY: 'delivered-stripe',
      }),
      200
    );

    await expect(
      Promise.all([readInternalApiSecret(), readServerSecret('MISTRAL_API_KEY', 'legacy-mistral')])
    ).resolves.toEqual([DELIVERED, 'delivered-mistral']);
    await expect(readServerSecret('STRIPE_SECRET_KEY', 'legacy-stripe')).resolves.toBe(
      'delivered-stripe'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('reads a fresh complete Gateway bundle without the removed enrollments', async () => {
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    installStsSecretRead(GATEWAY_PRODUCTION_SECRET_NAMES, { requireCompleteBundle: true });
    answer(
      okBundle(
        Object.fromEntries(GATEWAY_PRODUCTION_SECRET_NAMES.map(name => [name, `delivered-${name}`]))
      ),
      200
    );

    await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
    await expect(readServerSecret('ENKRYPT_API_KEY', 'env-enkrypt')).resolves.toBe(
      'delivered-ENKRYPT_API_KEY'
    );
    // G5-2F step 1 removed the usage, o11y and BYOK KMS enrollments; INTERNAL_API_SECRET and
    // MISTRAL_API_KEY (read only by the removed FIM route) left the Gateway's list later. Each keeps
    // its environment value, and none is part of the bundle this deployment must receive in full.
    await expect(readServerSecret('MISTRAL_API_KEY', 'env-mistral')).resolves.toBe('env-mistral');
    await expect(readServerSecret('USAGE_INGEST_PUBLISH_SECRET', 'env-usage')).resolves.toBe(
      'env-usage'
    );
    await expect(readServerSecret('O11Y_KILO_GATEWAY_CLIENT_SECRET', 'env-o11y')).resolves.toBe(
      'env-o11y'
    );
    await expect(readServerSecret('BYOK_KMS_SERVICE_TOKEN', 'env-byok-kms')).resolves.toBe(
      'env-byok-kms'
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still fails the first read closed when a retained Gateway name is missing', async () => {
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    installStsSecretRead(GATEWAY_PRODUCTION_SECRET_NAMES, { requireCompleteBundle: true });
    const delivered = Object.fromEntries(
      GATEWAY_PRODUCTION_SECRET_NAMES.filter(name => name !== 'ENKRYPT_API_KEY').map(name => [
        name,
        `delivered-${name}`,
      ])
    );
    answer(okBundle(delivered, ['ENKRYPT_API_KEY']), 200);

    await expect(readServerSecret('ENKRYPT_API_KEY', 'env-enkrypt')).rejects.toMatchObject({
      reason: 'missing',
    });
  });

  it.each(['missing', 'not_granted'] as const)(
    'refuses even an available name on the first request when another required name is %s',
    async reason => {
      setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
      installStsSecretRead(['INTERNAL_API_SECRET', 'MISTRAL_API_KEY'], {
        requireCompleteBundle: true,
      });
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
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    installStsSecretRead(['INTERNAL_API_SECRET', 'POSTGRES_REPLICA_US_URL'], {
      requireCompleteBundle: true,
    });
    answer(okBundle({ INTERNAL_API_SECRET: DELIVERED, POSTGRES_REPLICA_US_URL: '' }), 200);

    await expect(readInternalApiSecret()).rejects.toMatchObject({ reason: 'missing' });
    await expect(
      readServerSecret('POSTGRES_REPLICA_US_URL', 'postgres://legacy.example.test/db')
    ).rejects.toMatchObject({ reason: 'missing' });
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
      setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
      installStsSecretRead(['INTERNAL_API_SECRET']);
      answer(result, status);
      const read = readInternalApiSecret();
      await expect(read).rejects.toBeInstanceOf(SecretUnavailableError);
      await expect(read).rejects.toMatchObject({ reason });
    }
  );
});
