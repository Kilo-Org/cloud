import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import { kfactoryBlobStore } from './blob';
import { KFactoryBlobConfigurationError } from './blob-store';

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

it('combines a caller abort signal with the delete timeout', async () => {
  const controller = new AbortController();
  const store = await kfactoryBlobStore();
  await store.delete('instructions/version', { signal: controller.signal });

  const deleteOptions = jest.mocked(del).mock.calls[0]?.[1];
  expect(deleteOptions?.abortSignal).toBeInstanceOf(AbortSignal);
  expect(deleteOptions?.abortSignal?.aborted).toBe(false);
  controller.abort();
  expect(deleteOptions?.abortSignal?.aborted).toBe(true);
});

it('never calls Blob when the managed identity is missing, even with a static token', async () => {
  process.env.BLOB_READ_WRITE_TOKEN = 'unused-static-fixture';
  jest.mocked(getVercelOidcToken).mockRejectedValue(new Error('OIDC unavailable'));
  await expect(kfactoryBlobStore()).rejects.toThrow('OIDC unavailable');
  expect(put).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(del).not.toHaveBeenCalled();
});

it('never tries the SDK default store when the dedicated store ID is missing', async () => {
  delete process.env.FACTORY_BLOB_STORE_ID;
  process.env.BLOB_STORE_ID = 'unrelated-store';
  await expect(kfactoryBlobStore()).rejects.toBeInstanceOf(KFactoryBlobConfigurationError);
  expect(getVercelOidcToken).not.toHaveBeenCalled();
});
