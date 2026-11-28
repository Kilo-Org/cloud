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
import { readOptionalServerSecret, readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  StsSecretReadConfigError,
  StsSecretReadError,
  stsSecretReadFailureReason,
  type StsSecretReadFailureReason,
} from '@kilocode/web-shared/lib/sts-secret-read-failure';
import {
  createSelectedSecretRead,
  installSelectedSecretRead,
  lazyStsSecretReader,
  secretsSource,
  serverSecretsFromSts,
} from './sts-secret-reader';

const DELIVERED = 'sts-delivered-secret';
const ENV_VALUE = 'env-only-secret';

beforeEach(() => {
  delete process.env.SECRETS_SOURCE;
  process.env.INTERNAL_API_SECRET = ENV_VALUE;
  mockReadSts.mockReset();
  mockReadSts.mockResolvedValue(DELIVERED);
  globalThis.__kilocodeServerSecretRead = undefined;
});

afterEach(() => {
  delete process.env.SECRETS_SOURCE;
  delete process.env.INTERNAL_API_SECRET;
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.useRealTimers();
});

function clientError(reason: unknown, detail = 'client error detail'): Error {
  return Object.assign(new Error(detail, { cause: new Error(detail) }), {
    name: 'SecretUnavailableError',
    reason,
  });
}

describe('secretsSource', () => {
  it.each([
    [undefined, 'env'],
    ['env', 'env'],
    ['sts', 'sts'],
  ] as const)('maps %j to %s', (value, expected) => {
    expect(secretsSource(value)).toBe(expected);
  });

  it.each(['', 'STS', 'Env', 'secrets-store', 'infisical'])('refuses %j', value => {
    expect(() => secretsSource(value)).toThrow('SECRETS_SOURCE must be either "env" or "sts"');
  });
});

describe('serverSecretsFromSts', () => {
  it.each(['sts', 'secrets-store'])(
    'is false without the installed read, whatever SECRETS_SOURCE says (%s)',
    source => {
      process.env.SECRETS_SOURCE = source;
      expect(serverSecretsFromSts()).toBe(false);
    }
  );

  it('follows the selector once the read is installed', () => {
    installSelectedSecretRead('web');
    expect(serverSecretsFromSts()).toBe(false);
    process.env.SECRETS_SOURCE = 'sts';
    expect(serverSecretsFromSts()).toBe(true);
    process.env.SECRETS_SOURCE = 'secrets-store';
    expect(() => serverSecretsFromSts()).toThrow('SECRETS_SOURCE must be either');
  });
});

// One test owns the module-load counter: jest evaluates a mocked module once per registry, so the
// order of reads inside it is the discriminator.
it('loads the STS transport only on the first STS read, and once', async () => {
  installSelectedSecretRead('web');
  expect(mockTransportLoads).toBe(0);

  await expect(readInternalApiSecret()).resolves.toBe(ENV_VALUE);
  process.env.SECRETS_SOURCE = 'env';
  await expect(readServerSecret('INTERNAL_API_SECRET')).resolves.toBe(ENV_VALUE);
  process.env.SECRETS_SOURCE = 'secrets-store';
  await expect(readInternalApiSecret()).rejects.toThrow('SECRETS_SOURCE must be either');
  expect(serverSecretsFromSts).toThrow('SECRETS_SOURCE must be either');
  expect(mockTransportLoads).toBe(0);

  process.env.SECRETS_SOURCE = 'sts';
  await expect(
    Promise.all([readInternalApiSecret(), readServerSecret('STRIPE_SECRET_KEY')])
  ).resolves.toEqual([DELIVERED, DELIVERED]);
  await expect(readInternalApiSecret()).resolves.toBe(DELIVERED);
  expect(mockTransportLoads).toBe(1);
  expect(mockReadSts.mock.calls).toEqual([
    ['INTERNAL_API_SECRET'],
    ['STRIPE_SECRET_KEY'],
    ['INTERNAL_API_SECRET'],
  ]);
});

it('fails an STS read without the environment value when the transport read rejects', async () => {
  installSelectedSecretRead('web');
  process.env.SECRETS_SOURCE = 'sts';
  mockReadSts.mockRejectedValue(clientError('denied'));
  await expect(readInternalApiSecret()).rejects.toMatchObject({ reason: 'denied' });
});

describe('createSelectedSecretRead', () => {
  const env = jest.fn<string, [string]>(name => `env:${name}`);

  beforeEach(() => {
    env.mockClear();
  });

  function selected(source: string, project: 'web' | 'ai-gateway' = 'web') {
    return createSelectedSecretRead({ project, source: () => source, env, readSts: mockReadSts });
  }

  it('reads the requested name from the environment only, on env', async () => {
    await expect(selected('env')('INTERNAL_API_SECRET', false)).resolves.toBe(
      'env:INTERNAL_API_SECRET'
    );
    expect(env.mock.calls).toEqual([['INTERNAL_API_SECRET']]);
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('preserves environment exceptions without consulting STS', async () => {
    const failure = new Error('environment failure');
    env.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(selected('env')('INTERNAL_API_SECRET', false)).rejects.toBe(failure);
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('reads the requested name from STS only, on sts', async () => {
    await expect(selected('sts')('INTERNAL_API_SECRET', false)).resolves.toBe(DELIVERED);
    expect(mockReadSts.mock.calls).toEqual([['INTERNAL_API_SECRET']]);
    expect(env).not.toHaveBeenCalled();
  });

  it.each(['SLACK_SIGNING_SECRET', 'LINEAR_WEBHOOK_SECRET'] as const)(
    'rejects blank %s from STS without changing env behavior',
    async name => {
      env.mockReturnValueOnce('');
      await expect(selected('env')(name, false)).resolves.toBe('');
      expect(mockReadSts).not.toHaveBeenCalled();
      env.mockClear();

      for (const blank of ['', '   ']) {
        mockReadSts.mockResolvedValueOnce(blank);
        await expect(selected('sts')(name, false)).rejects.toMatchObject({ reason: 'config' });
      }
      expect(env).not.toHaveBeenCalled();
      await expect(selected('sts')(name, false)).resolves.toBe(DELIVERED);
    }
  );

  it('refuses a name outside the project list on sts, before any STS request', async () => {
    // CRON_SECRET is a web secret; the AI gateway never reads it.
    await expect(selected('sts', 'ai-gateway')('CRON_SECRET', true)).rejects.toMatchObject({
      reason: 'config',
    });
    expect(mockReadSts).not.toHaveBeenCalled();
    expect(env).not.toHaveBeenCalled();
  });

  it('keeps the environment value of a name outside the project list on env', async () => {
    await expect(selected('env', 'ai-gateway')('CRON_SECRET', false)).resolves.toBe(
      'env:CRON_SECRET'
    );
  });

  it('answers an STS missing with an empty value to an optional read only', async () => {
    mockReadSts.mockRejectedValue(clientError('missing'));
    await expect(selected('sts')('NEVERBOUNCE_API_KEY', true)).resolves.toBe('');
    await expect(selected('sts')('NEVERBOUNCE_API_KEY', false)).rejects.toMatchObject({
      reason: 'missing',
    });
    expect(env).not.toHaveBeenCalled();
  });

  it.each(['not_granted', 'denied', 'unavailable'])(
    'rejects an optional read when STS answers %s',
    async reason => {
      mockReadSts.mockRejectedValue(clientError(reason));
      await expect(selected('sts')('NEVERBOUNCE_API_KEY', true)).rejects.toMatchObject({
        reason,
      });
      expect(env).not.toHaveBeenCalled();
    }
  );
});

describe('readServerSecret and readOptionalServerSecret', () => {
  it('read the environment when no read is installed, whatever SECRETS_SOURCE says', async () => {
    process.env.SECRETS_SOURCE = 'sts';
    await expect(readServerSecret('INTERNAL_API_SECRET')).resolves.toBe(ENV_VALUE);
    await expect(readOptionalServerSecret('INTERNAL_API_SECRET')).resolves.toBe(ENV_VALUE);
    expect(mockReadSts).not.toHaveBeenCalled();
  });

  it('pass optional to the installed read', async () => {
    installSelectedSecretRead('web');
    process.env.SECRETS_SOURCE = 'sts';
    mockReadSts.mockRejectedValue(clientError('missing'));
    await expect(readOptionalServerSecret('NEVERBOUNCE_API_KEY')).resolves.toBe('');
    await expect(readServerSecret('NEVERBOUNCE_API_KEY')).rejects.toMatchObject({
      reason: 'missing',
    });
  });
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
  // Neither the rejection nor the signal should expose the source error or secret details.
  const DETAIL = 'sentinel-error-detail';
  let warn: jest.SpyInstance;
  let now: jest.SpyInstance;

  const signal = (reason: string) => [JSON.stringify({ event: 'sts_secret_read_failed', reason })];
  const FORBIDDEN = [DETAIL, DELIVERED, ENV_VALUE, 'INTERNAL_API_SECRET', 'NEVERBOUNCE', 'Error'];

  function expectNoDetail(): void {
    const emitted = JSON.stringify(warn.mock.calls);
    for (const forbidden of FORBIDDEN) {
      expect(emitted).not.toContain(forbidden);
    }
  }

  async function expectRedacted(
    read: Promise<string>,
    reason: StsSecretReadFailureReason
  ): Promise<void> {
    const failure: unknown = await read.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StsSecretReadError);
    expect(failure).toMatchObject({ message: 'STS secret read failed', reason });
    expect(failure).not.toHaveProperty('cause');
    expect(stsSecretReadFailureReason(failure)).toBe(reason);
  }

  beforeEach(() => {
    resetReportWindowsForTest();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    installSelectedSecretRead('web');
  });

  afterEach(() => {
    warn.mockRestore();
    now.mockRestore();
  });

  it.each([undefined, 'env'])(
    'stays silent on the %s source, whatever STS answers',
    async source => {
      if (source !== undefined) process.env.SECRETS_SOURCE = source;
      mockReadSts.mockRejectedValue(clientError('denied', DETAIL));
      await expect(readInternalApiSecret()).resolves.toBe(ENV_VALUE);
      expect(mockReadSts).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    }
  );

  it.each(['missing', 'not_granted', 'denied', 'unavailable'] as const)(
    'preserves client reason %s in the rejection and signal',
    async reason => {
      process.env.SECRETS_SOURCE = 'sts';
      mockReadSts.mockRejectedValue(clientError(reason, DETAIL));
      await expectRedacted(readInternalApiSecret(), reason);
      expect(warn.mock.calls).toEqual([signal(reason)]);
      expectNoDetail();
    }
  );

  it('stays silent when an optional read answers an STS missing with an empty value', async () => {
    process.env.SECRETS_SOURCE = 'sts';
    mockReadSts.mockRejectedValue(clientError('missing', DETAIL));
    await expect(readOptionalServerSecret('NEVERBOUNCE_API_KEY')).resolves.toBe('');
    expect(warn).not.toHaveBeenCalled();
  });

  it('emits config for a deployment, selector or project mismatch', async () => {
    process.env.SECRETS_SOURCE = 'sts';
    mockReadSts.mockRejectedValue(new StsSecretReadConfigError(DETAIL));
    await expectRedacted(readInternalApiSecret(), 'config');

    resetReportWindowsForTest();
    process.env.SECRETS_SOURCE = 'secrets-store';
    await expect(readInternalApiSecret()).rejects.toThrow('SECRETS_SOURCE must be either');

    resetReportWindowsForTest();
    globalThis.__kilocodeServerSecretRead = undefined;
    installSelectedSecretRead('ai-gateway');
    process.env.SECRETS_SOURCE = 'sts';
    await expectRedacted(readServerSecret('CRON_SECRET'), 'config');
    expect(warn.mock.calls).toEqual([signal('config'), signal('config'), signal('config')]);
    expectNoDetail();
  });

  it('does not expose an exception while reading the source selector', async () => {
    const read = createSelectedSecretRead({
      project: 'web',
      source: () => {
        throw new Error(DETAIL);
      },
      env: () => ENV_VALUE,
      readSts: mockReadSts,
    });
    await expectRedacted(read('INTERNAL_API_SECRET', false), 'config');
    expect(mockReadSts).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([signal('config')]);
    expectNoDetail();
  });

  it.each([
    ['an error without a client reason', new TypeError(DETAIL)],
    ['an error whose reason is not allowlisted', clientError(DETAIL, DETAIL)],
    [
      'an error whose reason throws',
      Object.defineProperty(new Error(DETAIL), 'reason', {
        get() {
          throw new Error(DETAIL);
        },
      }),
    ],
    ['a thrown non-error', DETAIL],
  ])('emits transport for %s', async (_case, error) => {
    process.env.SECRETS_SOURCE = 'sts';
    mockReadSts.mockRejectedValue(error);
    await expectRedacted(readInternalApiSecret(), 'transport');
    expect(warn.mock.calls).toEqual([signal('transport')]);
    expectNoDetail();
  });

  it('emits load when the transport module does not load', async () => {
    const failure = new Error(DETAIL);
    const read = createSelectedSecretRead({
      project: 'web',
      source: () => 'sts',
      env: () => ENV_VALUE,
      readSts: lazyStsSecretReader(() => Promise.reject(failure), 1_000),
    });
    await expectRedacted(read('INTERNAL_API_SECRET', false), 'load');
    expect(warn.mock.calls).toEqual([signal('load')]);
    expectNoDetail();
  });

  it('reports each reason at most once per window', async () => {
    process.env.SECRETS_SOURCE = 'sts';
    mockReadSts.mockRejectedValue(clientError('unavailable', DETAIL));
    for (let i = 0; i < 5; i += 1) await expect(readInternalApiSecret()).rejects.toThrow();
    mockReadSts.mockRejectedValue(clientError('denied', DETAIL));
    await expect(readInternalApiSecret()).rejects.toThrow();
    expect(warn.mock.calls).toEqual([signal('unavailable'), signal('denied')]);

    now.mockReturnValue(1_000_000 + REPORT_WINDOW_MS - 1);
    mockReadSts.mockRejectedValue(clientError('unavailable', DETAIL));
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
