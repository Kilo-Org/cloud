import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
  isDeniedAttachmentExtension,
  type CloudAgentAttachmentDeniedExtension,
} from '@kilocode/worker-utils/cloud-agent-attachments';

export const CLOUD_AGENT_METADATA_STALE_TIME = 15 * 60 * 1000;

/**
 * Image upload constraints for Cloud Agent messages
 */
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

export const CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
export const CLOUD_AGENT_IMAGE_MAX_DIMENSION_PX = 1536;

/**
 * File upload constraints for Cloud Agent prompts.
 */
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

export const CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES = 20 * 1024 * 1024; // 20MB
export const CLOUD_AGENT_ATTACHMENT_PRESIGNED_URL_EXPIRY_SECONDS = 900; // 15 min

/** Objects purged per reaper run, so one cron invocation always finishes. */
export const CLOUD_AGENT_PENDING_UPLOAD_PURGE_BATCH = 500;

/**
 * Ceiling on live pending-upload rows per account, summed across every
 * message. Rows expire on a 24-hour lease, so the window renews as the
 * reaper clears expired rows.
 */
export const CLOUD_AGENT_PENDING_UPLOADS_MAX_PER_ACCOUNT = 25;

/**
 * Attachment validation policy (deny-list, extension shape, filename shape,
 * and per-message count) is single-sourced in worker-utils and re-exported
 * here for existing web callers.
 */
export {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
  isDeniedAttachmentExtension,
  type CloudAgentAttachmentDeniedExtension,
};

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
export const CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME: Record<string, string> = {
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
};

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
  return (
    CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME[normalized] ?? CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME
  );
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

export type { CloudAgentAttachments } from '@kilocode/app-shared/cloud-agent';

/**
 * Maximum prompt length (in characters) accepted by the cloud agent. Defined
 * once in the SDK so the web, mobile, and extension composers share it.
 */
export { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
