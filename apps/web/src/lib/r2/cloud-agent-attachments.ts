import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import {
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  cloudAgentAttachmentKey,
  getPromptMimeForExtension,
  isActiveAttachmentContentType,
  isDeniedAttachmentExtension,
  normalizeAttachmentExtension,
  type CloudAgentAttachmentAllowedType,
} from '@/lib/cloud-agent/constants';
import { cloudAgentRelaxedAttachmentFilenameSchema } from '@/routers/cloud-agent-next-schemas';
import { getR2Client, r2CloudAgentAttachmentsBucketName } from '@kilocode/web-shared/lib/r2/client';
import {
  admitPendingUpload,
  admitPendingUploads,
  releasePendingUploads,
  type AdmitPendingUploadParams,
} from '@/lib/r2/cloud-agent-pending-uploads';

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

function resolveAttachmentUploadSuffix(contentType: string, extension: string | undefined): string {
  if (isActiveAttachmentContentType(contentType)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Attachment contentType "${contentType}" is not allowed`,
    });
  }
  if (extension) {
    if (!CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX.test(contentType)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'contentType must match type/subtype',
      });
    }
    const normalized = normalizeAttachmentExtension(extension);
    if (isDeniedAttachmentExtension(normalized)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Attachment extension "${normalized}" is not allowed`,
      });
    }
    return normalized;
  }
  const mapped =
    CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType as CloudAgentAttachmentAllowedType];
  if (!mapped) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `contentType must be one of: ${CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.join(', ')}`,
    });
  }
  return mapped;
}

function pendingUploadParamsForAttachment({
  userId,
  messageUuid,
  attachmentId,
  contentLength,
  suffix,
}: {
  userId: string;
  messageUuid: string;
  attachmentId: string;
  contentLength: number;
  suffix: string;
}): AdmitPendingUploadParams {
  return {
    kiloUserId: userId,
    messageUuid,
    attachmentId,
    objectKey: cloudAgentAttachmentKey({
      userId,
      messageUuid,
      filename: `${attachmentId}.${suffix}`,
    }),
    freshObjectKey: cloudAgentAttachmentKey({
      userId,
      messageUuid,
      filename: `${randomUUID()}.${suffix}`,
    }),
    byteSize: contentLength,
  };
}

async function signAttachmentUploadUrl({
  userId,
  messageUuid,
  attachmentId,
  contentType,
  contentLength,
  key,
}: {
  userId: string;
  messageUuid: string;
  attachmentId: string;
  contentType: string;
  contentLength: number;
  key: string;
}): Promise<GenerateCloudAgentAttachmentUploadUrlResult> {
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

export async function generateCloudAgentAttachmentUploadUrl({
  userId,
  messageUuid,
  attachmentId,
  contentType,
  contentLength,
  extension,
}: GenerateCloudAgentAttachmentUploadUrlParams): Promise<GenerateCloudAgentAttachmentUploadUrlResult> {
  const suffix = resolveAttachmentUploadSuffix(contentType, extension);
  // Admit into the pending-upload ledger before signing. Compatibility: old
  // clients presigned with no ledger; remove this admit call only when every
  // uploader has moved onto send-time finalization. Clients send back the
  // returned key, so a retry can get a fresh key without a client change.
  const key = await admitPendingUpload(
    pendingUploadParamsForAttachment({
      userId,
      messageUuid,
      attachmentId,
      contentLength,
      suffix,
    })
  );

  return signAttachmentUploadUrl({
    userId,
    messageUuid,
    attachmentId,
    contentType,
    contentLength,
    key,
  });
}

export type CloudAgentAttachmentUploadUrlsResultItem =
  | ({ ok: true } & GenerateCloudAgentAttachmentUploadUrlResult)
  | { ok: false; error: { code: string; message: string } };

/**
 * Batch presign for attachments in the same user scope. Per-item validation
 * and admission refusals are returned in place without aborting valid
 * siblings, and all valid items are admitted through one transaction and one
 * per-user advisory lock. Output order matches input order.
 */
export async function generateCloudAgentAttachmentUploadUrls(
  items: GenerateCloudAgentAttachmentUploadUrlParams[]
): Promise<CloudAgentAttachmentUploadUrlsResultItem[]> {
  if (items.length === 0) {
    return [];
  }

  const results: (CloudAgentAttachmentUploadUrlsResultItem | undefined)[] = items.map(
    () => undefined
  );
  const pendingParams: AdmitPendingUploadParams[] = [];
  const pendingIndexes: number[] = [];

  for (const [index, item] of items.entries()) {
    try {
      const suffix = resolveAttachmentUploadSuffix(item.contentType, item.extension);
      pendingParams.push(
        pendingUploadParamsForAttachment({
          userId: item.userId,
          messageUuid: item.messageUuid,
          attachmentId: item.attachmentId,
          contentLength: item.contentLength,
          suffix,
        })
      );
      pendingIndexes.push(index);
    } catch (error) {
      if (error instanceof TRPCError) {
        results[index] = {
          ok: false,
          error: { code: error.code, message: error.message },
        };
        continue;
      }
      throw error;
    }
  }

  if (pendingParams.length === 0) {
    return results as CloudAgentAttachmentUploadUrlsResultItem[];
  }

  const admitted = await admitPendingUploads(pendingParams);
  await Promise.all(
    admitted.map(async (admittedItem, admittedIndex) => {
      const index = pendingIndexes[admittedIndex];
      const item = items[index];
      if (index === undefined || item === undefined) {
        return;
      }
      if (!admittedItem.admitted) {
        results[index] = {
          ok: false,
          error: { code: admittedItem.error.code, message: admittedItem.error.message },
        };
        return;
      }
      try {
        results[index] = {
          ok: true,
          ...(await signAttachmentUploadUrl({
            userId: item.userId,
            messageUuid: item.messageUuid,
            attachmentId: item.attachmentId,
            contentType: item.contentType,
            contentLength: item.contentLength,
            key: admittedItem.objectKey,
          })),
        };
      } catch (error) {
        // Release the admitted key so a failed sign does not leave a pending row
        // consuming quota with no URL returned to the client.
        try {
          await releasePendingUploads(item.userId, [admittedItem.objectKey]);
        } catch {
          // Best-effort: the 24-hour reaper still covers a failed release.
        }
        results[index] = {
          ok: false,
          error: {
            code: error instanceof TRPCError ? error.code : 'INTERNAL_SERVER_ERROR',
            message: 'Failed to sign attachment upload URL',
          },
        };
      }
    })
  );

  return results.map(
    result =>
      result ?? {
        ok: false,
        error: { code: 'BAD_REQUEST', message: 'Attachment was not admitted' },
      }
  );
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
  const key = cloudAgentAttachmentKey({ userId, messageUuid, filename: parsed });

  const extension = parsed.includes('.') ? parsed.slice(parsed.lastIndexOf('.') + 1) : undefined;
  const command = new GetObjectCommand({
    Bucket: r2CloudAgentAttachmentsBucketName,
    Key: key,
    ResponseContentDisposition: `attachment; filename="${parsed}"`,
    ResponseContentType: getPromptMimeForExtension(extension),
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
