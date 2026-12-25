import 'server-only';

import { del, get, put } from '@vercel/blob';
import { getVercelOidcToken } from '@vercel/oidc';
import type { KFactoryBlobStore } from './blob-store';
import { KFactoryConfigurationError } from './errors';

/**
 * Only missing or malformed managed-OIDC configuration is deterministic. Network, timeout, and
 * upstream token-refresh failures must stay retryable instead of becoming configuration stops.
 */
function isOidcConfigurationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    message.includes('x-vercel-oidc-token') ||
    message.includes('OIDC option enabled') ||
    message.includes('project.json not found') ||
    message.includes('project root directory') ||
    message.includes('No project specified') ||
    message.includes('Invalid token') ||
    message.includes('Vercel OIDC token is malformed') ||
    message.includes('Unable to find user data directory')
  );
}

export async function kfactoryBlobStore(): Promise<KFactoryBlobStore> {
  const storeId = process.env.FACTORY_BLOB_STORE_ID?.trim();
  if (!storeId) {
    throw new KFactoryConfigurationError(
      'KFactory Blob requires a dedicated store ID and managed OIDC'
    );
  }
  let oidcToken: string;
  try {
    oidcToken = await getVercelOidcToken();
  } catch (error) {
    if (!isOidcConfigurationError(error)) throw error;
    throw new KFactoryConfigurationError(
      error instanceof Error ? error.message : 'KFactory Blob requires managed OIDC',
      { cause: error }
    );
  }
  if (!oidcToken.trim()) {
    throw new KFactoryConfigurationError('KFactory Blob requires managed OIDC');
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
    async delete(key, deleteOptions) {
      const timeout = AbortSignal.timeout(10_000);
      const abortSignal = deleteOptions?.signal
        ? AbortSignal.any([timeout, deleteOptions.signal])
        : timeout;
      await del(key, { ...options, abortSignal });
    },
  };
}
