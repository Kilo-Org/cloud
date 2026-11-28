import { S3Client } from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

type R2Credentials = { accessKeyId: string; secretAccessKey: string };

/**
 * Creates an S3 client for Cloudflare R2 in the `R2_ACCOUNT_ID` account.
 *
 * R2 is Cloudflare's S3-compatible object storage service. `credentials` is either a fixed pair or
 * a reader of the current pair. The SDK would wrap a reader in its own cache, which keeps a pair
 * without an expiry for the client's lifetime; a provider marked `memoized` is used as given, so
 * the SDK calls the reader once for every request and presigned URL, and each signs with the pair
 * the reader holds now rather than the first one it returned. The reader does its own caching. A
 * failed read fails that request.
 */
export function createR2Client(credentials: R2Credentials | (() => Promise<R2Credentials>)) {
  const accountId = getEnvVariable('R2_ACCOUNT_ID');
  if (!accountId) {
    throw new Error('R2_ACCOUNT_ID environment variable is required');
  }
  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials:
      typeof credentials === 'function'
        ? Object.assign(async () => credentials(), { memoized: true })
        : credentials,
  });
}
