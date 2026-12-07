import {
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3ServiceException,
  type S3Client,
} from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2Client } from '@kilocode/web-shared/lib/r2/create-client';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { after } from 'next/server';

export type AiProviderMetadataBucket = {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

type ArchiveLogContext = Record<string, string>;

let lastClient: { accessKeyId: string; secretAccessKey: string; client: S3Client } | undefined;

function getClient({ accessKeyId, secretAccessKey }: AiProviderMetadataBucket): S3Client {
  if (lastClient?.accessKeyId !== accessKeyId || lastClient.secretAccessKey !== secretAccessKey) {
    lastClient = {
      accessKeyId,
      secretAccessKey,
      client: createR2Client({ accessKeyId, secretAccessKey }),
    };
  }
  return lastClient.client;
}

/** The object holding the metadata of one `microdollar_usage` row. */
export function aiProviderMetadataKey(usageId: string): string {
  return `${usageId}.json`;
}

/**
 * The bucket name when capture is configured, or undefined. A request uses this to decide whether
 * to capture at all, synchronously as it always did: STS supplying either key half counts as
 * configured. Both halves are read only when an object is written or read.
 */
export function aiProviderMetadataBucketName(logSource: string): string | undefined {
  const accountId = getEnvVariable('R2_ACCOUNT_ID');
  const bucket = getEnvVariable('R2_AI_PROVIDER_METADATA_BUCKET_NAME');
  const accessKeyIdConfigured =
    serverSecretFromSts('R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID') ||
    Boolean(getEnvVariable('R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID'));
  const secretAccessKeyConfigured =
    serverSecretFromSts('R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY') ||
    Boolean(getEnvVariable('R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY'));
  if (!accountId || !bucket || !accessKeyIdConfigured || !secretAccessKeyConfigured) {
    console.debug(`[${logSource}] capture disabled: missing configuration`, {
      accountConfigured: Boolean(accountId),
      bucketConfigured: Boolean(bucket),
      accessKeyIdConfigured,
      secretAccessKeyConfigured,
    });
    return undefined;
  }
  return bucket;
}

/**
 * The access key id, from STS when the deployment enrolls it. The Web policy grants it before the
 * manager holds its value, so an enrolled read answers `missing` until the paired rotation lands;
 * the deployment's environment value serves that window, and the STS value wins from the first
 * bundle that holds it. Any other failure stays fatal.
 */
async function readAccessKeyId(): Promise<string> {
  try {
    return await readServerSecret('R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID');
  } catch (error) {
    if (stsSecretReadFailureReason(error) !== 'missing') throw error;
    return getEnvVariable('R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID');
  }
}

/**
 * The credentials, or undefined when the access key id or the secret access key is unset. A
 * missing key has always switched capture off without an error. Both halves are read per request,
 * so a rotated pair takes effect without a redeploy.
 */
async function readBucketCredentials(
  logSource: string
): Promise<Pick<AiProviderMetadataBucket, 'accessKeyId' | 'secretAccessKey'> | undefined> {
  const accessKeyId = await readAccessKeyId();
  const secretAccessKey = await readServerSecret('R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY');
  if (!accessKeyId || !secretAccessKey) {
    console.debug(`[${logSource}] capture disabled: missing configuration`, {
      accessKeyIdConfigured: Boolean(accessKeyId),
      secretAccessKeyConfigured: Boolean(secretAccessKey),
    });
    return undefined;
  }
  return { accessKeyId, secretAccessKey };
}

/** The shared AI provider metadata bucket, or undefined when any of its settings is missing. */
export async function getAiProviderMetadataBucket(
  logSource: string
): Promise<AiProviderMetadataBucket | undefined> {
  const bucket = aiProviderMetadataBucketName(logSource);
  if (!bucket) return undefined;
  const credentials = await readBucketCredentials(logSource);
  return credentials && { bucket, ...credentials };
}

/**
 * Uploads one JSON object after the response. The secret access key is read at upload time, and a
 * missing key skips the upload as missing configuration always did. `body` runs at upload time, so
 * it can include what the response observed after scheduling. Failures, a failed key read
 * included, are reported without the object, the raw error, or credentials, and never reach the
 * caller.
 */
export function scheduleAiProviderMetadataArchive({
  bucket,
  logSource,
  logContext,
  key,
  body,
}: {
  bucket: string;
  logSource: string;
  logContext: ArchiveLogContext;
  key: string;
  body: () => string | Promise<string>;
}): void {
  const reportFailure = (stage: 'registration' | 'upload', error: unknown) =>
    errorExceptInTest(`[${logSource}] failed to archive metadata`, {
      ...logContext,
      bucket,
      stage,
      errorType: error instanceof Error ? error.name : 'unknown',
      ...(error instanceof S3ServiceException
        ? {
            httpStatusCode: error.$metadata.httpStatusCode,
            requestId: error.$metadata.requestId,
            attempts: error.$metadata.attempts,
          }
        : {}),
    });

  try {
    console.debug(`[${logSource}] scheduling archive`, { ...logContext, bucket });
    after(async () => {
      try {
        const credentials = await readBucketCredentials(logSource);
        if (!credentials) return;
        const serializedBody = await body();
        await getClient({ bucket, ...credentials }).send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: serializedBody,
            ContentType: 'application/json',
          })
        );
        console.debug(`[${logSource}] archived metadata`, { ...logContext, bucket });
      } catch (error) {
        reportFailure('upload', error);
      }
    });
  } catch (error) {
    reportFailure('registration', error);
  }
}

export type AiProviderMetadataObject =
  | { status: 'not-configured' }
  | { status: 'not-found' }
  | { status: 'found'; body: string };

export async function readAiProviderMetadata(
  usageId: string,
  logSource: string
): Promise<AiProviderMetadataObject> {
  const target = await getAiProviderMetadataBucket(logSource);
  if (!target) return { status: 'not-configured' };
  try {
    const result = await getClient(target).send(
      new GetObjectCommand({ Bucket: target.bucket, Key: aiProviderMetadataKey(usageId) })
    );
    const body = await result.Body?.transformToString('utf-8');
    return body === undefined ? { status: 'not-found' } : { status: 'found', body };
  } catch (error) {
    if (error instanceof NoSuchKey) return { status: 'not-found' };
    throw error;
  }
}
