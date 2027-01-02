import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
  CopyObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'node:stream';
import { getR2Client, r2CliSessionsBucketName } from '@kilocode/web-shared/lib/r2/client';
import type { CliSession } from '@kilocode/db/schema';

export type FolderName = 'sessions' | 'shared-sessions';
export type BlobUrlKeys = Extract<keyof CliSession, `${string}_blob_url`>;
export type FileName = BlobUrlKeys extends `${infer Base}_blob_url` ? Base : never;

export type CopyBlobsOptions = {
  /** Reject the whole copy when the source objects add up to more than this. */
  maxBytes?: number;
};

/**
 * Thrown before any object is written when a copy would exceed its byte
 * allowance. The caller maps it to its transport error shape.
 */
export class SessionBlobCopyTooLargeError extends Error {
  readonly totalBytes: number;
  readonly maxBytes: number;

  constructor(totalBytes: number, maxBytes: number) {
    super(`Session blob copy is ${totalBytes} bytes, over the ${maxBytes} byte limit`);
    this.name = 'SessionBlobCopyTooLargeError';
    this.totalBytes = totalBytes;
    this.maxBytes = maxBytes;
  }
}

export function getBlobKey(sessionId: string, folderName: FolderName, filename: FileName): string {
  return `${folderName}/${sessionId}/${filename}.json`;
}

function mapResultsToBlobUrls(results: Array<{ filename: FileName; url: string | null }>) {
  const mapped: Record<string, unknown> = {};

  for (const item of results) {
    if (item.url != null) {
      mapped[`${item.filename}_blob_url`] = item.url;
    }
  }

  return mapped as Partial<Record<BlobUrlKeys, string>>;
}

export async function uploadBlob(
  sessionId: string,
  userId: string,
  folderName: FolderName,
  filename: FileName,
  rawContent: Readable,
  contentLength: number
) {
  const key = getBlobKey(sessionId, folderName, filename);

  const command = {
    Bucket: r2CliSessionsBucketName,
    Key: key,
    Body: rawContent,
    ContentType: 'application/json',
    ContentLength: contentLength,
    Metadata: {
      type: filename,
      sessionId: sessionId,
      userId: userId,
    },
  };

  await (await getR2Client()).send(new PutObjectCommand(command));

  return {
    [`${filename}_blob_url`]: key,
  } as Partial<Record<BlobUrlKeys, string>>;
}

export async function generateSignedUploadUrl(
  sessionId: string,
  userId: string,
  folderName: FolderName,
  filename: FileName,
  contentLength: number
) {
  const key = getBlobKey(sessionId, folderName, filename);

  const command = new PutObjectCommand({
    Bucket: r2CliSessionsBucketName,
    Key: key,
    ContentType: 'application/json',
    ContentLength: contentLength,
    Metadata: {
      type: filename,
      sessionId: sessionId,
      userId: userId,
    },
  });

  const signedUrl = await getSignedUrl(await getR2Client(), command, {
    expiresIn: 900,
    signableHeaders: new Set(['content-length']),
  });

  return {
    signedUrl,
    key,
  };
}

export async function generateSignedUrls(
  sessionId: string,
  folderName: FolderName,
  filenames: FileName[]
) {
  if (filenames.length === 0) return mapResultsToBlobUrls([]);
  const r2Client = await getR2Client();
  const urlPromises = filenames.map(async filename => {
    const key = getBlobKey(sessionId, folderName, filename);
    const command = new GetObjectCommand({
      Bucket: r2CliSessionsBucketName,
      Key: key,
    });

    const url = await getSignedUrl(r2Client, command, {
      expiresIn: 900,
    });

    return { filename, url };
  });

  const results = await Promise.all(urlPromises);

  return mapResultsToBlobUrls(results);
}

export async function deleteBlobs(
  sessionId: string,
  blobsToDelete: {
    folderName: FolderName;
    filename: FileName;
  }[],
  options?: { signal?: AbortSignal }
) {
  const objects = blobsToDelete.map(blob => ({
    Key: getBlobKey(sessionId, blob.folderName, blob.filename),
  }));

  await (
    await getR2Client()
  ).send(
    new DeleteObjectsCommand({
      Bucket: r2CliSessionsBucketName,
      Delete: {
        Objects: objects,
        Quiet: true,
      },
    }),
    options?.signal ? { abortSignal: options.signal } : undefined
  );
}

const DELETE_OBJECTS_MAX_KEYS = 1000;

function isMissingDeleteError(code: string | undefined): boolean {
  return code === 'NoSuchKey' || code === 'NotFound';
}

export function isMissingObjectError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name, code, Code, $metadata } = error as {
    name?: string;
    code?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };

  if (isMissingDeleteError(name) || isMissingDeleteError(code) || isMissingDeleteError(Code)) {
    return true;
  }

  if ($metadata?.httpStatusCode !== 404) return false;

  // Some S3-compatible responses report a bare 404 for missing objects. Only
  // treat that as missing when the error carries no specific identity, so
  // non-object 404s such as NoSuchBucket still surface as failures.
  const identities = [name, code, Code].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  return identities.every(identity => identity === 'Error');
}

export async function deleteBlobsBatch(keys: string[], options?: { signal?: AbortSignal }) {
  if (keys.length === 0) return;
  const r2Client = await getR2Client();

  for (let start = 0; start < keys.length; start += DELETE_OBJECTS_MAX_KEYS) {
    const chunk = keys.slice(start, start + DELETE_OBJECTS_MAX_KEYS);
    const response = await r2Client.send(
      new DeleteObjectsCommand({
        Bucket: r2CliSessionsBucketName,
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
        `Failed to delete object ${failure.Key ?? '(unknown)'}: ${failure.Code ?? 'UnknownError'}`
      );
      error.name = failure.Code ?? 'DeleteObjectsError';
      throw error;
    }
  }
}

export async function getBlobContent(blobKey: string): Promise<unknown> {
  const response = await (
    await getR2Client()
  ).send(
    new GetObjectCommand({
      Bucket: r2CliSessionsBucketName,
      Key: blobKey,
    })
  );

  if (!response.Body) return null;

  const content = await response.Body.transformToString();

  return JSON.parse(content);
}

export async function copyBlobs(
  sourceId: string,
  sourceFolderName: FolderName,
  destinationId: string,
  destinationFolderName: FolderName,
  blobsToCopy: FileName[],
  options: CopyBlobsOptions = {}
) {
  const filteredBlobsToCopy = blobsToCopy.filter(blob => blob != null);
  if (filteredBlobsToCopy.length === 0) return mapResultsToBlobUrls([]);
  const r2Client = await getR2Client();

  // Measure first: a copy is either admitted whole or refused before it writes
  // anything, so a partial copy can never be left behind by the size check.
  const sources = await Promise.all(
    filteredBlobsToCopy.map(async blobName => {
      const sourceKey = getBlobKey(sourceId, sourceFolderName, blobName);

      try {
        const head = await r2Client.send(
          new HeadObjectCommand({
            Bucket: r2CliSessionsBucketName,
            Key: sourceKey,
          })
        );

        return { blobName, sourceKey, contentLength: Number(head.ContentLength ?? 0) };
      } catch (error) {
        if (isMissingObjectError(error)) return null;
        throw error;
      }
    })
  );

  const presentSources = sources.filter(source => source !== null);
  const totalBytes = presentSources.reduce((sum, source) => sum + source.contentLength, 0);

  if (options.maxBytes !== undefined && totalBytes > options.maxBytes) {
    throw new SessionBlobCopyTooLargeError(totalBytes, options.maxBytes);
  }

  const copyPromises = presentSources.map(async ({ blobName, sourceKey }) => {
    const destinationKey = getBlobKey(destinationId, destinationFolderName, blobName);

    await r2Client.send(
      new CopyObjectCommand({
        Bucket: r2CliSessionsBucketName,
        CopySource: `${r2CliSessionsBucketName}/${sourceKey}`,
        Key: destinationKey,
      })
    );

    return { filename: blobName, url: destinationKey };
  });

  const results = await Promise.all(copyPromises);

  return mapResultsToBlobUrls(results);
}
