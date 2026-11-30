import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type * as R2ClientModule from '@kilocode/web-shared/lib/r2/client';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

const mockCreateR2Client = jest.fn((credentials: R2Credentials) => ({ credentials }));
jest.mock('@kilocode/web-shared/lib/r2/create-client', () => ({
  createR2Client: (credentials: R2Credentials) => mockCreateR2Client(credentials),
}));

/** Loads client.ts fresh with its settings that are not secrets present. */
function loadClientModule(): typeof R2ClientModule {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-account',
    R2_ACCESS_KEY_ID: 'test-access-key-id',
    R2_CLI_SESSIONS_BUCKET_NAME: 'test-cli-sessions',
    R2_SECRET_ACCESS_KEY: 'env-secret',
  });
  let loaded: typeof R2ClientModule | undefined;
  jest.isolateModules(() => {
    // A fresh module instance, so each test observes what its load reads.
    loaded = jest.requireActual<typeof R2ClientModule>('@kilocode/web-shared/lib/r2/client');
  });
  if (!loaded) throw new Error('r2/client.ts did not load');
  return loaded;
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  mockCreateR2Client.mockClear();
  jest.restoreAllMocks();
});

describe('getR2Client', () => {
  it('reads no secret at import and the secret access key on first use', async () => {
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(
      async () => 'sts-secret'
    );
    installServerSecretRead(read);

    const { getR2Client } = loadClientModule();
    expect(read).not.toHaveBeenCalled();

    await expect(getR2Client()).resolves.toEqual({
      credentials: { accessKeyId: 'test-access-key-id', secretAccessKey: 'sts-secret' },
    });
    expect(read.mock.calls).toEqual([['R2_SECRET_ACCESS_KEY', 'env-secret']]);
  });

  it('loads without the secret access key and fails the first request instead', async () => {
    installServerSecretRead(async () => '');

    const { getR2Client } = loadClientModule();
    await expect(getR2Client()).rejects.toThrow(
      'R2_SECRET_ACCESS_KEY environment variable is required'
    );
    expect(mockCreateR2Client).not.toHaveBeenCalled();
  });

  it('rejects when the secret read fails', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    const { getR2Client } = loadClientModule();
    await expect(getR2Client()).rejects.toThrow('STS unavailable');
    expect(mockCreateR2Client).not.toHaveBeenCalled();
  });
});
