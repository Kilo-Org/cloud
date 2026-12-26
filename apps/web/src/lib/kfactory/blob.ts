import 'server-only';

import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import { withTimeout } from '@kilocode/worker-utils/timeout';
import { KFactoryBlobConfigurationError, type KFactoryBlobStore } from './blob-store';

const OIDC_TIMEOUT_MS = 5_000;
const BLOB_OPERATION_TIMEOUT_MS = 10_000;

export async function kfactoryBlobStore(): Promise<KFactoryBlobStore> {
  const storeId = process.env.FACTORY_BLOB_STORE_ID?.trim();
  if (!storeId) {
    throw new KFactoryBlobConfigurationError(
      'KFactory Blob requires a dedicated store ID and managed OIDC'
    );
  }
  const oidcToken = await withTimeout(
    getVercelOidcToken(),
    OIDC_TIMEOUT_MS,
    'KFactory Blob OIDC token request timed out'
  );
  if (!oidcToken.trim()) {
    throw new KFactoryBlobConfigurationError('KFactory Blob requires managed OIDC');
  }
  const options = { storeId, oidcToken };

  return {
    async put(key, text) {
      await put(key, text, {
        ...options,
        access: 'private',
        contentType: 'text/plain; charset=utf-8',
        addRandomSuffix: false,
        allowOverwrite: false,
        abortSignal: AbortSignal.timeout(BLOB_OPERATION_TIMEOUT_MS),
      });
    },
    async get(key) {
      const blob = await get(key, {
        ...options,
        access: 'private',
        useCache: false,
        abortSignal: AbortSignal.timeout(BLOB_OPERATION_TIMEOUT_MS),
      });
      return blob?.statusCode === 200 ? blob.stream : null;
    },
    async delete(key, deleteOptions) {
      const timeout = AbortSignal.timeout(BLOB_OPERATION_TIMEOUT_MS);
      const abortSignal = deleteOptions?.signal
        ? AbortSignal.any([timeout, deleteOptions.signal])
        : timeout;
      await del(key, { ...options, abortSignal });
    },
  };
}
