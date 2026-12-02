// The transport module is replaced by a factory that counts its own evaluation, so these tests see
// whether the STS/OIDC module graph was loaded at all, not only whether a function was called.
let mockTransportLoads = 0;
const mockReadSts = jest.fn<Promise<string>, [string]>();
jest.mock('@kilocode/web-shared/lib/sts-secret-transport', () => {
  mockTransportLoads += 1;
  return { createVercelStsSecretReader: () => mockReadSts };
});

import {
  REPORT_WINDOW_MS,
  resetReportWindowsForTest,
} from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { StsSecretReadConfigError } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import {
  createStsSecretRead,
  installStsSecretRead,
  lazyStsSecretReader,
} from './sts-secret-reader';

const DELIVERED = 'sts-delivered-secret';
const originalEnv = process.env;

const PRODUCTION_TARGET = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const STAGING_TARGET = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
const PREVIEW_TARGET = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' };

/** Install for a deployment target: enrollment is computed from the labels at install time. */
function installFor(
  target: Record<string, string>,
  productionNames: readonly string[] = [],
  customStagingNames: readonly string[] = []
): void {
  const saved = process.env;
  process.env = { ...saved, ...target };
  try {
    installStsSecretRead(productionNames, { customStagingNames });
  } finally {
    process.env = saved;
  }
}

beforeEach(() => {
  process.env = { ...originalEnv, INTERNAL_API_SECRET: 'env-only-secret' };
  mockReadSts.mockReset();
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
  installFor(PRODUCTION_TARGET);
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
  installFor(PRODUCTION_TARGET);
  const error = new Error('STS denied the bundle request for this workload');
  mockReadSts.mockRejectedValue(error);
  await expect(readInternalApiSecret()).rejects.toBe(error);
});

it('enrolls nothing, not even the internal API secret, on a plain preview target', async () => {
  installFor(PREVIEW_TARGET, ['MISTRAL_API_KEY'], ['UTS_BROWSER_COHORT_KEY']);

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

  installFor(PRODUCTION_TARGET, ['MISTRAL_API_KEY']);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe(DELIVERED);
  expect(mockReadSts).toHaveBeenCalledWith('MISTRAL_API_KEY');
  await expect(readServerSecret('UNENROLLED', 'env-only')).resolves.toBe('env-only');
  expect(mockReadSts).toHaveBeenCalledTimes(1);

  installFor(PRODUCTION_TARGET);
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe('env-key');
  expect(mockReadSts).toHaveBeenCalledTimes(1);
});

it('enrolls custom-staging names only on the exact staging custom environment', async () => {
  installFor(STAGING_TARGET, ['MISTRAL_API_KEY'], ['UTS_BROWSER_COHORT_KEY']);
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY', 'env-key')).resolves.toBe(DELIVERED);
  expect(mockReadSts).toHaveBeenCalledWith('UTS_BROWSER_COHORT_KEY');
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe('env-key');

  installFor(PREVIEW_TARGET, ['MISTRAL_API_KEY'], ['UTS_BROWSER_COHORT_KEY']);
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY', 'env-key')).resolves.toBe('env-key');
  expect(mockReadSts).toHaveBeenCalledTimes(1);

  installFor(PRODUCTION_TARGET, ['MISTRAL_API_KEY'], ['UTS_BROWSER_COHORT_KEY']);
  await expect(readServerSecret('UTS_BROWSER_COHORT_KEY', 'env-key')).resolves.toBe('env-key');
  await expect(readServerSecret('MISTRAL_API_KEY', 'env-key')).resolves.toBe(DELIVERED);
  expect(mockReadSts).toHaveBeenCalledTimes(2);
});

describe('lazyStsSecretReader', () => {
  it('shares one load between concurrent first reads', async () => {
    const load = jest.fn(async () => mockReadSts);
    const read = lazyStsSecretReader(load, 1_000);
    await expect(Promise.all([read('A'), read('B')])).resolves.toEqual([DELIVERED, DELIVERED]);
    await read('C');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('forgets a failed load so the next read starts a new one', async () => {
    const failure = new Error('chunk load failed');
    const load = jest
      .fn<Promise<typeof mockReadSts>, []>()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(mockReadSts);
    const read = lazyStsSecretReader(load, 1_000);
    await expect(read('A')).rejects.toBe(failure);
    await expect(read('A')).resolves.toBe(DELIVERED);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('fails a load that outlasts its bound and forgets it', async () => {
    jest.useFakeTimers();
    const load = jest
      .fn<Promise<typeof mockReadSts>, []>()
      .mockReturnValueOnce(new Promise(() => undefined))
      .mockResolvedValue(mockReadSts);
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
    installFor(PRODUCTION_TARGET);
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
