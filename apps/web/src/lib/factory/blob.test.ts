import { get } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import { factoryBlobStore } from './blob';

jest.mock('@vercel/blob', () => ({ get: jest.fn() }));
jest.mock('@vercel/oidc', () => ({ getVercelOidcToken: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', { ...process.env, FACTORY_BLOB_STORE_ID: 'store_fixture' });
  jest.mocked(getVercelOidcToken).mockResolvedValue('oidc-fixture');
});

afterEach(() => jest.restoreAllMocks());

it('uses only explicit managed OIDC in the configured private store', async () => {
  process.env.BLOB_READ_WRITE_TOKEN = 'unused-static-fixture';
  const store = await factoryBlobStore();
  await store.get('instructions/version');

  const identity = { storeId: 'store_fixture', oidcToken: 'oidc-fixture' };
  expect(get).toHaveBeenCalledWith(
    'instructions/version',
    expect.objectContaining({
      ...identity,
      access: 'private',
      useCache: false,
    })
  );
  expect(jest.mocked(get).mock.calls[0]?.[1]).not.toHaveProperty('token');
});

it('never calls Blob when the managed identity is missing, even with a static token', async () => {
  process.env.BLOB_READ_WRITE_TOKEN = 'unused-static-fixture';
  jest.mocked(getVercelOidcToken).mockRejectedValue(new Error('OIDC unavailable'));
  await expect(factoryBlobStore()).rejects.toThrow('OIDC unavailable');
  expect(get).not.toHaveBeenCalled();
});

it('never tries the SDK default store when the dedicated store ID is missing', async () => {
  delete process.env.FACTORY_BLOB_STORE_ID;
  process.env.BLOB_STORE_ID = 'unrelated-store';
  await expect(factoryBlobStore()).rejects.toThrow('dedicated store ID');
  expect(getVercelOidcToken).not.toHaveBeenCalled();
});
