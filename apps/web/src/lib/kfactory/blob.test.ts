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

it('routes private reads through a non-production Blob API override', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    FACTORY_BLOB_STORE_ID: 'store_fixture',
    VERCEL_BLOB_API_URL: 'http://localhost:4310',
  });
  const store = await kfactoryBlobStore();
  await store.get('content/version');

  expect(get).toHaveBeenCalledWith(
    'http://localhost:4310/content/version',
    expect.objectContaining({
      storeId: 'store_fixture',
      oidcToken: 'oidc-fixture',
      access: 'private',
      useCache: false,
    })
  );
});

it('ignores the Blob API override in production', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'production',
    FACTORY_BLOB_STORE_ID: 'store_fixture',
    VERCEL_BLOB_API_URL: 'http://localhost:4310',
  });
  const store = await kfactoryBlobStore();
  await store.get('content/version');

  expect(get).toHaveBeenCalledWith(
    'content/version',
    expect.objectContaining({ storeId: 'store_fixture', oidcToken: 'oidc-fixture' })
  );
});
