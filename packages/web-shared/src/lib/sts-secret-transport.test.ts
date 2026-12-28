import { SecretUnavailableError, type Secrets, type SecretsValues } from '@kilocode/secrets-client';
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

describe('createStsSecretReader', () => {
  it('strips cause from a SecretUnavailableError thrown by another module instance', async () => {
    // Dynamic import inside `isolateModulesAsync`: the test must load a second copy of the
    // module, which a static import cannot do.
    let ForeignError: typeof SecretUnavailableError | undefined;
    await jest.isolateModulesAsync(async () => {
      ({ SecretUnavailableError: ForeignError } = await import('@kilocode/secrets-client'));
    });
    if (ForeignError === undefined) throw new Error('expected isolated SecretUnavailableError');
    const foreign = new ForeignError('unavailable', {
      secretName: 'CROSS_BUNDLE_SECRET',
      cause: new Error('response text that must not surface'),
    });
    // The brand makes the foreign copy match this module's class...
    expect(foreign).toBeInstanceOf(SecretUnavailableError);
    expect(foreign.constructor).not.toBe(SecretUnavailableError);

    const reader = createStsSecretReader({
      runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
      stsUrl: STS_ISSUERS.production,
      createSecrets: () =>
        ({
          get: jest.fn(async () => {
            throw foreign;
          }),
          getMany: jest.fn(),
        }) satisfies Secrets,
      waitUntil: jest.fn(),
    });

    const error: unknown = await reader('CROSS_BUNDLE_SECRET').catch((caught: unknown) => caught);
    // ...so `rethrowWithoutCause` recognizes it and rethrows a stripped copy instead of the
    // original, whose cause can carry response text.
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).not.toBe(foreign);
    expect(error).toMatchObject({
      reason: 'unavailable',
      code: 'upstream_unavailable',
      retryable: true,
    });
    expect((error as SecretUnavailableError).cause).toBeUndefined();
  });

  function fakeSecrets(): Secrets {
    return {
      get: jest.fn(async () => DELIVERED),
      getMany: jest.fn(),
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
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const { readMany } = read;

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

  it('serves a later snapshot of the checked bundle version from the requested names alone', async () => {
    const getMany = jest
      .fn<Promise<SecretsValues>, Parameters<Secrets['getMany']>>()
      .mockResolvedValueOnce(
        bundleValues('"etag-checked"', { REQUIRED_NAME: 'required', FIRST_HALF: 'first' })
      )
      .mockResolvedValueOnce(
        bundleValues('"etag-checked"', { FIRST_HALF: 'first' }, ['ABSENT_NAME'])
      );
    const secrets: Secrets = { get: jest.fn(), getMany };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const { readMany } = read;

    await expect(readMany(['FIRST_HALF'])).resolves.toEqual({
      values: { FIRST_HALF: 'first' },
      missing: new Set(),
    });
    expect(getMany).toHaveBeenNthCalledWith(1, ['REQUIRED_NAME', 'FIRST_HALF'], expect.anything());

    // The optional name stays missing and the ungranted one stays in neither collection.
    await expect(readMany(['FIRST_HALF', 'ABSENT_NAME', 'UNGRANTED_NAME'])).resolves.toEqual({
      values: { FIRST_HALF: 'first' },
      missing: new Set(['ABSENT_NAME']),
    });
    expect(getMany).toHaveBeenCalledTimes(2);
    expect(getMany).toHaveBeenNthCalledWith(
      2,
      ['FIRST_HALF', 'ABSENT_NAME', 'UNGRANTED_NAME'],
      expect.anything()
    );
  });

  it('checks the required names again when a snapshot read meets another bundle version', async () => {
    const versions = [
      bundleValues('"etag-old"', { REQUIRED_NAME: 'required', FIRST_HALF: 'first' }),
      // A rotation dropped the required value: the new version must not pass as checked.
      bundleValues('"etag-new"', { FIRST_HALF: 'rotated' }, ['REQUIRED_NAME']),
    ];
    let version = 0;
    const getMany = jest.fn(async () => versions[version]);
    const secrets: Secrets = { get: jest.fn(), getMany };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const { readMany } = read;

    await expect(readMany(['FIRST_HALF'])).resolves.toMatchObject({
      values: { FIRST_HALF: 'first' },
    });
    version = 1;
    await expect(readMany(['FIRST_HALF'])).rejects.toMatchObject({
      reason: 'missing',
      message: expect.stringContaining('REQUIRED_NAME'),
    });
    // The fast read of the requested name, then one full read of the new version.
    expect(getMany).toHaveBeenCalledTimes(3);
    expect(getMany).toHaveBeenLastCalledWith(['REQUIRED_NAME', 'FIRST_HALF'], expect.anything());
  });

  it('refuses a snapshot read whose bundle marks a required name missing', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'rotated-required'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-pair-missing"', { FIRST_HALF: 'first' }, ['REQUIRED_NAME'])
      ),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const { readMany } = read;

    await expect(readMany(['FIRST_HALF'])).rejects.toMatchObject({ reason: 'missing' });
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('refuses a snapshot read whose bundle does not grant a required name', async () => {
    const secrets: Secrets = {
      get: jest.fn(async () => 'from-a-later-bundle'),
      getMany: jest.fn(async () => bundleValues('"etag-pair-ungranted"', { FIRST_HALF: 'first' })),
    };
    const read = createStsSecretReader({
      ...production,
      createSecrets: () => secrets,
      waitUntil: () => undefined,
      requiredNames: new Set(['REQUIRED_NAME']),
    });
    const { readMany } = read;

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
  });

  it('refuses an incomplete snapshot as missing even when a rotation completes the name', async () => {
    const secrets: Secrets = {
      // The second call sees the rotated name. The snapshot validated now is still incomplete,
      // so it must not become the checked version.
      get: jest.fn(async () => 'rotated-required'),
      getMany: jest.fn(async () =>
        bundleValues('"etag-b"', { INTERNAL_API_SECRET: DELIVERED }, ['REQUIRED_NAME'])
      ),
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
      };
      const read = createStsSecretReader({
        ...production,
        createSecrets: () => secrets,
        waitUntil: () => undefined,
      });
      const { readMany } = read;

      const result = readMany(['INTERNAL_API_SECRET']);
      await expect(result).rejects.toMatchObject({ reason, retryable });
      await expect(result).rejects.not.toHaveProperty('cause');
      await expect(result).rejects.not.toHaveProperty('message', expect.stringContaining(marker));
    }
  );

  it.each([
    ['production with a foreign STS issuer', 'production', 'https://sts.example.test'],
    ['production naming the loopback issuer', 'production', LOCAL_STS_ISSUER],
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

  it.each([
    ['staging', STS_ISSUERS.production],
    ['preview', STS_ISSUERS.production],
    ['staging', LOCAL_STS_ISSUER],
  ])(
    'refuses %s deployment without an STS environment before building a client',
    async (target, stsUrl) => {
      const createSecrets = jest.fn(fakeSecrets);
      const read = createStsSecretReader({
        runtime: { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: target },
        stsUrl,
        createSecrets,
        waitUntil: () => undefined,
      });
      await expect(read('INTERNAL_API_SECRET')).rejects.toThrow(
        'STS_URL is not the STS issuer of this deployment environment'
      );
      expect(createSecrets).not.toHaveBeenCalled();
    }
  );

  it.each([STS_ISSUERS.production, 'https://sts.example.test'])(
    'refuses a local run naming %s before building a client',
    async stsUrl => {
      const createSecrets = jest.fn(fakeSecrets);
      const read = createStsSecretReader({
        runtime: {},
        stsUrl,
        createSecrets,
        waitUntil: () => undefined,
      });
      await expect(read('INTERNAL_API_SECRET')).rejects.toThrow(
        'STS_URL is not the STS issuer of this deployment environment'
      );
      expect(createSecrets).not.toHaveBeenCalled();
    }
  );

  it('builds one client for the loopback issuer outside Vercel', async () => {
    const secrets = fakeSecrets();
    const createSecrets = jest.fn(() => secrets);
    const read = createStsSecretReader({
      runtime: {},
      stsUrl: LOCAL_STS_ISSUER,
      createSecrets,
      waitUntil: () => undefined,
    });
    await expect(read('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    expect(createSecrets).toHaveBeenCalledTimes(1);
    expect(createSecrets).toHaveBeenCalledWith(LOCAL_STS_ISSUER);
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

  it('two bundle-layer module copies share one process bundle client', async () => {
    setRuntime({ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' });
    let fetchCount = 0;
    mockFetch.mockImplementation(async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(okBundle({ INTERNAL_API_SECRET: DELIVERED })), {
        status: 200,
      });
    });
    await expect(createVercelStsSecretReader()('INTERNAL_API_SECRET')).resolves.toBe(DELIVERED);
    expect(fetchCount).toBe(1);

    // A second module copy (another bundle layer) finds the first copy's client on
    // `globalThis`: the held bundle answers with no second fetch.
    mockFetch.mockClear();
    jest.resetModules();
    const second = await import('./sts-secret-transport');
    await expect(second.createVercelStsSecretReader()('INTERNAL_API_SECRET')).resolves.toBe(
      DELIVERED
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(fetchCount).toBe(1);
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
