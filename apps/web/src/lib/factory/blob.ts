import 'server-only';

import { del, get, put } from '@vercel/blob';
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
    async put(key, instructions) {
      await put(key, instructions, {
        ...options,
        access: 'private',
        contentType: 'text/plain; charset=utf-8',
        addRandomSuffix: false,
        allowOverwrite: false,
        abortSignal: AbortSignal.timeout(10_000),
      });
    },
    async get(key) {
      const blob = await get(key, {
        ...options,
        access: 'private',
        useCache: false,
        abortSignal: AbortSignal.timeout(10_000),
      });
      return blob?.statusCode === 200 ? blob.stream : null;
    },
    async delete(key) {
      await del(key, { ...options, abortSignal: AbortSignal.timeout(10_000) });
    },
  };
}
