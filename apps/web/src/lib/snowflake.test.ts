import { generateKeyPairSync } from 'node:crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  executeSnowflakeStatement,
  getMissingSnowflakeEnvKeys,
  resolveSnowflakeConfig,
  type SnowflakeConfig,
} from './snowflake';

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

describe('Snowflake outbound response diagnostics', () => {
  const marker = 'synthetic-snowflake-response-marker';
  const statusUrl = '/api/v2/statements/fixture';
  const pending = () => Response.json({ statementStatusUrl: statusUrl }, { status: 202 });
  const firstPartition = () =>
    Response.json({
      statementStatusUrl: statusUrl,
      resultSetMetaData: { partitionInfo: [{}, {}] },
      data: [['first']],
    });

  let config: SnowflakeConfig;
  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const env = process.env;
    process.env = {
      ...configEnv,
      [legacyName]: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    };
    try {
      const resolved = await resolveSnowflakeConfig();
      if (!resolved) throw new Error('Fixture Snowflake configuration is missing');
      config = resolved;
    } finally {
      process.env = env;
    }
  });

  it.each([
    [
      [new Response(marker, { status: 403, statusText: marker })],
      'Snowflake statement failed (403)',
    ],
    [[pending(), new Response(marker, { status: 503 })], 'Snowflake poll failed (503)'],
    [
      [firstPartition(), new Response(marker, { status: 502 })],
      'Snowflake partition 1 failed (502)',
    ],
    [[new Response(marker)], 'Snowflake returned an invalid response'],
    [[new Response(marker, { status: 202 })], 'Snowflake returned an invalid response'],
    [[pending(), new Response(marker)], 'Snowflake returned an invalid response'],
    [[firstPartition(), new Response(marker)], 'Snowflake returned an invalid response'],
    [[pending(), Response.json({ message: marker })], 'Snowflake async query failed'],
    [
      [Response.json({ statementStatusUrl: { marker } }, { status: 202 })],
      'Snowflake returned an invalid response',
    ],
    [
      [Response.json({ statementStatusUrl: `https://${marker}.invalid` }, { status: 202 })],
      'Snowflake returned unexpected poll host',
    ],
  ] as const)('reports fixed errors for invalid responses', async (responses, message) => {
    const request = jest.spyOn(globalThis, 'fetch');
    for (const response of responses) request.mockResolvedValueOnce(response);

    const result = executeSnowflakeStatement({ config, statement: 'SELECT 1' });
    await expect(result).rejects.toHaveProperty('message', message);
    await expect(result).rejects.not.toHaveProperty('cause');
  });

  it('preserves rows returned across polling and partition fetches', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(pending())
      .mockResolvedValueOnce(firstPartition())
      .mockResolvedValueOnce(Response.json({ data: [['second']] }));

    await expect(executeSnowflakeStatement({ config, statement: 'SELECT 1' })).resolves.toEqual([
      ['first'],
      ['second'],
    ]);
  });
});
