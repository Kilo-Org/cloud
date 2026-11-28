import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type * as R2ClientModule from '@kilocode/web-shared/lib/r2/client';

type CredentialProvider = () => Promise<{ accessKeyId: string; secretAccessKey: string }>;

const mockCreateR2Client = jest.fn((credentials: CredentialProvider) => ({ credentials }));
jest.mock('@kilocode/web-shared/lib/r2/create-client', () => ({
  createR2Client: (credentials: CredentialProvider) => mockCreateR2Client(credentials),
}));

/** Loads client.ts fresh with its settings that are not secrets present. */
function loadClientModule(): typeof R2ClientModule {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-account',
    R2_CLI_SESSIONS_BUCKET_NAME: 'test-cli-sessions',
  });
  let loaded: typeof R2ClientModule | undefined;
  jest.isolateModules(() => {
    // A fresh module instance, so each test observes what its load reads.
    loaded = jest.requireActual<typeof R2ClientModule>('@kilocode/web-shared/lib/r2/client');
  });
  if (!loaded) throw new Error('r2/client.ts did not load');
  return loaded;
}

function credentialProvider(): CredentialProvider {
  const provider = mockCreateR2Client.mock.calls.at(-1)?.[0];
  if (!provider) throw new Error('createR2Client was not called');
  return provider;
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  mockCreateR2Client.mockClear();
  jest.restoreAllMocks();
});

describe('r2Client', () => {
  it('reads no access key at import and both keys as required secrets on first use', async () => {
    const read = jest.fn<ReturnType<ServerSecretRead>, Parameters<ServerSecretRead>>(
      async name => `${name}-value`
    );
    installServerSecretRead(read);

    loadClientModule();
    expect(read).not.toHaveBeenCalled();

    await expect(credentialProvider()()).resolves.toEqual({
      accessKeyId: 'R2_ACCESS_KEY_ID-value',
      secretAccessKey: 'R2_SECRET_ACCESS_KEY-value',
    });
    expect(read.mock.calls).toEqual([
      ['R2_ACCESS_KEY_ID', false],
      ['R2_SECRET_ACCESS_KEY', false],
    ]);
  });

  it('loads without the access keys and fails the first request instead', async () => {
    installServerSecretRead(async name => (name === 'R2_ACCESS_KEY_ID' ? '' : 'secret'));

    expect(() => loadClientModule()).not.toThrow();
    await expect(credentialProvider()()).rejects.toThrow('R2_ACCESS_KEY_ID is required');
  });

  it('rejects when a key read fails', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    loadClientModule();
    await expect(credentialProvider()()).rejects.toThrow('STS unavailable');
  });
});
