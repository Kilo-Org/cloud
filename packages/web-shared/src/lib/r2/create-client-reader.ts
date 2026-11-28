import type { S3Client } from '@aws-sdk/client-s3';
import { createR2Client, type R2Credentials } from '@kilocode/web-shared/lib/r2/create-client';
import { memoizeLatest } from '@kilocode/web-shared/lib/server-secret';

/** Resolve before sending or presigning: the SDK can ask for credentials more than once while signing. */
export function createR2ClientReader(
  readCredentials: () => Promise<R2Credentials>
): () => Promise<S3Client> {
  const clientFor = memoizeLatest((accessKeyId: string, secretAccessKey: string) =>
    createR2Client({ accessKeyId, secretAccessKey })
  );
  return async () => {
    const { accessKeyId, secretAccessKey } = await readCredentials();
    return clientFor(accessKeyId, secretAccessKey);
  };
}
