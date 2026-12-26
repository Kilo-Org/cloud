import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import { kfactoryBlobStore } from './blob';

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

it('forwards the caller abort signal to the Blob delete request', async () => {
  const store = await kfactoryBlobStore();
  const controller = new AbortController();
  const deletion = store.delete('instructions/version', { signal: controller.signal });
  controller.abort();
  await deletion;

  const options = jest.mocked(del).mock.calls[0]?.[1] as unknown as { abortSignal?: AbortSignal };
  expect(options.abortSignal).toBeInstanceOf(AbortSignal);
  expect(options.abortSignal?.aborted).toBe(true);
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
  await expect(kfactoryBlobStore()).rejects.toThrow('dedicated store ID');
  expect(getVercelOidcToken).not.toHaveBeenCalled();
});
