import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  isCloudAgentAttachmentActiveMimeType,
  normalizeAttachmentExtension,
  type CloudAgentAttachmentAllowedType,
} from '@/lib/cloud-agent/constants';
import { cloudAgentRelaxedAttachmentFilenameSchema } from '@/routers/cloud-agent-next-schemas';
import { getR2Client, r2CloudAgentAttachmentsBucketName } from '@kilocode/web-shared/lib/r2/client';
import { admitPendingUpload } from '@/lib/r2/cloud-agent-pending-uploads';

export type GenerateCloudAgentAttachmentUploadUrlParams = {
  userId: string;
  messageUuid: string;
  attachmentId: string;
  contentType: CloudAgentAttachmentAllowedType | (string & {});
  contentLength: number;
  /**
   * Optional caller-supplied extension. When provided, the R2 key suffix
   * derives from the validated extension (after deny-list filtering and
   * normalization) and `contentType` is treated as a relaxed MIME label.
   * When omitted, the legacy MIME→extension map is used.
   */
  extension?: string;
};

export type GenerateCloudAgentAttachmentUploadUrlResult = {
  signedUrl: string;
  key: string;
  expiresAt: string;
};

export async function generateCloudAgentAttachmentUploadUrl({
  userId,
  messageUuid,
  attachmentId,
  contentType,
  contentLength,
  extension,
}: GenerateCloudAgentAttachmentUploadUrlParams): Promise<GenerateCloudAgentAttachmentUploadUrlResult> {
  if (isCloudAgentAttachmentActiveMimeType(contentType)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Attachment contentType is not allowed',
    });
  }
  const suffix = extension
    ? (() => {
        const normalized = normalizeAttachmentExtension(extension);
        if ((CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS as readonly string[]).includes(normalized)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Attachment extension "${normalized}" is not allowed`,
          });
        }
        return normalized;
      })()
    : CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType as CloudAgentAttachmentAllowedType];
  const keyPrefix = `${userId}/cloud-agent/${messageUuid}`;

  // Admit into the pending-upload ledger before signing. Compatibility: old
  // clients presigned with no ledger; remove this admit call only when every
  // uploader has moved onto send-time finalization. Clients send back the
  // returned key, so a retry can get a fresh key without a client change.
  const key = await admitPendingUpload({
    kiloUserId: userId,
    messageUuid,
    attachmentId,
    objectKey: `${keyPrefix}/${attachmentId}.${suffix}`,
    freshObjectKey: `${keyPrefix}/${randomUUID()}.${suffix}`,
    byteSize: contentLength,
  });

  const command = new PutObjectCommand({
    Bucket: r2CloudAgentAttachmentsBucketName,
    Key: key,
    ContentType: contentType,
    ContentLength: contentLength,
    Metadata: {
      userId,
      messageUuid,
      attachmentId,
    },
  });

  const signedUrl = await getSignedUrl(await getR2Client(), command, {
    expiresIn: CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
    signableHeaders: new Set(['content-length', 'content-type']),
  });

  return {
    signedUrl,
    key,
    expiresAt: new Date(
      Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
    ).toISOString(),
  };
}

/**
 * Safe Content-Type for a download response, derived solely from the
 * validated filename extension. Anything that browsers could execute is
 * collapsed to `application/octet-stream`.
 */
function getDownloadMimeForExtension(extension: string): string {
  switch (extension) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'pdf':
      return 'application/pdf';
    case 'txt':
    case 'md':
    case 'csv':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

export type GenerateCloudAgentAttachmentDownloadUrlParams = {
  userId: string;
  messageUuid: string;
  filename: string;
};

export type GenerateCloudAgentAttachmentDownloadUrlResult = {
  signedUrl: string;
  key: string;
  expiresAt: string;
};

/**
 * Presign a GET for a stored attachment. The key prefix is derived from the
 * caller (author) — do NOT reproduce the session-owner divergence here. The
 * filename is re-validated through the shared relaxed-regex + deny-list
 * schema so the key can never contain an unsafe basename regardless of the
 * caller. No org mirror: remote CLI sessions are personal.
 */
export async function generateCloudAgentAttachmentDownloadUrl({
  userId,
  messageUuid,
  filename,
}: GenerateCloudAgentAttachmentDownloadUrlParams): Promise<GenerateCloudAgentAttachmentDownloadUrlResult> {
  // The schema throws on violation; the caller is responsible for passing a
  // parsed value, but we re-validate here as a defense in depth.
  const parsed = cloudAgentRelaxedAttachmentFilenameSchema.parse(filename);
  const key = `${userId}/cloud-agent/${messageUuid}/${parsed}`;
  const extension = parsed.slice(parsed.lastIndexOf('.') + 1).toLowerCase();

  const command = new GetObjectCommand({
    Bucket: r2CloudAgentAttachmentsBucketName,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${parsed}"`,
    ResponseContentType: getDownloadMimeForExtension(extension),
  });

  const signedUrl = await getSignedUrl(await getR2Client(), command, {
    expiresIn: CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  });

  return {
    signedUrl,
    key,
    expiresAt: new Date(
      Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
    ).toISOString(),
  };
}
