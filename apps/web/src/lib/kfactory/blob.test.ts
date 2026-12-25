import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import { kfactoryBlobStore } from './blob';
import { KFactoryConfigurationError } from './errors';

jest.mock('@vercel/blob', () => ({ del: jest.fn(), get: jest.fn(), put: jest.fn() }));
jest.mock('@vercel/oidc', () => ({ getVercelOidcToken: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, FACTORY_BLOB_STORE_ID: 'store_fixture' });
  jest.mocked(getVercelOidcToken).mockResolvedValue('oidc-fixture');
});

afterEach(() => jest.restoreAllMocks());

it('uses only explicit managed OIDC in the configured private store', async () => {
  process.env.BLOB_READ_WRITE_TOKEN = 'unused-static-fixture';
  const store = await kfactoryBlobStore();
  await store.put('instructions/version', 'text');
  await store.get('instructions/version');
  await store.delete('instructions/version');

  const identity = { storeId: 'store_fixture', oidcToken: 'oidc-fixture' };
  expect(put).toHaveBeenCalledWith(
    'instructions/version',
    'text',
    expect.objectContaining({
      ...identity,
      access: 'private',
      allowOverwrite: false,
      addRandomSuffix: false,
    })
  );
  expect(get).toHaveBeenCalledWith(
    'instructions/version',
    expect.objectContaining({
      ...identity,
      access: 'private',
      useCache: false,
    })
  );
  expect(del).toHaveBeenCalledWith('instructions/version', expect.objectContaining(identity));
  expect(jest.mocked(put).mock.calls[0]?.[2]).not.toHaveProperty('token');
});

it('never calls Blob when the managed identity is missing, even with a static token', async () => {
  process.env.BLOB_READ_WRITE_TOKEN = 'unused-static-fixture';
  jest.mocked(getVercelOidcToken).mockRejectedValue(new Error('OIDC unavailable'));
  const failure = await kfactoryBlobStore().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(KFactoryConfigurationError);
  expect((failure as Error).message).toBe('OIDC unavailable');
  expect(put).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

it('classifies missing managed OIDC configuration as a configuration error', async () => {
  jest
    .mocked(getVercelOidcToken)
    .mockRejectedValue(
      new Error(
        "The 'x-vercel-oidc-token' header is missing from the request. Do you have the OIDC option enabled in the Vercel project settings?"
      )
    );
  await expect(kfactoryBlobStore()).rejects.toBeInstanceOf(KFactoryConfigurationError);
  expect(put).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

it('keeps transient OIDC token-refresh failures retryable', async () => {
  jest.mocked(getVercelOidcToken).mockRejectedValue(new Error('fetch failed'));
  const failure = await kfactoryBlobStore().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(KFactoryConfigurationError);
  expect((failure as Error).message).toBe('fetch failed');
});

it('never tries the SDK default store when the dedicated store ID is missing', async () => {
  delete process.env.FACTORY_BLOB_STORE_ID;
  process.env.BLOB_STORE_ID = 'unrelated-store';
  await expect(kfactoryBlobStore()).rejects.toThrow('dedicated store ID');
  expect(getVercelOidcToken).not.toHaveBeenCalled();
});
