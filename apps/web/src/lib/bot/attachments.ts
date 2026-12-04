import { PutObjectCommand } from '@aws-sdk/client-s3';
import { TRPCError } from '@trpc/server';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
  type CloudAgentAttachmentAllowedType,
  type CloudAgentAttachments,
  type CloudAgentImageAllowedType,
} from '@/lib/cloud-agent/constants';
import {
  admitPendingUpload,
  linkAttachmentsForDispatch,
  releasePendingUploads,
  releaseUnadmittedUploads,
} from '@/lib/r2/cloud-agent-pending-uploads';
import { getR2Client, r2CloudAgentAttachmentsBucketName } from '@kilocode/web-shared/lib/r2/client';
import { captureException } from '@sentry/nextjs';
import type { Attachment, Message } from 'chat';
import { randomUUID } from 'crypto';

const DOCUMENT_ALLOWED_TYPES = [
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
] as const satisfies readonly CloudAgentAttachmentAllowedType[];

type CloudAgentDocumentAllowedType = (typeof DOCUMENT_ALLOWED_TYPES)[number];

type UploadableAttachment = {
  attachment: Attachment;
  mimeType: CloudAgentAttachmentAllowedType;
};

/**
 * How the bot reads an attachment body. A platform that can authorize its own
 * attachment URL passes `fetchAttachmentUrl`, and that body is read under the
 * size cap. A body the adapter has already fetched is checked against the cap.
 * The adapter's `fetchData` is used when the platform states a size, and its
 * body is checked against the cap too.
 */
export type AttachmentRetrievalOptions = {
  fetchAttachmentUrl?: (url: string) => Promise<Response>;
};

function isAllowedImageType(mimeType: string): mimeType is CloudAgentImageAllowedType {
  return CLOUD_AGENT_IMAGE_ALLOWED_TYPES.some(allowedType => allowedType === mimeType);
}

function isAllowedDocumentType(mimeType: string): mimeType is CloudAgentDocumentAllowedType {
  return DOCUMENT_ALLOWED_TYPES.some(allowedType => allowedType === mimeType);
}

function getFileExtension(name: string | undefined): string {
  if (!name) return '';
  const extensionIndex = name.lastIndexOf('.');
  return extensionIndex < 0 ? '' : name.slice(extensionIndex).toLowerCase();
}

function resolveDocumentMimeType(
  attachment: Attachment
): CloudAgentDocumentAllowedType | undefined {
  const mimeType = attachment.mimeType;
  if (mimeType && mimeType !== 'text/plain' && isAllowedDocumentType(mimeType)) {
    return mimeType;
  }

  // Slack commonly labels text-based documents as text/plain. Keep a typed
  // R2 object/suffix here; the worker intentionally provides .md/.csv prompt
  // parts to Kilo as text/plain context.
  switch (getFileExtension(attachment.name)) {
    case '.md':
    case '.markdown':
      return 'text/markdown';
    case '.csv':
      return 'text/csv';
    case '.pdf':
      return 'application/pdf';
    case '.txt':
      return 'text/plain';
    default:
      return mimeType && isAllowedDocumentType(mimeType) ? mimeType : undefined;
  }
}

function resolveAttachmentMimeType(
  attachment: Attachment
): CloudAgentAttachmentAllowedType | undefined {
  if (attachment.type === 'image') {
    return attachment.mimeType && isAllowedImageType(attachment.mimeType)
      ? attachment.mimeType
      : undefined;
  }

  return attachment.type === 'file' ? resolveDocumentMimeType(attachment) : undefined;
}

function toUploadableAttachment(
  attachment: Attachment,
  options: AttachmentRetrievalOptions
): UploadableAttachment | undefined {
  const readable =
    attachment.data !== undefined ||
    typeof attachment.fetchData === 'function' ||
    (options.fetchAttachmentUrl !== undefined && typeof attachment.url === 'string');
  if (!readable) return undefined;

  const mimeType = resolveAttachmentMimeType(attachment);
  if (!mimeType) return undefined;

  return { attachment, mimeType };
}

/** The error a file the size cap refuses carries, whichever check caught it. */
function attachmentTooLargeError(label: string, byteLength: number): Error {
  return new Error(
    `Attachment ${label} exceeds ${CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES / (1024 * 1024)}MB limit (${(byteLength / (1024 * 1024)).toFixed(1)}MB)`
  );
}

/** The error for a body the cap cannot accept because the platform stated no size. */
function attachmentUnreadableBodyError(label: string): Error {
  return new Error(`Attachment ${label} could not be verified under the attachment size limit`);
}

/**
 * Read a body chunk by chunk, so a body that passes the size cap stops the
 * transfer instead of buffering it whole. `declaredLength` is the source's own
 * Content-Length when it has one, which refuses an oversized body before its
 * first byte arrives.
 */
async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  label: string,
  declaredLength: number | undefined
): Promise<Buffer> {
  const maxBytes = CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES;
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    await stream.cancel().catch(() => undefined);
    throw attachmentTooLargeError(label, declaredLength);
  }

  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let byteLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        // Stop the transfer: the file is refused, so the rest is not read.
        await reader.cancel().catch(() => undefined);
        throw attachmentTooLargeError(label, byteLength);
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, byteLength);
}

/**
 * Read the platform attachment URL with the caller's authorization. Returns
 * undefined when the URL is not the body this message carries — a non-2xx
 * answer, a login page, or a failed request — so the caller can fall back to
 * the adapter's own fetch instead of declining a file that would have uploaded.
 */
async function readAttachmentUrl(
  url: string,
  label: string,
  fetchAttachmentUrl: (url: string) => Promise<Response>
): Promise<Buffer | undefined> {
  let response: Response;
  try {
    response = await fetchAttachmentUrl(url);
  } catch {
    return undefined;
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/html')) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }

  if (!response.body) return undefined;

  const contentLength = response.headers.get('content-length');
  const declaredLength = contentLength === null ? undefined : Number(contentLength);
  return readBoundedBody(
    response.body,
    label,
    declaredLength !== undefined && Number.isFinite(declaredLength) ? declaredLength : undefined
  );
}

/**
 * Read one attachment's bytes under `CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES`.
 * The platform URL is preferred when the caller can authorize it, so the body
 * is streamed under the cap. An already-materialized body is checked against
 * the cap; the adapter's own `fetchData` is used when the platform states a
 * size, and the arriving body is checked against the cap as well.
 */
async function readAttachmentBody(
  attachment: Attachment,
  label: string,
  options: AttachmentRetrievalOptions
): Promise<Buffer> {
  if (attachment.data !== undefined) {
    // Already in memory: nothing is transferred, so the cap applies, and the
    // resident length is checked before the body is copied into a Buffer.
    const data = attachment.data;
    const residentLength = Buffer.isBuffer(data) ? data.byteLength : data.size;
    if (residentLength > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES) {
      throw attachmentTooLargeError(label, residentLength);
    }
    const body = Buffer.isBuffer(data) ? data : Buffer.from(await data.arrayBuffer());
    if (body.byteLength > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES) {
      throw attachmentTooLargeError(label, body.byteLength);
    }
    return body;
  }

  if (typeof attachment.url === 'string' && options.fetchAttachmentUrl) {
    const body = await readAttachmentUrl(attachment.url, label, options.fetchAttachmentUrl);
    if (body) return body;
  }

  if (typeof attachment.fetchData === 'function') {
    // `fetchData` returns the whole body at once, so require the size the
    // platform states and check the arriving body against the cap as well.
    const statedSize = attachment.size;
    if (
      typeof statedSize !== 'number' ||
      !Number.isFinite(statedSize) ||
      statedSize > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES
    ) {
      throw attachmentUnreadableBodyError(label);
    }
    const data = await attachment.fetchData();
    if (data.byteLength > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES) {
      throw attachmentTooLargeError(label, data.byteLength);
    }
    return data;
  }

  throw new Error(`Attachment ${label} has no readable body`);
}

/**
 * The result of forwarding one chat message's attachments: the ordered
 * references for the session prompt, the ledger object keys behind them so the
 * caller can link or discard exactly this message's uploads, and the names of
 * the referenced files this message did not forward, so the run can say they
 * are missing.
 */
export type UploadedBotAttachments = {
  /** Absent when every referenced file was declined. */
  attachments?: CloudAgentAttachments;
  objectKeys: string[];
  declinedFilenames: string[];
};

const MAX_DECLINED_FILENAME_LENGTH = 120;
const UNNAMED_DECLINED_ATTACHMENT = 'an unnamed attachment';

/** A user-supplied name is prompt data, so keep it single-line and bounded. */
function describeDeclinedAttachment(attachment: Attachment): string {
  const name = (attachment.name ?? '')
    .replaceAll(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();
  return name.slice(0, MAX_DECLINED_FILENAME_LENGTH) || UNNAMED_DECLINED_ATTACHMENT;
}

function logAttachmentFailure(op: string, error: unknown): void {
  console.error(`[KiloBot] ${op}:`, error);
  captureException(error, {
    tags: { component: 'kilo-bot', op },
  });
}

/** A per-message or per-account ledger bound is an expected refusal. */
function isLedgerRefusal(error: unknown): error is TRPCError {
  return error instanceof TRPCError && error.code === 'BAD_REQUEST';
}

/**
 * Upload supported Slack attachments to the canonical Cloud Agent attachment
 * location and return one ordered reference for the initial session prompt.
 *
 * Every file is admitted into the shared pending-upload ledger before its body
 * is retrieved, so a bot message counts against the same per-account live
 * upload ceiling as the presigned composer path, a file the account cannot take
 * costs no transfer, and the hourly reaper can reclaim anything the run never
 * hands to a session. The retrieval itself is bounded by
 * `CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES`, and the admitted row records the exact
 * size the body turned out to have.
 */
export async function extractAndUploadAttachments(
  message: Message,
  userId: string,
  options: AttachmentRetrievalOptions = {}
): Promise<UploadedBotAttachments | undefined> {
  const uploadableAttachments = message.attachments
    .flatMap(attachment => {
      const uploadableAttachment = toUploadableAttachment(attachment, options);
      return uploadableAttachment ? [uploadableAttachment] : [];
    })
    .slice(0, CLOUD_AGENT_ATTACHMENT_MAX_COUNT);

  if (uploadableAttachments.length === 0) return undefined;

  const messageUuid = randomUUID();
  const uploaded: { filename: string; objectKey: string }[] = [];
  const declinedFilenames: string[] = [];

  for (const { attachment, mimeType } of uploadableAttachments) {
    const attachmentId = randomUUID();
    const extension = CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[mimeType];
    const filename = `${attachmentId}.${extension}`;
    const label = attachment.name ?? filename;
    const keyPrefix = `${userId}/cloud-agent/${messageUuid}`;
    // Drawn once, so the reservation and the size refresh address one key.
    const admittedUpload = {
      kiloUserId: userId,
      messageUuid,
      attachmentId,
      objectKey: `${keyPrefix}/${filename}`,
      freshObjectKey: `${keyPrefix}/${randomUUID()}.${extension}`,
    };
    let admittedKey: string | undefined;

    try {
      if (
        typeof attachment.size === 'number' &&
        attachment.size > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES
      ) {
        throw attachmentTooLargeError(label, attachment.size);
      }

      // Reserve before the retrieval. The ledger owns the per-account ceiling
      // and the reaper's lease, so a file the account cannot take is declined
      // without downloading it. The reservation records the size the platform
      // stated, or the cap when it states none, so the row states the most the
      // file can be before its body is read.
      const declaredSize =
        typeof attachment.size === 'number' && Number.isFinite(attachment.size)
          ? attachment.size
          : CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES;
      admittedKey = await admitPendingUpload({
        ...admittedUpload,
        byteSize: declaredSize,
      });

      const data = await readAttachmentBody(attachment, label, options);

      // Record the size the body actually has. The same ids and key suffix
      // refresh the reserved row in place, keeping its key.
      admittedKey = await admitPendingUpload({ ...admittedUpload, byteSize: data.byteLength });

      await (
        await getR2Client()
      ).send(
        new PutObjectCommand({
          Bucket: r2CloudAgentAttachmentsBucketName,
          Key: admittedKey,
          Body: data,
          ContentType: mimeType,
          ContentLength: data.byteLength,
          Metadata: { userId, messageUuid, attachmentId },
        })
      );

      uploaded.push({
        filename: admittedKey.slice(admittedKey.lastIndexOf('/') + 1),
        objectKey: admittedKey,
      });
    } catch (error) {
      // A row whose write failed holds ceiling budget without an object, so
      // give it back now instead of waiting for its lease to lapse.
      if (admittedKey) await discardPendingUploads(userId, [admittedKey]);
      // Whatever the cause, this file is not in the run: name it so the model
      // does not answer as if it received every file the user referenced, and
      // the other files of the message still go through.
      declinedFilenames.push(describeDeclinedAttachment(attachment));
      if (isLedgerRefusal(error)) {
        // A ledger bound is an expected answer to this message, not an
        // incident.
        console.warn('[KiloBot] Attachment not forwarded:', error.message);
      } else {
        logAttachmentFailure('upload-bot-attachment', error);
      }
    }
  }

  if (uploaded.length === 0 && declinedFilenames.length === 0) return undefined;

  return {
    ...(uploaded.length > 0
      ? { attachments: { path: messageUuid, files: uploaded.map(entry => entry.filename) } }
      : {}),
    objectKeys: uploaded.map(entry => entry.objectKey),
    declinedFilenames,
  };
}

/** Delete pending ledger rows and their objects, never throwing. */
async function discardPendingUploads(kiloUserId: string, objectKeys: string[]): Promise<void> {
  try {
    await releasePendingUploads(kiloUserId, objectKeys);
  } catch (error) {
    logAttachmentFailure('discard-bot-attachments', error);
  }
}

/**
 * Delete the objects of a bot run that never handed them to a Cloud Agent
 * session. Rows a session already linked are left alone, so an accepted
 * session keeps its attachments.
 */
export async function discardUploadedAttachments(
  userId: string,
  uploaded: UploadedBotAttachments | undefined
): Promise<void> {
  if (!uploaded || uploaded.objectKeys.length === 0) return;
  await discardPendingUploads(userId, uploaded.objectKeys);
}

/**
 * Link a message's rows before its session is prepared, so the reaper keeps
 * them. Refuses when a row is gone, because a session must not reference an
 * object that was already reclaimed.
 */
export async function linkUploadedAttachments(
  userId: string,
  attachments: CloudAgentAttachments | undefined
): Promise<string[]> {
  if (!attachments || attachments.files.length === 0) return [];
  return linkAttachmentsForDispatch(userId, attachments);
}

/**
 * Hand a refused dispatch's rows back to 'pending' and keep their objects, so a
 * retried tool call can link them again and run-level cleanup can delete them.
 */
export async function releaseRefusedAttachments(
  userId: string,
  attachments: CloudAgentAttachments | undefined,
  linkedObjectKeys: string[]
): Promise<void> {
  if (!attachments || linkedObjectKeys.length === 0) return;
  try {
    await releaseUnadmittedUploads(userId, attachments.path, linkedObjectKeys);
  } catch (error) {
    logAttachmentFailure('release-refused-bot-attachments', error);
  }
}
