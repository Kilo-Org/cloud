import { installServerSecretRead, readServerSecret, readServerSecrets } from './server-secret';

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
