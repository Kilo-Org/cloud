import 'server-only';

import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import type { KFactoryBlobStore } from './blob-store';
import { invalidateKFactoryTaskContentReads } from './task-content-reads';

function blobGetTarget(key: string): string {
  if (process.env.NODE_ENV === 'production') return key;
  const apiUrl = process.env.VERCEL_BLOB_API_URL?.trim();
  if (!apiUrl) return key;
  return new URL(`/${key}`, apiUrl).toString();
}

export async function kfactoryBlobStore(): Promise<KFactoryBlobStore> {
  const storeId = process.env.FACTORY_BLOB_STORE_ID?.trim();
  if (!storeId) {
    throw new Error('KFactory Blob requires a dedicated store ID and managed OIDC');
  }
  const oidcToken = await getVercelOidcToken();
  if (!oidcToken.trim()) throw new Error('KFactory Blob requires managed OIDC');
  const options = { storeId, oidcToken };
  const apiUrl = process.env.VERCEL_BLOB_API_URL?.trim();
  const namespace = `vercel:${storeId}:${
    process.env.NODE_ENV === 'production' ? '' : (apiUrl ?? '')
  }`;

  const store: KFactoryBlobStore = {
    namespace,
    async put(key, text) {
      await put(key, text, {
        ...options,
        access: 'private',
        contentType: 'text/plain; charset=utf-8',
        addRandomSuffix: false,
        allowOverwrite: false,
        abortSignal: AbortSignal.timeout(10_000),
      });
    },
    async get(key) {
      const blob = await get(blobGetTarget(key), {
        ...options,
        access: 'private',
        useCache: false,
        abortSignal: AbortSignal.timeout(10_000),
      });
      return blob?.statusCode === 200 ? blob.stream : null;
    },
    async delete(key) {
      invalidateKFactoryTaskContentReads({ store, objectKey: key });
      try {
        await del(key, { ...options, abortSignal: AbortSignal.timeout(10_000) });
      } finally {
        invalidateKFactoryTaskContentReads({ store, objectKey: key });
      }
    },
  };
  return store;
}
