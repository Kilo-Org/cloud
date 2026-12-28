import { GetObjectCommand, NoSuchKey, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { createR2Client } from '@kilocode/web-shared/lib/r2/create-client';
import { sanitizedErrorDiagnostics } from '@kilocode/web-shared/lib/r2/error-diagnostics';
import {
  readServerSecrets,
  serverSecretFromSts,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { after } from 'next/server';

export type AiProviderMetadataBucket = {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

type ArchiveLogContext = Record<string, string>;
type BucketCredentials = Pick<AiProviderMetadataBucket, 'accessKeyId' | 'secretAccessKey'>;

const CACHE_TTL_MS = 60_000;
const DEBUG_ENV = 'DEBUG_AI_PROVIDER_METADATA_ARCHIVE';
const ACCESS_KEY_ID = 'R2_AI_PROVIDER_METADATA_ACCESS_KEY_ID';
const SECRET_ACCESS_KEY = 'R2_AI_PROVIDER_METADATA_SECRET_ACCESS_KEY';
const AUTH_ERROR_CODES = new Set([
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'AccessDenied',
  'ExpiredToken',
  'InvalidToken',
  'UnauthorizedException',
]);

let lastClient: { accessKeyId: string; secretAccessKey: string; client: S3Client } | undefined;

type CacheDependencies = {
  env: NodeJS.ProcessEnv;
  secretRead: ServerSecretRead | undefined;
};

let configCache:
  | (CacheDependencies & { expiresAt: number; bucket: string | undefined })
  | undefined;
let credentialsCache:
  | (CacheDependencies & { expiresAt: number; credentials: BucketCredentials })
  | undefined;
let inFlightCredentials:
  | (CacheDependencies & { epoch: number; promise: Promise<BucketCredentials | undefined> })
  | undefined;
let cacheEpoch = 0;

function debugEnabled(): boolean {
  return getEnvVariable(DEBUG_ENV) === 'true';
}

function captureCacheDependencies(): CacheDependencies {
  return { env: process.env, secretRead: globalThis.__kilocodeServerSecretRead };
}

function cacheDependenciesMatch(entry: CacheDependencies): boolean {
  return entry.env === process.env && entry.secretRead === globalThis.__kilocodeServerSecretRead;
}

function isAuthFailure(error: unknown): boolean {
  const diagnostics = sanitizedErrorDiagnostics(error);
  return (
    diagnostics.httpStatusCode === 401 ||
    diagnostics.httpStatusCode === 403 ||
    (diagnostics.errorCode !== undefined && AUTH_ERROR_CODES.has(diagnostics.errorCode)) ||
    AUTH_ERROR_CODES.has(diagnostics.errorType)
  );
}

/** Clears cached configuration, credentials, and the S3 client so the next call reads afresh. */
export function invalidateAiProviderMetadataBucketCache(): void {
  cacheEpoch += 1;
  configCache = undefined;
  credentialsCache = undefined;
  inFlightCredentials = undefined;
  lastClient = undefined;
}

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
  const dependencies = captureCacheDependencies();
  const now = Date.now();
  if (configCache && cacheDependenciesMatch(configCache) && configCache.expiresAt > now) {
    return configCache.bucket;
  }

  const accountId = getEnvVariable('R2_ACCOUNT_ID');
  const bucket = getEnvVariable('R2_AI_PROVIDER_METADATA_BUCKET_NAME');
  const accessKeyIdConfigured =
    serverSecretFromSts(ACCESS_KEY_ID) || Boolean(getEnvVariable(ACCESS_KEY_ID));
  const secretAccessKeyConfigured =
    serverSecretFromSts(SECRET_ACCESS_KEY) || Boolean(getEnvVariable(SECRET_ACCESS_KEY));
  let result: string | undefined;
  if (!accountId || !bucket || !accessKeyIdConfigured || !secretAccessKeyConfigured) {
    if (debugEnabled()) {
      console.debug(`[${logSource}] capture disabled: missing configuration`, {
        accountConfigured: Boolean(accountId),
        bucketConfigured: Boolean(bucket),
        accessKeyIdConfigured,
        secretAccessKeyConfigured,
      });
    }
  } else {
    result = bucket;
  }
  configCache = { ...dependencies, expiresAt: now + CACHE_TTL_MS, bucket: result };
  return result;
}

/**
 * The credentials, or undefined when the access key id or the secret access key is unset. A
 * missing key has always switched capture off without an error. Both halves are read from one
 * bundle snapshot, so a rotation takes effect without a redeploy and never mixes the pair.
 */
async function readBucketCredentials(logSource: string): Promise<BucketCredentials | undefined> {
  const dependencies = captureCacheDependencies();
  const now = Date.now();
  if (
    credentialsCache &&
    cacheDependenciesMatch(credentialsCache) &&
    credentialsCache.expiresAt > now
  ) {
    return credentialsCache.credentials;
  }
  if (
    inFlightCredentials &&
    cacheDependenciesMatch(inFlightCredentials) &&
    inFlightCredentials.epoch === cacheEpoch
  ) {
    return await inFlightCredentials.promise;
  }

  const epoch = cacheEpoch;
  const promise = (async (): Promise<BucketCredentials | undefined> => {
    const [accessKeyId, secretAccessKey] = await readServerSecrets([
      ACCESS_KEY_ID,
      SECRET_ACCESS_KEY,
    ]);
    if (!accessKeyId || !secretAccessKey) {
      if (debugEnabled()) {
        console.debug(`[${logSource}] capture disabled: missing configuration`, {
          accessKeyIdConfigured: Boolean(accessKeyId),
          secretAccessKeyConfigured: Boolean(secretAccessKey),
        });
      }
      return undefined;
    }
    const credentials = { accessKeyId, secretAccessKey };
    if (cacheEpoch === epoch) {
      credentialsCache = {
        ...dependencies,
        expiresAt: Date.now() + CACHE_TTL_MS,
        credentials,
      };
    }
    return credentials;
  })();

  const inFlight = { ...dependencies, epoch, promise };
  inFlightCredentials = inFlight;
  try {
    return await promise;
  } finally {
    if (inFlightCredentials === inFlight) inFlightCredentials = undefined;
  }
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
 * it can include what the response observed after scheduling, and returns null to skip the upload.
 * Failures, a failed key read included, are reported without the object, the raw error, or
 * credentials, and never reach the caller.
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
  body: () => string | null | Promise<string | null>;
}): void {
  const reportFailure = (stage: 'registration' | 'upload', error: unknown) =>
    errorExceptInTest(`[${logSource}] failed to archive metadata`, {
      ...logContext,
      bucket,
      stage,
      ...sanitizedErrorDiagnostics(error),
    });

  try {
    if (debugEnabled()) {
      console.debug(`[${logSource}] scheduling archive`, { ...logContext, bucket });
    }
    after(async () => {
      try {
        const credentials = await readBucketCredentials(logSource);
        if (!credentials) return;
        const serializedBody = await body();
        if (serializedBody === null) return;
        await getClient({ bucket, ...credentials }).send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: serializedBody,
            ContentType: 'application/json',
          })
        );
        if (debugEnabled()) {
          console.debug(`[${logSource}] archived metadata`, { ...logContext, bucket });
        }
      } catch (error) {
        if (isAuthFailure(error)) invalidateAiProviderMetadataBucketCache();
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
    if (isAuthFailure(error)) invalidateAiProviderMetadataBucketCache();
    throw error;
  }
}
