import {
  DeleteObjectsCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { z } from 'zod';
import type { ApiRequestLog2 } from '@kilocode/db/schema';
import { ENKRYPT_GUARDRAIL_DIRECTIONS } from '@kilocode/usage-contracts';
import {
  EnkryptScanKindSchema,
  EnkryptScanPartSchema,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/report';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2ClientReader } from '@kilocode/web-shared/lib/r2/create-client-reader';
import {
  sanitizedErrorDiagnostics,
  type SanitizedErrorDiagnostics,
} from '@kilocode/web-shared/lib/r2/error-diagnostics';
import { readServerSecrets } from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';

export class ApiRequestLogStorageNotConfiguredError extends Error {
  override name = 'ApiRequestLogStorageNotConfiguredError';
}

const enkryptRequestLogSchema = z.object({
  guardrail: z.enum(ENKRYPT_GUARDRAIL_DIRECTIONS),
  scan: EnkryptScanKindSchema,
  part: EnkryptScanPartSchema,
  /** Which of the input part's chunks the call scanned; each chunk is scanned by its own calls. */
  chunk: z.object({ index: z.number(), count: z.number() }).optional(),
  request: z.object({
    text: z.string(),
    detectors: z.record(z.string(), z.unknown()),
    user_metadata: z.object({ organization_id: z.string() }),
  }),
  response: z.string().nullable(),
  response_truncated: z.boolean().optional(),
  status_code: z.number().nullable(),
  error: z.string().nullable(),
});

export type EnkryptRequestLog = z.infer<typeof enkryptRequestLogSchema>;

export const apiRequestLogBlobSchema = z.object({
  version: z.literal(2),
  request: z.record(z.string(), z.unknown()),
  response: z.string().nullable(),
  /** The stored response is a prefix; this does not indicate an upstream error. */
  response_truncated: z.boolean().optional(),
  error: z.record(z.string(), z.unknown()).nullable(),
  enkrypt: z.array(enkryptRequestLogSchema).optional(),
});

export type ApiRequestLogBlob = z.infer<typeof apiRequestLogBlobSchema>;

/** `YYYY/MM/DD/<id>.json`, using the UTC date of `created_at`. */
export function apiRequestLogBlobKey({
  id,
  created_at,
}: Pick<ApiRequestLog2, 'id' | 'created_at'>): string {
  const date = new Date(created_at).toISOString().slice(0, 10).replaceAll('-', '/');
  return `${date}/${id}.json`;
}

const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

function requireEnvVariable(name: string): string {
  const value = getEnvVariable(name);
  if (!value) {
    throw new ApiRequestLogStorageNotConfiguredError(`${name} environment variable is required`);
  }
  return value;
}

async function apiRequestLogCredentials() {
  let accessKeyId: string;
  let secretAccessKey: string;
  try {
    [accessKeyId, secretAccessKey] = await readServerSecrets([
      'R2_API_REQUEST_LOG_ACCESS_KEY_ID',
      'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY',
    ]);
  } catch (error) {
    if (!TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))) {
      throw new ApiRequestLogStorageNotConfiguredError(
        'API request log storage credentials are unavailable',
        { cause: error }
      );
    }
    throw error;
  }
  if (!accessKeyId) {
    throw new ApiRequestLogStorageNotConfiguredError(
      'R2_API_REQUEST_LOG_ACCESS_KEY_ID environment variable is required'
    );
  }
  if (!secretAccessKey) {
    throw new ApiRequestLogStorageNotConfiguredError(
      'R2_API_REQUEST_LOG_SECRET_ACCESS_KEY environment variable is required'
    );
  }
  return { accessKeyId, secretAccessKey };
}

const getRequestLogClient = createR2ClientReader(async () => {
  if (!getEnvVariable('R2_ACCOUNT_ID')) {
    throw new ApiRequestLogStorageNotConfiguredError(
      'R2_ACCOUNT_ID environment variable is required'
    );
  }
  return apiRequestLogCredentials();
});

/**
 * Resolved on use rather than at import, so missing configuration only
 * affects request logging instead of every module importing the gateway.
 */
function getStorageBucket(): string {
  return requireEnvVariable('R2_API_REQUEST_LOG_BUCKET_NAME');
}

/** Resolves bucket and credentials without sending a storage request. */
export async function assertApiRequestLogStorageConfigured(): Promise<void> {
  getStorageBucket();
  await getRequestLogClient();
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

type DeleteObjectsResponse = {
  Errors?: Array<{ Key?: string; Code?: string }>;
};

async function sendDeleteObjects(
  client: Awaited<ReturnType<typeof getRequestLogClient>>,
  bucket: string,
  keys: string[],
  signal: AbortSignal | undefined
): Promise<DeleteObjectsResponse | null> {
  return await client.send(
    new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: {
        Objects: keys.map(Key => ({ Key })),
        Quiet: true,
      },
    }),
    signal ? { abortSignal: signal } : undefined
  );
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
    const response = await sendDeleteObjects(client, bucket, chunk, options?.signal);
    if (!response) continue;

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
