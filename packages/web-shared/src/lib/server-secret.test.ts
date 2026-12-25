import {
  getSecretUnavailableReason,
  installServerSecretRead,
  isRetryableSecretUnavailableError,
  isSecretUnavailableError,
  readServerSecret,
  readServerSecrets,
} from './server-secret';

const name = 'PROVIDER_FIXTURE_KEY';
const legacyName = 'LEGACY_PROVIDER_FIXTURE_KEY';
const originalRead = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  jest.restoreAllMocks();
});

it.each(['', ' \t\r\n'])(
  'rejects unavailable selected value %j without reading env',
  async value => {
    const readLegacy = jest.fn(() => 'legacy-credential');
    jest.replaceProperty(process, 'env', {
      ...process.env,
      get [legacyName]() {
        return readLegacy();
      },
    });
    const read = jest.fn(async () => value);
    installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));

    await expect(readServerSecret(name, () => process.env[legacyName] ?? '')).rejects.toMatchObject(
      {
        reason: 'missing',
        retryable: false,
      }
    );
    expect(readLegacy).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledWith(name, '');
  }
);

it.each(['', '  legacy\r\ncredential  '])('preserves the legacy alias bytes %j', async value => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.replaceProperty(process, 'env', {
    ...process.env,
    [name]: 'not-the-legacy-alias',
    [legacyName]: value,
  });
  await expect(readServerSecret(name, () => process.env[legacyName] ?? '')).resolves.toBe(value);
});

describe('secret unavailable classification', () => {
  function secretError(fields: { reason?: unknown; retryable?: unknown }) {
    return Object.assign(new Error('secret fixture'), {
      name: 'SecretUnavailableError',
      ...fields,
    });
  }

  it.each(['missing', 'not_granted', 'denied', 'unavailable'])(
    'extracts the canonical reason %s',
    reason => {
      expect(getSecretUnavailableReason(secretError({ reason, retryable: false }))).toBe(reason);
    }
  );

  it('extracts the reason through a wrapped cause chain', () => {
    const wrapped = new Error('query failed', {
      cause: new Error('setup failed', {
        cause: secretError({ reason: 'unavailable', retryable: true }),
      }),
    });
    expect(isSecretUnavailableError(wrapped)).toBe(true);
    expect(getSecretUnavailableReason(wrapped)).toBe('unavailable');
    expect(isRetryableSecretUnavailableError(wrapped)).toBe(true);
  });

  it('ignores errors that are not secret unavailable errors or carry an unknown reason', () => {
    expect(isSecretUnavailableError(new Error('unrelated'))).toBe(false);
    expect(getSecretUnavailableReason(new Error('unrelated'))).toBeUndefined();
    expect(getSecretUnavailableReason(secretError({ reason: 'other' }))).toBeUndefined();
    expect(isRetryableSecretUnavailableError(new Error('unrelated'))).toBe(false);
  });

  it('finds a secret error wrapped in seven cause links', () => {
    let error: Error = secretError({ reason: 'unavailable', retryable: true });
    for (let depth = 0; depth < 7; depth++) error = new Error('wrapper', { cause: error });
    expect(isSecretUnavailableError(error)).toBe(true);
    expect(getSecretUnavailableReason(error)).toBe('unavailable');
    expect(isRetryableSecretUnavailableError(error)).toBe(true);
  });

  it('does not walk more than eight cause links', () => {
    let error: Error = secretError({ reason: 'unavailable', retryable: true });
    for (let depth = 0; depth < 8; depth++) error = new Error('wrapper', { cause: error });
    expect(isSecretUnavailableError(error)).toBe(false);
    expect(getSecretUnavailableReason(error)).toBeUndefined();
    expect(isRetryableSecretUnavailableError(error)).toBe(false);
  });

  it.each([
    { reason: 'missing', retryable: false, expected: false },
    { reason: 'not_granted', retryable: false, expected: false },
    { reason: 'denied', retryable: false, expected: false },
    { reason: 'unavailable', retryable: true, expected: true },
    { reason: 'unavailable', retryable: false, expected: false },
    { reason: 'denied', retryable: true, expected: false },
    { reason: 'missing', retryable: true, expected: false },
    { reason: 'not_granted', retryable: true, expected: false },
    { reason: 'unavailable', retryable: undefined, expected: true },
    { reason: undefined, retryable: true, expected: true },
    { reason: undefined, retryable: false, expected: false },
    { reason: undefined, retryable: undefined, expected: false },
  ])(
    'classifies reason=$reason retryable=$retryable as retryable=$expected',
    ({ reason, retryable, expected }) => {
      expect(isRetryableSecretUnavailableError(secretError({ reason, retryable }))).toBe(expected);
    }
  );

  it('overrides retryable=true for a not_granted secret error wrapped in a cause chain', () => {
    const wrapped = new Error('setup failed', {
      cause: secretError({ reason: 'not_granted', retryable: true }),
    });
    expect(isRetryableSecretUnavailableError(wrapped)).toBe(false);
  });
});

describe('readServerSecrets', () => {
  const first = 'PAIR_FIXTURE_ID';
  const second = 'PAIR_FIXTURE_SECRET';

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      [first]: 'env-pair-id',
      [second]: 'env-pair-secret',
    });
  });

  it('reads every selected name from one snapshot call, with its environment fallbacks', async () => {
    const many = jest.fn(async () => ['sts-pair-id', 'sts-pair-secret']);
    const read = Object.assign(
      jest.fn(async (key: string) => `single-${key}`),
      {
        fromSts: (key: string) => key === first || key === second,
        many,
      }
    );
    installServerSecretRead(read);

    await expect(readServerSecrets([first, second])).resolves.toEqual([
      'sts-pair-id',
      'sts-pair-secret',
    ]);
    expect(many).toHaveBeenCalledTimes(1);
    expect(many).toHaveBeenCalledWith([first, second], ['env-pair-id', 'env-pair-secret']);
    expect(read).not.toHaveBeenCalled();
  });

  it('fails a selected name the snapshot delivers empty as missing', async () => {
    const read = Object.assign(
      jest.fn(async (key: string) => `single-${key}`),
      {
        fromSts: (key: string) => key === first || key === second,
        many: jest.fn(async () => ['', 'sts-pair-secret']),
      }
    );
    installServerSecretRead(read);

    await expect(readServerSecrets([first, second])).rejects.toMatchObject({
      reason: 'missing',
      retryable: false,
    });
    expect(read).not.toHaveBeenCalled();
  });

  it('returns an optional name the snapshot delivers empty without failing the pair', async () => {
    const read = Object.assign(
      jest.fn(async (key: string) => `single-${key}`),
      {
        fromSts: (key: string) => key === first || key === second,
        optional: (key: string) => key === first,
        many: jest.fn(async () => ['', 'sts-pair-secret']),
      }
    );
    installServerSecretRead(read);

    await expect(readServerSecrets([first, second])).resolves.toEqual(['', 'sts-pair-secret']);
  });

  it('keeps the single reads for a deployment that selects none of the names', async () => {
    const read = jest.fn(async (_key: string, envValue: string) => envValue);
    installServerSecretRead(Object.assign(read, { fromSts: () => false, many: jest.fn() }));

    await expect(readServerSecrets([first, second])).resolves.toEqual([
      'env-pair-id',
      'env-pair-secret',
    ]);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
