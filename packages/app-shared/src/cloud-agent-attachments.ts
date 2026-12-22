import { z } from 'zod';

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

export const CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS = [
  'exe',
  'dll',
  'msi',
  'com',
  'scr',
  'apk',
  'ipa',
  'dmg',
  'pkg',
] as const;

export type CloudAgentAttachmentDeniedExtension =
  (typeof CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS)[number];

export const CLOUD_AGENT_ATTACHMENT_MAX_COUNT = 5;

/** Maximum attachment size accepted by the server (20 MiB). */
export const CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES = 20 * 1024 * 1024;

/**
 * Wire-format pattern for a caller-supplied extension on the upload-presign
 * input. The extension is lowercased, alpha-numeric, and at most 16 chars.
 * The deny-list is checked separately so this regex stays a pure shape rule.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX = /^[a-z0-9]{1,16}$/;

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
  path: z.uuid(),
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
 * Canonical extension → MIME map. The STORED extension is the single source
 * of MIME truth for the worker (which derives the prompt MIME from the
 * filename suffix). A new extension without a mapping falls back to
 * `application/octet-stream`; the `bin` no-extension fallback also resolves
 * to `application/octet-stream`.
 */
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME = {
  // images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  // pdf
  pdf: 'application/pdf',
  // text-y formats — surfaced as `text/plain` for the prompt; the worker's
  // prompt-shape rule still routes these through the file part path.
  txt: 'text/plain',
  md: 'text/plain',
  csv: 'text/plain',
  log: 'text/plain',
  json: 'text/plain',
  xml: 'text/plain',
  yaml: 'text/plain',
  yml: 'text/plain',
  toml: 'text/plain',
  ini: 'text/plain',
  html: 'text/plain',
  css: 'text/plain',
  js: 'text/plain',
  jsx: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  py: 'text/plain',
  rb: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  c: 'text/plain',
  h: 'text/plain',
  cpp: 'text/plain',
  hpp: 'text/plain',
  sh: 'text/plain',
  sql: 'text/plain',
} as const satisfies Record<string, string>;

export const CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME = 'application/octet-stream';
export const CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION = 'bin';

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
