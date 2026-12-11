import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as R2ClientModule from '@kilocode/web-shared/lib/r2/client';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

const mockCreateR2Client = jest.fn((credentials: R2Credentials) => ({ credentials }));
jest.mock('@kilocode/web-shared/lib/r2/create-client', () => ({
  createR2Client: (credentials: R2Credentials) => mockCreateR2Client(credentials),
}));

/**
 * Loads client.ts fresh with its settings that are not secrets present. The key pair is not one of
 * them: the module reads it per request.
 */
function loadClientModule(
  overrides: Record<string, string | undefined> = {}
): typeof R2ClientModule {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    R2_ACCOUNT_ID: 'test-account',
    R2_ACCESS_KEY_ID: 'test-access-key-id',
    R2_CLI_SESSIONS_BUCKET_NAME: 'test-cli-sessions',
    R2_SECRET_ACCESS_KEY: 'env-secret',
    ...overrides,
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
  it('reads no key at import and both halves on first use', async () => {
    const read = jest.fn(async (_name: string, _envValue: string) => 'sts-secret');
    installServerSecretRead(read);

    const { getR2Client } = loadClientModule();
    expect(read).not.toHaveBeenCalled();

    await expect(getR2Client()).resolves.toEqual({
      credentials: { accessKeyId: 'sts-secret', secretAccessKey: 'sts-secret' },
    });
    expect(read.mock.calls).toEqual([
      ['R2_ACCESS_KEY_ID', 'test-access-key-id'],
      ['R2_SECRET_ACCESS_KEY', 'env-secret'],
    ]);
  });

  it('loads without the access key id and fails the first request instead', async () => {
    installServerSecretRead(async name => (name === 'R2_ACCESS_KEY_ID' ? '' : 'sts-secret'));

    const { getR2Client } = loadClientModule({ R2_ACCESS_KEY_ID: undefined });
    await expect(getR2Client()).rejects.toThrow(
      'R2_ACCESS_KEY_ID environment variable is required'
    );
    expect(mockCreateR2Client).not.toHaveBeenCalled();
  });

  it('loads without the secret access key and fails the first request instead', async () => {
    installServerSecretRead(async name => (name === 'R2_ACCESS_KEY_ID' ? 'sts-key-id' : ''));

    const { getR2Client } = loadClientModule();
    await expect(getR2Client()).rejects.toThrow(
      'R2_SECRET_ACCESS_KEY environment variable is required'
    );
    expect(mockCreateR2Client).not.toHaveBeenCalled();
  });

  it('uses the pair read for each request, so a rotated key takes effect', async () => {
    let credentials = { accessKeyId: 'first-access-key-id', secretAccessKey: 'first-secret' };
    installServerSecretRead(async name =>
      name === 'R2_ACCESS_KEY_ID' ? credentials.accessKeyId : credentials.secretAccessKey
    );

    const { getR2Client } = loadClientModule();
    await expect(getR2Client()).resolves.toEqual({ credentials: { ...credentials } });

    credentials = { accessKeyId: 'rotated-access-key-id', secretAccessKey: 'rotated-secret' };
    await expect(getR2Client()).resolves.toEqual({ credentials: { ...credentials } });
    expect(mockCreateR2Client).toHaveBeenCalledTimes(2);
  });

  it('reads both halves from one snapshot so a refresh cannot mix a rotated pair', async () => {
    // Each single read moves to the next bundle; a sequential pair read would take the id from
    // one bundle and the secret from the next, which is the SigV4 mismatch this guards against.
    const snapshots: Array<Record<string, string>> = [
      { R2_ACCESS_KEY_ID: 'first-access-key-id', R2_SECRET_ACCESS_KEY: 'first-secret' },
      { R2_ACCESS_KEY_ID: 'rotated-access-key-id', R2_SECRET_ACCESS_KEY: 'rotated-secret' },
    ];
    let next = 0;
    const single = jest.fn(async (key: string) => snapshots[next++ % snapshots.length][key] ?? '');
    const many = jest.fn(async (names: readonly string[]) => {
      const snapshot = snapshots[next++] ?? {};
      return names.map(name => snapshot[name] ?? '');
    });
    installServerSecretRead(Object.assign(single, { fromSts: () => true, many }));

    const { getR2Client } = loadClientModule();
    await expect(getR2Client()).resolves.toEqual({
      credentials: { accessKeyId: 'first-access-key-id', secretAccessKey: 'first-secret' },
    });
    expect(many).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();

    await expect(getR2Client()).resolves.toEqual({
      credentials: { accessKeyId: 'rotated-access-key-id', secretAccessKey: 'rotated-secret' },
    });
    expect(many).toHaveBeenCalledTimes(2);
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
