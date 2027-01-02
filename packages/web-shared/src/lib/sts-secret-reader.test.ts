// The transport module is replaced by a factory that counts its own evaluation, so these tests see
// whether the STS/OIDC module graph was loaded at all, not only whether a function was called.
let mockTransportLoads = 0;
const mockReadSts = jest.fn<Promise<string>, [string]>();
const mockReadMany = jest.fn<Promise<StsSecretSnapshot>, [readonly string[]]>();
const mockTransportReader = Object.assign(mockReadSts, { readMany: mockReadMany });
const mockCreateTransportReader = jest.fn(
  (_requiredNames?: ReadonlySet<string>) => mockTransportReader
);
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => {
  mockTransportLoads += 1;
  return { createVercelStsSecretReader: mockCreateTransportReader };
});

import { SecretUnavailableError } from '@kilocode/secrets-client';

import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import {
  readServerSecret,
  readServerSecrets,
  serverSecretFromSts,
} from '@kilocode/web-shared/lib/server-secret';
import {
  markStsTransportLoadFailure,
  StsSecretReadConfigError,
  stsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import type * as StsSecretReadFailure from '@kilocode/web-shared/lib/sts-secret-read-failure';
import {
  createStsSecretRead,
  installStsSecretRead,
  lazyStsSecretReader,
} from './sts-secret-reader';
import type { StsSecretSnapshot } from './sts-secret-transport';

const DELIVERED = 'sts-delivered-secret';
const originalEnv = process.env;

const PRODUCTION_TARGET = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING_TARGET = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const PREVIEW_TARGET = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' };

/** Install for a deployment target: enrollment is computed from the labels at install time. */
function installFor(
  target: Record<string, string>,
  productionNames: readonly string[] = [],
  options: { requireCompleteBundle?: boolean; optionalNames?: readonly string[] } = {}
): void {
  const saved = process.env;
  process.env = { ...saved, ...target };
  try {
    installStsSecretRead(productionNames, options);
  } finally {
    process.env = saved;
  }
}

beforeEach(() => {
  process.env = { ...originalEnv, INTERNAL_API_SECRET: 'env-only-secret' };
  mockReadSts.mockReset();
  mockReadMany.mockReset();
  mockCreateTransportReader.mockClear();
  mockReadSts.mockResolvedValue(DELIVERED);
  globalThis.__kilocodeServerSecretRead = undefined;
});

afterEach(() => {
  process.env = originalEnv;
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.useRealTimers();
});

// One test owns the module-load counter: jest evaluates a mocked module once per registry, so the
// order of reads inside it is the discriminator.
it('loads the STS transport only on the first read, and once', async () => {
  installFor(PRODUCTION_TARGET, ['INTERNAL_API_SECRET']);
  expect(mockTransportLoads).toBe(0);

  await expect(Promise.all([readInternalApiSecret(), readInternalApiSecret()])).resolves.toEqual([
    DELIVERED,
    DELIVERED,
  ]);
  await expect(readInternalApiSecret()).resolves.toBe(DELIVERED);
  expect(mockTransportLoads).toBe(1);
  expect(mockReadSts).toHaveBeenCalledWith('INTERNAL_API_SECRET');
});

it('fails an STS read without the environment value when the transport read rejects', async () => {
  installFor(PRODUCTION_TARGET, ['INTERNAL_API_SECRET']);
  const error = new Error('STS denied the bundle request for this workload');
  mockReadSts.mockRejectedValue(error);
  await expect(readInternalApiSecret()).rejects.toBe(error);
});

it.each([
  ['a plain preview target', PREVIEW_TARGET],
  ['the staging custom target', STAGING_TARGET],
  ['no deployment labels', {}],
])('enrolls nothing, not even the internal API secret, on %s', async (_label, target) => {
  installFor(target, ['MISTRAL_API_KEY']);

  for (const name of ['INTERNAL_API_SECRET', 'MISTRAL_API_KEY', 'UTS_BROWSER_COHORT_KEY']) {
    expect(serverSecretFromSts(name)).toBe(false);
  }
  await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
  expect(mockReadSts).not.toHaveBeenCalled();
});

it('enrolls additional names only on the production target, leaving all other reads unchanged', async () => {
  installFor(PREVIEW_TARGET, ['MISTRAL_API_KEY']);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe('env-key');
  expect(mockReadSts).not.toHaveBeenCalled();

  installFor(STAGING_TARGET, ['MISTRAL_API_KEY']);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe('env-key');
  expect(mockReadSts).not.toHaveBeenCalled();

  installFor(PRODUCTION_TARGET, ['MISTRAL_API_KEY']);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe(DELIVERED);
  expect(mockReadSts).toHaveBeenCalledWith('MISTRAL_API_KEY');
  await expect(readServerSecret('UNENROLLED', 'env-only')).resolves.toBe('env-only');
  expect(mockReadSts).toHaveBeenCalledTimes(1);

  installFor(PRODUCTION_TARGET);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe('env-key');
  expect(mockReadSts).toHaveBeenCalledTimes(1);
});

it('enrolls the internal API secret only when the app names it', async () => {
  installFor(PRODUCTION_TARGET, ['MISTRAL_API_KEY']);
  await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
  expect(mockReadSts).not.toHaveBeenCalled();

  installFor(PRODUCTION_TARGET, ['INTERNAL_API_SECRET']);
  await expect(readInternalApiSecret()).resolves.toBe(DELIVERED);
  expect(mockReadSts).toHaveBeenCalledWith('INTERNAL_API_SECRET');
});

describe('optional names', () => {
  const OPTIONAL = 'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID';

  function installOptional(): void {
    installFor(PRODUCTION_TARGET, ['INTERNAL_API_SECRET'], { optionalNames: [OPTIONAL] });
  }

  it('is selected and answers the environment value while the bundle reports it missing', async () => {
    installOptional();
    mockReadSts.mockImplementation(async key => {
      if (key === OPTIONAL) throw new SecretUnavailableError('missing');
      return DELIVERED;
    });

    expect(serverSecretFromSts(OPTIONAL)).toBe(true);
    await expect(readServerSecret(OPTIONAL, 'env-metadata-id')).resolves.toBe('env-metadata-id');
    expect(mockReadSts).toHaveBeenCalledWith(OPTIONAL);
  });

  it('adopts the STS value on the first bundle that holds it', async () => {
    installOptional();
    await expect(readServerSecret(OPTIONAL, 'env-metadata-id')).resolves.toBe(DELIVERED);
  });

  it('keeps a bundle outage fatal', async () => {
    installOptional();
    const error = new SecretUnavailableError('unavailable');
    mockReadSts.mockRejectedValue(error);
    await expect(readServerSecret(OPTIONAL, 'env-metadata-id')).rejects.toBe(error);
  });
});

describe('snapshot reads', () => {
  it('reads a pair from one transport snapshot', async () => {
    mockReadMany.mockResolvedValue({
      values: { PAIR_ID: 'id-value', PAIR_SECRET: 'secret-value' },
      missing: new Set(),
    });
    installFor(PRODUCTION_TARGET, ['PAIR_ID', 'PAIR_SECRET'], { requireCompleteBundle: true });

    await expect(readServerSecrets(['PAIR_ID', 'PAIR_SECRET'])).resolves.toEqual([
      'id-value',
      'secret-value',
    ]);
    expect(mockReadMany).toHaveBeenCalledTimes(1);
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('answers an optional name the snapshot reports missing from the environment', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, PAIR_OPTIONAL: 'env-optional-id' });
    mockReadMany.mockResolvedValue({
      values: { PAIR_SECRET: 'secret-value' },
      missing: new Set(['PAIR_OPTIONAL']),
    });
    installFor(PRODUCTION_TARGET, ['PAIR_SECRET'], { optionalNames: ['PAIR_OPTIONAL'] });

    await expect(readServerSecrets(['PAIR_OPTIONAL', 'PAIR_SECRET'])).resolves.toEqual([
      'env-optional-id',
      'secret-value',
    ]);
    expect(mockReadMany).toHaveBeenCalledTimes(1);
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('leaves the optional name out of the complete-bundle check', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, PAIR_OPTIONAL: 'env-optional-id' });
    mockReadMany.mockResolvedValue({
      values: { PAIR_SECRET: 'secret-value' },
      missing: new Set(['PAIR_OPTIONAL']),
    });
    installFor(PRODUCTION_TARGET, ['PAIR_SECRET'], {
      requireCompleteBundle: true,
      optionalNames: ['PAIR_OPTIONAL'],
    });

    // The transport is built with the required set only: an absent optional value cannot fail
    // the complete-bundle check of the deployment.
    await expect(readServerSecrets(['PAIR_OPTIONAL', 'PAIR_SECRET'])).resolves.toEqual([
      'env-optional-id',
      'secret-value',
    ]);
    expect(mockCreateTransportReader).toHaveBeenCalledWith(new Set(['PAIR_SECRET']));
  });

  it('fails a required name the snapshot marks missing', async () => {
    mockReadMany.mockResolvedValue({
      values: { PAIR_ID: 'id-value' },
      missing: new Set(['PAIR_SECRET']),
    });
    installFor(PRODUCTION_TARGET, ['PAIR_ID', 'PAIR_SECRET']);

    await expect(readServerSecrets(['PAIR_ID', 'PAIR_SECRET'])).rejects.toMatchObject({
      reason: 'missing',
    });
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('fails closed when the snapshot does not grant an optional name', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, PAIR_OPTIONAL: 'env-optional-id' });
    mockReadMany.mockResolvedValue({
      values: { PAIR_SECRET: 'secret-value' },
      missing: new Set(),
    });
    installFor(PRODUCTION_TARGET, ['PAIR_SECRET'], { optionalNames: ['PAIR_OPTIONAL'] });

    // An ungranted name is a configuration failure: the environment value must not stand in,
    // unlike an explicitly missing (granted, unpublished) one.
    await expect(readServerSecrets(['PAIR_OPTIONAL', 'PAIR_SECRET'])).rejects.toMatchObject({
      reason: 'not_granted',
    });
    expect(mockReadSts).not.toHaveBeenCalled();
  });
});

describe('lazyStsSecretReader', () => {
  it('shares one load between concurrent first reads', async () => {
    const load = jest.fn(async () => mockTransportReader);
    const read = lazyStsSecretReader(load, 1_000);
    await expect(Promise.all([read('A'), read('B')])).resolves.toEqual([DELIVERED, DELIVERED]);
    await read('C');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('forgets a failed load so the next read starts a new one', async () => {
    const failure = new Error('chunk load failed');
    const load = jest
      .fn<Promise<typeof mockTransportReader>, []>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(mockTransportReader);
    const read = lazyStsSecretReader(load, 1_000);
    await expect(read('A')).rejects.toBe(failure);
    await expect(read('A')).resolves.toBe(DELIVERED);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('fails a load that outlasts its bound and forgets it', async () => {
    jest.useFakeTimers();
    const load = jest
      .fn<Promise<typeof mockTransportReader>, []>()
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue(mockTransportReader);
    const read = lazyStsSecretReader(load, 1_000);
    const first = read('A').catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(await first).toEqual(new Error('The STS secret transport did not load in time'));
    expect(jest.getTimerCount()).toBe(0);
    await expect(read('A')).resolves.toBe(DELIVERED);
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('the STS read failure marks', () => {
  it('are shared with another module instance of the reader', async () => {
    let other: typeof StsSecretReadFailure | undefined;
    // Next.js loads the instrumentation and a route as separate module instances.
    await jest.isolateModulesAsync(async () => {
      other = await import('@kilocode/web-shared/lib/sts-secret-read-failure');
    });
    if (other === undefined) throw new Error('Expected an isolated module instance');

    const loaded = new Error('The STS secret transport did not load in time');
    markStsTransportLoadFailure(loaded);
    expect(other.stsSecretReadFailureReason(loaded)).toBe('load');

    const replaced = new Error('The Web token signer is not configured');
    other.markStsSecretReadFailure(replaced, 'config');
    expect(stsSecretReadFailureReason(replaced)).toBe('config');

    // A config error from the other layer's own class instance is classified without instanceof.
    const misconfigured = new other.StsSecretReadConfigError('no STS environment for this build');
    expect(stsSecretReadFailureReason(misconfigured)).toBe('config');
  });
});

describe('the STS read failure signal', () => {
  // Error text, cause, name and the secret's name and values must never reach the signal.
  const DETAIL = 'sentinel-error-detail';
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;

  const signal = (reason: string) => [JSON.stringify({ event: 'sts_secret_read_failed', reason })];
  const FORBIDDEN = [DETAIL, DELIVERED, 'env-only-secret', 'INTERNAL_API_SECRET', 'Error'];

  function expectNoDetail(): void {
    const emitted = JSON.stringify(warn.mock.calls);
    for (const forbidden of FORBIDDEN) {
      expect(emitted).not.toContain(forbidden);
    }
  }

  function clientError(reason: unknown): Error {
    return Object.assign(new Error(DETAIL, { cause: new Error(DETAIL) }), {
      name: 'SecretUnavailableError',
      reason,
    });
  }

  beforeEach(() => {
    resetReportWindowsForTest();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    installFor(PRODUCTION_TARGET, ['INTERNAL_API_SECRET']);
  });

  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  it.each(['missing', 'not_granted', 'denied', 'unavailable'])(
    'emits the client reason %s once and rethrows the same error',
    async reason => {
      const error = clientError(reason);
      mockReadSts.mockRejectedValue(error);
      await expect(readInternalApiSecret()).rejects.toBe(error);
      expect(warn.mock.calls).toEqual([signal(reason)]);
      expectNoDetail();
    }
  );

  it('emits config when the deployment read is misconfigured', async () => {
    const error = new StsSecretReadConfigError(DETAIL);
    mockReadSts.mockRejectedValue(error);
    await expect(readInternalApiSecret()).rejects.toBe(error);
    expect(warn.mock.calls).toEqual([signal('config')]);
    expectNoDetail();
  });

  it.each([
    ['an error without a client reason', new TypeError(DETAIL)],
    ['an error whose reason is not allowlisted', clientError(DETAIL)],
    ['a thrown non-error', DETAIL],
  ])('emits transport for %s', async (_case, error) => {
    mockReadSts.mockRejectedValue(error);
    await expect(readInternalApiSecret()).rejects.toBe(error);
    expect(warn.mock.calls).toEqual([signal('transport')]);
    expectNoDetail();
  });

  it('emits load when the transport module does not load', async () => {
    const failure = new Error(DETAIL);
    const read = createStsSecretRead({
      names: new Set(['INTERNAL_API_SECRET']),
      readSts: lazyStsSecretReader(() => Promise.reject(failure), 1_000),
    });
    await expect(read('INTERNAL_API_SECRET', 'env-only-secret')).rejects.toBe(failure);
    expect(warn.mock.calls).toEqual([signal('load')]);
    expectNoDetail();
  });

  it('reports each reason at most once per window', async () => {
    mockReadSts.mockRejectedValue(clientError('unavailable'));
    for (let i = 0; i < 5; i += 1) await expect(readInternalApiSecret()).rejects.toThrow();
    mockReadSts.mockRejectedValue(clientError('denied'));
    await expect(readInternalApiSecret()).rejects.toThrow();
    expect(warn.mock.calls).toEqual([signal('unavailable'), signal('denied')]);

    now.mockReturnValue(1_000_000 + REPORT_WINDOW_MS - 1);
    mockReadSts.mockRejectedValue(clientError('unavailable'));
    await expect(readInternalApiSecret()).rejects.toThrow();
    expect(warn).toHaveBeenCalledTimes(2);

    now.mockReturnValue(1_000_000 + REPORT_WINDOW_MS);
    await expect(readInternalApiSecret()).rejects.toThrow();
    expect(warn.mock.calls).toEqual([
      signal('unavailable'),
      signal('denied'),
      signal('unavailable'),
    ]);
  });
});
