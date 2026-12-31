import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { TRPCError } from '@trpc/server';
import { randomUUID } from 'crypto';
import {
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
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
  admitPendingUploads,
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

export type GenerateCloudAgentAttachmentUploadUrlBatchItem = {
  attachmentId: string;
  contentType: CloudAgentAttachmentAllowedType | (string & {});
  contentLength: number;
  extension?: string;
};

export type GenerateCloudAgentAttachmentUploadUrlsParams = {
  userId: string;
  messageUuid: string;
  items: GenerateCloudAgentAttachmentUploadUrlBatchItem[];
};

export type GenerateCloudAgentAttachmentUploadUrlResult = {
  signedUrl: string;
  key: string;
  expiresAt: string;
};

export type GenerateCloudAgentAttachmentUploadUrlBatchResult =
  | ({ attachmentId: string; ok: true } & GenerateCloudAgentAttachmentUploadUrlResult)
  | {
      attachmentId: string;
      ok: false;
      error: { code: TRPCError['code']; message: string };
    };

type ValidatedUploadItem = {
  index: number;
  params: GenerateCloudAgentAttachmentUploadUrlBatchItem;
  suffix: string;
};

function validateUploadItem(
  contentType: string,
  extension: string | undefined
): { ok: true; suffix: string } | { ok: false; message: string } {
  if (isActiveAttachmentContentType(contentType)) {
    return {
      ok: false,
      message: `Attachment contentType "${contentType}" is not allowed`,
    };
  }

  if (extension !== undefined) {
    const normalized = normalizeAttachmentExtension(extension);
    if (isDeniedAttachmentExtension(normalized)) {
      return {
        ok: false,
        message: `Attachment extension "${normalized}" is not allowed`,
      };
    }
    if (!CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX.test(contentType)) {
      return { ok: false, message: 'contentType must match type/subtype' };
    }
    return { ok: true, suffix: normalized };
  }

  if (!(CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES as readonly string[]).includes(contentType)) {
    return {
      ok: false,
      message: `contentType must be one of: ${CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.join(', ')}`,
    };
  }
  return {
    ok: true,
    suffix:
      CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION[contentType as CloudAgentAttachmentAllowedType],
  };
}

function toAdmitPendingUploadParams(
  userId: string,
  messageUuid: string,
  item: ValidatedUploadItem
): AdmitPendingUploadParams {
  return {
    kiloUserId: userId,
    messageUuid,
    attachmentId: item.params.attachmentId,
    objectKey: cloudAgentAttachmentKey({
      userId,
      messageUuid,
      filename: `${item.params.attachmentId}.${item.suffix}`,
    }),
    freshObjectKey: cloudAgentAttachmentKey({
      userId,
      messageUuid,
      filename: `${randomUUID()}.${item.suffix}`,
    }),
    byteSize: item.params.contentLength,
  };
}

/**
 * Batch presign for one message's attachments. Validation failures are
 * returned per item, and every eligible item is admitted through a single
 * `admitPendingUploads` call so the batch takes one transaction, one per-user
 * advisory lock, and one pending-row scan. A refused item never aborts valid
 * siblings.
 */
export async function generateCloudAgentAttachmentUploadUrls({
  userId,
  messageUuid,
  items,
}: GenerateCloudAgentAttachmentUploadUrlsParams): Promise<
  GenerateCloudAgentAttachmentUploadUrlBatchResult[]
> {
  if (items.length === 0) return [];
  if (items.length > CLOUD_AGENT_ATTACHMENT_MAX_COUNT) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Maximum ${CLOUD_AGENT_ATTACHMENT_MAX_COUNT} attachments allowed per message`,
    });
  }

  const results: (GenerateCloudAgentAttachmentUploadUrlBatchResult | undefined)[] = items.map(
    () => undefined
  );
  const validated: ValidatedUploadItem[] = [];

  for (const [index, item] of items.entries()) {
    const validation = validateUploadItem(item.contentType, item.extension);
    if (!validation.ok) {
      results[index] = {
        attachmentId: item.attachmentId,
        ok: false,
        error: { code: 'BAD_REQUEST', message: validation.message },
      };
      continue;
    }
    validated.push({ index, params: item, suffix: validation.suffix });
  }

  if (validated.length > 0) {
    const admissions = await admitPendingUploads(
      validated.map(item => toAdmitPendingUploadParams(userId, messageUuid, item))
    );
    const admitted: { item: ValidatedUploadItem; objectKey: string }[] = [];

    for (const [validatedIndex, item] of validated.entries()) {
      const admission = admissions[validatedIndex];
      if (!admission?.admitted) {
        const error = admission?.error;
        results[item.index] = {
          attachmentId: item.params.attachmentId,
          ok: false,
          error: {
            code: error?.code ?? 'BAD_REQUEST',
            message: error?.message ?? 'Attachment object key is already in use',
          },
        };
        continue;
      }
      admitted.push({ item, objectKey: admission.objectKey });
    }

    if (admitted.length > 0) {
      const client = await getR2Client();
      const expiresAt = new Date(
        Date.now() + CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS * 1000
      ).toISOString();

      await Promise.all(
        admitted.map(async ({ item, objectKey }) => {
          const command = new PutObjectCommand({
            Bucket: r2CloudAgentAttachmentsBucketName,
            Key: objectKey,
            ContentType: item.params.contentType,
            ContentLength: item.params.contentLength,
            Metadata: {
              userId,
              messageUuid,
              attachmentId: item.params.attachmentId,
            },
          });
          const signedUrl = await getSignedUrl(client, command, {
            expiresIn: CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS,
            signableHeaders: new Set(['content-length', 'content-type']),
          });
          results[item.index] = {
            attachmentId: item.params.attachmentId,
            ok: true,
            signedUrl,
            key: objectKey,
            expiresAt,
          };
        })
      );
    }
  }

  return results as GenerateCloudAgentAttachmentUploadUrlBatchResult[];
}

export async function generateCloudAgentAttachmentUploadUrl({
  userId,
  messageUuid,
  attachmentId,
  contentType,
  contentLength,
  extension,
}: GenerateCloudAgentAttachmentUploadUrlParams): Promise<GenerateCloudAgentAttachmentUploadUrlResult> {
  const [result] = await generateCloudAgentAttachmentUploadUrls({
    userId,
    messageUuid,
    items: [
      {
        attachmentId,
        contentType,
        contentLength,
        ...(extension ? { extension } : {}),
      },
    ],
  });
  if (!result) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Attachment upload could not be presigned',
    });
  }
  if (!result.ok) {
    throw new TRPCError({
      code: result.error.code,
      message: result.error.message,
    });
  }
  return {
    signedUrl: result.signedUrl,
    key: result.key,
    expiresAt: result.expiresAt,
  };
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
