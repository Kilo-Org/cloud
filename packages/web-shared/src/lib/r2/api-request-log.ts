import {
  DeleteObjectsCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import type { ApiRequestLogBlob } from '@kilocode/db/schema-types';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import {
  sanitizedErrorDiagnostics,
  type SanitizedErrorDiagnostics,
} from '@kilocode/web-shared/lib/r2/error-diagnostics';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';

export {
  apiRequestLogBlobKey,
  apiRequestLogBlobSchema,
  type ApiRequestLogBlob,
  type EnkryptRequestLog,
} from '@kilocode/db/schema-types';

let storageBucket: string | undefined;

function requireEnvVariable(name: string): string {
  const value = getEnvVariable(name);
  if (!value) {
    throw new Error(`${name} environment variable is required`);
  }
  return value;
}

async function apiRequestLogCredentials() {
  const [accessKeyId, secretAccessKey] = await readServerSecrets([
    'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
    'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
  ]);
  if (!accessKeyId) {
    throw new Error('R2_API_REQUEST_LOG_ACCESS_KEY_ID environment variable is required');
  }
  if (!secretAccessKey) {
    throw new Error('R2_API_REQUEST_LOG_SECRET_ACCESS_KEY environment variable is required');
  }
  return { accessKeyId, secretAccessKey };
}

const getRequestLogClient = createR2ClientReader(apiRequestLogCredentials);

/**
 * Resolved on first use rather than at import, so missing configuration only
 * affects request logging instead of every module importing the gateway.
 */
function getStorageBucket(): string {
  storageBucket ??= requireEnvVariable('R2_API_REQUEST_LOG_BUCKET_NAME');
  return storageBucket;
}

/** Returns sanitized upload failure diagnostics, or null when the blob was stored. */
export async function uploadApiRequestLogBlob(
  key: string,
  { request, response, response_truncated, error, enkrypt }: Omit<ApiRequestLogBlob, 'version'>
): Promise<SanitizedErrorDiagnostics | null> {
  try {
    const bucket = getStorageBucket();
    const client = await getRequestLogClient();
    const body = {
      version: 2,
      request,
      response,
      ...(response_truncated ? { response_truncated } : {}),
      error,
      ...(enkrypt?.length ? { enkrypt } : {}),
    } satisfies ApiRequestLogBlob;
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: JSON.stringify(body),
        ContentType: 'application/json; charset=utf-8',
      })
    );
    return null;
  } catch (uploadError) {
    return sanitizedErrorDiagnostics(uploadError);
  }
}

/** Returns null when the object does not exist. */
export async function getApiRequestLogBlob(key: string): Promise<string | null> {
  try {
    const bucket = getStorageBucket();
    const client = await getRequestLogClient();
    const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return (await result.Body?.transformToString('utf-8')) ?? null;
  } catch (error) {
    if (error instanceof NoSuchKey) {
      return null;
    }
    throw error;
  }
}

const DELETE_OBJECTS_MAX_KEYS = 1_000;

function isMissingDeleteError(code: string | undefined): boolean {
  return code === 'NoSuchKey' || code === 'NotFound';
}

/**
 * Deletes request/response log blobs in chunked batches. Already-missing keys
 * count as success so retries after partial progress are idempotent.
 */
export async function deleteApiRequestLogBlobs(
  keys: string[],
  options?: { signal?: AbortSignal }
): Promise<void> {
  if (keys.length === 0) return;
  const bucket = getStorageBucket();
  const client = await getRequestLogClient();

  for (let start = 0; start < keys.length; start += DELETE_OBJECTS_MAX_KEYS) {
    const chunk = keys.slice(start, start + DELETE_OBJECTS_MAX_KEYS);
    const response = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {
          Objects: chunk.map(Key => ({ Key })),
          Quiet: true,
        },
      }),
      options?.signal ? { abortSignal: options.signal } : undefined
    );

    const failure = response.Errors?.find(error => !isMissingDeleteError(error.Code));
    if (failure) {
      const error = new Error(
        `Failed to delete API request log object ${failure.Key ?? '(unknown)'}: ${failure.Code ?? 'UnknownError'}`
      );
      error.name = failure.Code ?? 'DeleteObjectsError';
      throw error;
    }
  }
}
