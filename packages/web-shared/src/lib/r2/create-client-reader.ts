import type { S3Client } from '@aws-sdk/client-s3';
import { createR2Client, type R2Credentials } from '@kilocode/web-shared/lib/r2/create-client';

/** Resolve before sending or presigning: the SDK can ask for credentials more than once while signing. */
export function createR2ClientReader(
  readCredentials: () => Promise<R2Credentials>
): () => Promise<S3Client> {
  let last: (R2Credentials & { client: S3Client }) | undefined;
  return async () => {
    const { accessKeyId, secretAccessKey } = await readCredentials();
    if (last?.accessKeyId !== accessKeyId || last.secretAccessKey !== secretAccessKey) {
      last = {
        accessKeyId,
        secretAccessKey,
        client: createR2Client({ accessKeyId, secretAccessKey }),
      };
    }
    return last.client;
  };
}
