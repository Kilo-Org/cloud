import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { getMissingSnowflakeEnvKeys, resolveSnowflakeConfig } from './snowflake';

const legacyName = 'SNOWFLAKE_PRIVATE_KEY_PEM';
const enrolledName = 'WEB_SNOWFLAKE_PRIVATE_KEY_PEM';
const configEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  SNOWFLAKE_ACCOUNT_HOST: 'https://account.snowflake.invalid/',
  SNOWFLAKE_JWT_ACCOUNT_IDENTIFIER: 'account',
  SNOWFLAKE_USERNAME: 'USER',
  SNOWFLAKE_ROLE: 'ROLE',
  SNOWFLAKE_WAREHOUSE: 'WAREHOUSE',
  SNOWFLAKE_DATABASE: 'DATABASE',
  SNOWFLAKE_SCHEMA: 'SCHEMA',
  SNOWFLAKE_PUBLIC_KEY_FINGERPRINT: 'fixture-fingerprint',
};

const originalReader = globalThis.__kilocodeServerSecretRead;

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalReader;
  jest.restoreAllMocks();
});

it('preserves the legacy environment name and PEM normalization', async () => {
  jest.replaceProperty(process, 'env', {
    ...configEnv,
    [legacyName]: 'legacy\\npem',
    [enrolledName]: 'not the legacy lookup',
  });

  await expect(resolveSnowflakeConfig()).resolves.toMatchObject({
    accountHost: 'account.snowflake.invalid',
    privateKeyPem: 'legacy\npem',
    publicKeyFingerprint: 'SHA256:fixture-fingerprint',
  });
});

it('uses the enrolled alias without requiring the legacy environment value', async () => {
  jest.replaceProperty(process, 'env', configEnv);
  const read = jest.fn(async () => 'enrolled\\npem');
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === enrolledName })
  );

  expect(getMissingSnowflakeEnvKeys()).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  await expect(resolveSnowflakeConfig()).resolves.toMatchObject({ privateKeyPem: 'enrolled\npem' });
  expect(read).toHaveBeenCalledWith(enrolledName, '');
});

it.each(['empty', 'denied'])(
  'rejects a selected %s key without using legacy bytes',
  async failure => {
    jest.replaceProperty(process, 'env', { ...configEnv, [legacyName]: 'legacy-pem' });
    const read = jest.fn<Promise<string>, []>();
    if (failure === 'empty') read.mockResolvedValue('');
    else read.mockRejectedValue(new Error('credential unavailable'));
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === enrolledName })
    );

    await expect(resolveSnowflakeConfig()).rejects.toThrow();
    expect(read).toHaveBeenCalledWith(enrolledName, '');
  }
);
