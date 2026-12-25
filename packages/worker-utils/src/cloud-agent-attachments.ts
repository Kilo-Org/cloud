import { z } from 'zod';
import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME as SHARED_CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  type CloudAgentAttachmentDeniedExtension,
} from '@kilocode/app-shared/cloud-agent';

export {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  type CloudAgentAttachmentDeniedExtension,
};

/**
 * Keep the historical string-indexed export type while sharing the exact same
 * canonical table object with the other surfaces.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME: Record<string, string> =
  SHARED_CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME;

export const CLOUD_AGENT_IMAGE_ALLOWED_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;

export type CloudAgentImageAllowedType = (typeof CLOUD_AGENT_IMAGE_ALLOWED_TYPES)[number];

export const CLOUD_AGENT_IMAGE_MIME_TO_EXTENSION: Record<CloudAgentImageAllowedType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export const CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES = [
  ...CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
] as const;

export type CloudAgentAttachmentAllowedType = (typeof CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES)[number];

export const CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION: Record<
  CloudAgentAttachmentAllowedType,
  string
> = {
  ...CLOUD_AGENT_IMAGE_MIME_TO_EXTENSION,
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
};

export type CloudAgentAttachmentBrowserFile = {
  readonly name: string;
  readonly type: string;
};

/**
 * Classify a browser File-like value into the attachment MIME accepted by the
 * upload protocol. Document extensions accept only text-compatible browser
 * MIME values (or an empty type); untrusted/incompatible types are rejected
 * before any MIME fallback.
 */
export function classifyCloudAgentAttachmentType(
  file: CloudAgentAttachmentBrowserFile
): CloudAgentAttachmentAllowedType | null {
  if (/\.md$/i.test(file.name)) {
    return !file.type || file.type === 'text/plain' || file.type === 'text/markdown'
      ? 'text/markdown'
      : null;
  }
  if (/\.txt$/i.test(file.name) && (!file.type || file.type === 'text/plain')) return 'text/plain';
  if (/\.csv$/i.test(file.name) && (!file.type || file.type === 'text/csv')) return 'text/csv';
  if (/\.pdf$/i.test(file.name) && (!file.type || file.type === 'application/pdf')) {
    return 'application/pdf';
  }
  if (file.type === 'text/plain' || file.type === 'text/markdown' || file.type === 'text/csv') {
    return null;
  }

  return (
    CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES.find(contentType => contentType === file.type) ?? null
  );
}

export function getUnsupportedCloudAgentAttachmentTypeMessage(
  file: CloudAgentAttachmentBrowserFile
): string {
  return `File type not supported: ${file.type || file.name}. Attach PNG, JPEG, WebP, GIF, PDF, TXT, MD, or CSV files.`;
}

/**
 * Canonical message-UUID schema shared by upload validation and worker
 * download validation.
 */
export const attachmentMessageUuidSchema = z.uuid();

/**
 * Server-stored filename regex: a UUID with a 1-16 character lowercase
 * alphanumeric extension. The deny-list is enforced separately.
 */
export const CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[a-z0-9]{1,16}$/;

const deniedExtensions = new Set<string>(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS);

export function isDeniedAttachmentExtension(extension: string): boolean {
  return deniedExtensions.has(extension.toLowerCase());
}

/**
 * Shape + deny-list validation for a caller-supplied extension on the
 * upload-presign input. Shared by every layer that accepts an extension.
 */
export const attachmentExtensionSchema = z
  .string()
  .regex(CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX)
  .superRefine((extension, ctx) => {
    if (isDeniedAttachmentExtension(extension)) {
      ctx.addIssue({
        code: 'custom',
        message: `Attachment extension "${extension}" is not allowed`,
        path: [],
      });
    }
  });

export const attachmentFilenameSchema = z
  .string()
  .regex(
    CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
    'Attachment filename must be a UUID with a 1-16 character lowercase alphanumeric extension'
  )
  .superRefine((filename, ctx) => {
    const suffix = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    if (isDeniedAttachmentExtension(suffix)) {
      ctx.addIssue({ code: 'custom', message: `Attachment extension "${suffix}" is not allowed` });
    }
  });

export const AttachmentsSchema = z.object({
  path: attachmentMessageUuidSchema,
  files: z.array(attachmentFilenameSchema).min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});

/**
 * Relaxed contentType shape used when the caller supplies an extension and we
 * accept any reasonable MIME. The 128-char cap is a safety net; the regex
 * matches `type/subtype` plus a small set of structural characters.
 */
export const CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX = /^[\w.+-]+\/[\w.+-]+$/;
export const CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH = 128;

/**
 * MIME types that browsers may execute or render as active markup. These are
 * rejected on upload even on the relaxed extension-based path so attachments
 * can never be stored with an executable Content-Type.
 */
export const CLOUD_AGENT_ATTACHMENT_ACTIVE_CONTENT_TYPES = [
  'text/html',
  'application/xml',
  'text/xml',
  'text/xsl',
  'image/svg',
  'multipart/related',
  'message/rfc822',
] as const;

export function isActiveAttachmentContentType(contentType: string): boolean {
  const normalized = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!normalized) return false;
  if ((CLOUD_AGENT_ATTACHMENT_ACTIVE_CONTENT_TYPES as readonly string[]).includes(normalized)) {
    return true;
  }
  // Any XML-based subtype (e.g. image/svg+xml, application/xhtml+xml).
  return normalized.endsWith('+xml');
}

/**
 * Resolve the canonical MIME for a stored extension. Returns the fallback
 * for unknown / missing / invalid extensions; the worker relies on this as
 * the single source of truth so `getPromptMime` cannot diverge.
 */
export function getPromptMimeForExtension(extension: string | undefined | null): string {
  if (!extension) return CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME;
  const normalized = extension.toLowerCase();
  const mimeByExtension: Readonly<Record<string, string | undefined>> =
    CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME;
  return mimeByExtension[normalized] ?? CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME;
}

/**
 * Resolve the canonical MIME for a stored filename by its suffix. Used by
 * prompt assembly and download presigning so both share one table.
 */
export function getPromptMimeForFilename(filename: string): string {
  const dotIndex = filename.lastIndexOf('.');
  const extension = dotIndex >= 0 ? filename.slice(dotIndex + 1) : undefined;
  return getPromptMimeForExtension(extension);
}

/**
 * Normalize a caller-supplied extension: empty / non-conforming → `bin`. The
 * R2 key, the stored filename, and the download-presign helper all use the
 * normalized value so the wire-payload and the R2 basename can never disagree.
 */
export function normalizeAttachmentExtension(extension: string | undefined | null): string {
  if (extension && CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX.test(extension)) {
    return extension.toLowerCase();
  }
  return CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION;
}
