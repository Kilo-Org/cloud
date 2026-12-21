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

export const CLOUD_AGENT_ATTACHMENT_MAX_COUNT = 5;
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

export {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
  attachmentFilenameSchema,
  getPromptMimeForExtension,
  isDeniedAttachmentExtension,
  normalizeAttachmentExtension,
  type CloudAgentAttachmentDeniedExtension,
} from '@kilocode/worker-utils/cloud-agent-attachments';

export type { CloudAgentAttachments } from '@kilocode/app-shared/cloud-agent';

/**
 * Maximum prompt length (in characters) accepted by the cloud agent. Defined
 * once in the SDK so the web, mobile, and extension composers share it.
 */
export { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
