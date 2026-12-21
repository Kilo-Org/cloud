import 'server-only';

import { get } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import type { FactoryBlobStore } from './instructions';

export async function factoryBlobStore(): Promise<FactoryBlobStore> {
  const storeId = process.env.FACTORY_BLOB_STORE_ID?.trim();
  if (!storeId) {
    throw new Error('Factory Blob requires a dedicated store ID and managed OIDC');
  }
  const oidcToken = await getVercelOidcToken();
  if (!oidcToken.trim()) throw new Error('Factory Blob requires managed OIDC');
  const options = { storeId, oidcToken };

  return {
    async get(key) {
      const blob = await get(key, {
        ...options,
        access: 'private',
        useCache: false,
        abortSignal: AbortSignal.timeout(10_000),
      });
      return blob?.statusCode === 200 ? blob.stream : null;
    },
  };
}
