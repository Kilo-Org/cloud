import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import {
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
  cloudAgentAttachmentKey,
  getPromptMimeForExtension,
  isActiveAttachmentContentType,
  isDeniedAttachmentExtension,
  normalizeAttachmentExtension,
  type CloudAgentAttachmentAllowedType,
} from '@/lib/cloud-agent/constants';
import {
  cloudAgentGetAttachmentUploadUrlSchema,
  cloudAgentRelaxedAttachmentFilenameSchema,
} from '@/routers/cloud-agent-next-schemas';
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

export type GenerateCloudAgentAttachmentUploadUrlItemParams = {
  messageUuid: string;
  attachmentId: string;
  contentType: CloudAgentAttachmentAllowedType | (string & {});
  contentLength: number;
  /**
   * Optional caller-supplied extension, validated exactly like the single-file
   * upload helper.
   */
  extension?: string;
};

export type GenerateCloudAgentAttachmentUploadUrlBatchRefusal = {
  code: TRPCError['code'];
  message: string;
};

export type GenerateCloudAgentAttachmentUploadUrlBatchItem =
  | ({
      ok: true;
      attachmentId: string;
    } & GenerateCloudAgentAttachmentUploadUrlResult)
  | {
      ok: false;
      attachmentId: string;
      error: GenerateCloudAgentAttachmentUploadUrlBatchRefusal;
    };

function resolveCloudAgentAttachmentSuffix(
  contentType: string,
  extension?: string
): string | undefined {
  if (isActiveAttachmentContentType(contentType)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Attachment contentType "${contentType}" is not allowed`,
    });
  }
  if (extension) {
    const normalized = normalizeAttachmentExtension(extension);
    if (isDeniedAttachmentExtension(normalized)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Attachment extension "${normalized}" is not allowed`,
      });
    }
    return normalized;
  }
  return CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType as CloudAgentAttachmentAllowedType];
}

function createPutObjectCommand(input: {
  userId: string;
  messageUuid: string;
  attachmentId: string;
  contentType: string;
  contentLength: number;
  key: string;
}): PutObjectCommand {
  return new PutObjectCommand({
    Bucket: r2CloudAgentAttachmentsBucketName,
    Key: input.key,
    ContentType: input.contentType,
    ContentLength: input.contentLength,
    Metadata: {
      userId: input.userId,
      messageUuid: input.messageUuid,
      attachmentId: input.attachmentId,
    },
  });
}

export async function generateCloudAgentAttachmentUploadUrl({
  userId,
  messageUuid,
  attachmentId,
  contentType,
  contentLength,
  extension,
}: GenerateCloudAgentAttachmentUploadUrlParams): Promise<GenerateCloudAgentAttachmentUploadUrlResult> {
  const suffix = resolveCloudAgentAttachmentSuffix(contentType, extension);
  // Admit into the pending-upload ledger before signing. Compatibility: old
  // clients presigned with no ledger; remove this admit call only when every
  // uploader has moved onto send-time finalization. Clients send back the
  // returned key, so a retry can get a fresh key without a client change.
  const key = await admitPendingUpload({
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
  });

  const command = createPutObjectCommand({
    userId,
    messageUuid,
    attachmentId,
    contentType,
    contentLength,
    key,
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
 * Batch upload presign for one user's attachments. Validation runs per item so
 * one invalid item is returned as a refusal without blocking its siblings;
 * every valid item is then admitted through one `admitPendingUploads` call
 * (one transaction, one per-user advisory lock, one pending-row read) and only
 * admitted items are signed in R2.
 */
export async function generateCloudAgentAttachmentUploadUrls({
  userId,
  uploads,
}: {
  userId: string;
  uploads: GenerateCloudAgentAttachmentUploadUrlItemParams[];
}): Promise<GenerateCloudAgentAttachmentUploadUrlBatchItem[]> {
  if (uploads.length === 0) return [];

  const results: (GenerateCloudAgentAttachmentUploadUrlBatchItem | undefined)[] = uploads.map(
    () => undefined
  );
  const admissible: {
    index: number;
    upload: GenerateCloudAgentAttachmentUploadUrlItemParams;
    admit: AdmitPendingUploadParams;
  }[] = [];

  for (const [index, upload] of uploads.entries()) {
    try {
      const suffix = resolveCloudAgentAttachmentSuffix(upload.contentType, upload.extension);
      const parsed = cloudAgentGetAttachmentUploadUrlSchema.safeParse(upload);
      if (!parsed.success) {
        const message =
          upload.contentLength > CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES
            ? 'Attachment exceeds the maximum size'
            : (parsed.error.issues[0]?.message ?? 'Invalid attachment input');
        results[index] = {
          ok: false,
          attachmentId: upload.attachmentId,
          error: { code: 'BAD_REQUEST', message },
        };
        continue;
      }
      admissible.push({
        index,
        upload: parsed.data,
        admit: {
          kiloUserId: userId,
          messageUuid: parsed.data.messageUuid,
          attachmentId: parsed.data.attachmentId,
          objectKey: cloudAgentAttachmentKey({
            userId,
            messageUuid: parsed.data.messageUuid,
            filename: `${parsed.data.attachmentId}.${suffix}`,
          }),
          freshObjectKey: cloudAgentAttachmentKey({
            userId,
            messageUuid: parsed.data.messageUuid,
            filename: `${randomUUID()}.${suffix}`,
          }),
          byteSize: parsed.data.contentLength,
        },
      });
    } catch (error) {
      if (!(error instanceof TRPCError)) throw error;
      results[index] = {
        ok: false,
        attachmentId: upload.attachmentId,
        error: { code: error.code, message: error.message },
      };
    }
  }

  if (admissible.length === 0) {
    return results as GenerateCloudAgentAttachmentUploadUrlBatchItem[];
  }

  const client = await getR2Client();
  const admitted = await admitPendingUploads(admissible.map(item => item.admit));
  const expiresAt = new Date(
    Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
  ).toISOString();
  const signedKeys = new Set<string>();
  const failedSigningEntries: { objectKey: string; inserted: boolean }[] = [];

  await Promise.all(
    admissible.map(async (item, admissionIndex) => {
      const admission = admitted[admissionIndex];
      if (admission === undefined || !admission.admitted) {
        const refusal = admission === undefined ? undefined : admission.error;
        results[item.index] = {
          ok: false,
          attachmentId: item.upload.attachmentId,
          error: {
            code: refusal?.code ?? 'BAD_REQUEST',
            message: refusal?.message ?? 'Attachment was not admitted',
          },
        };
        return;
      }
      const command = createPutObjectCommand({
        userId,
        messageUuid: item.upload.messageUuid,
        attachmentId: item.upload.attachmentId,
        contentType: item.upload.contentType,
        contentLength: item.upload.contentLength,
        key: admission.objectKey,
      });
      try {
        const signedUrl = await getSignedUrl(client, command, {
          expiresIn: CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
          signableHeaders: new Set(['content-length', 'content-type']),
        });
        signedKeys.add(admission.objectKey);
        results[item.index] = {
          ok: true,
          attachmentId: item.upload.attachmentId,
          signedUrl,
          key: admission.objectKey,
          expiresAt,
        };
      } catch (error) {
        failedSigningEntries.push({
          objectKey: admission.objectKey,
          inserted: admission.inserted,
        });
        console.error('[cloud-agent] Failed to sign attachment upload URL', error);
        results[item.index] = {
          ok: false,
          attachmentId: item.upload.attachmentId,
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to generate upload URL',
          },
        };
      }
    })
  );

  // Only release rows this batch inserted. A refreshed pending row or a key
  // shared by duplicate slots may back an earlier upload or a successful
  // sibling, so deleting it would invalidate a URL that is still in use.
  const unsignedKeys = [
    ...new Set(
      failedSigningEntries
        .filter(entry => entry.inserted && !signedKeys.has(entry.objectKey))
        .map(entry => entry.objectKey)
    ),
  ];
  if (unsignedKeys.length > 0) {
    try {
      await releasePendingUploads(userId, unsignedKeys);
    } catch (error) {
      console.error('[cloud-agent] Failed to release unsigned upload rows', error);
    }
  }

  return results as GenerateCloudAgentAttachmentUploadUrlBatchItem[];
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
