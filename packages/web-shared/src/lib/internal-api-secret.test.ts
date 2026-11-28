import { installServerSecretRead } from './server-secret';
import type { ServerSecretName } from './server-secret-names';
import { readInternalApiSecret } from './internal-api-secret';

const DELIVERED = 'sts-delivered-secret';
const installedRead = jest.fn<Promise<string>, [ServerSecretName, boolean]>();

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'env-only-secret';
  delete process.env.SECRETS_SOURCE;
  installedRead.mockReset();
  installedRead.mockResolvedValue(DELIVERED);
  globalThis.__kilocodeServerSecretRead = undefined;
});

afterEach(() => {
  delete process.env.INTERNAL_API_SECRET;
  delete process.env.SECRETS_SOURCE;
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('readInternalApiSecret without an installed read (scripts, tests)', () => {
  it.each([undefined, 'env', 'sts', '', 'secrets-store'])(
    'returns the configured value whatever SECRETS_SOURCE says (%j)',
    async source => {
      if (source !== undefined) process.env.SECRETS_SOURCE = source;
      await expect(readInternalApiSecret()).resolves.toBe('env-only-secret');
    }
  );

  it('keeps an unset configured value empty', async () => {
    delete process.env.INTERNAL_API_SECRET;
    await expect(readInternalApiSecret()).resolves.toBe('');
  });
});

describe('readInternalApiSecret with the installed web read', () => {
  beforeEach(() => {
    installServerSecretRead(installedRead);
  });

  it('returns only what the installed read returns, as a required read', async () => {
    await expect(readInternalApiSecret()).resolves.toBe(DELIVERED);
    expect(installedRead.mock.calls).toEqual([['INTERNAL_API_SECRET', false]]);
  });

  it('rejects with the installed read instead of returning the configured value', async () => {
    const error = new Error('STS denied the bundle request for this workload');
    installedRead.mockRejectedValue(error);
    await expect(readInternalApiSecret()).rejects.toBe(error);
  });
});
