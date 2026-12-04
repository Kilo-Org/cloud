import { installServerSecretRead, readServerSecret } from './server-secret';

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
