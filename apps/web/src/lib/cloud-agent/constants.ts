export const CLOUD_AGENT_METADATA_STALE_TIME = 15 * 60 * 1000;

export const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

export const CLOUD_AGENT_IMAGE_MAX_ORIGINAL_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
export const CLOUD_AGENT_IMAGE_MAX_DIMENSION_PX = 1536;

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
 * Cloud Agent attachment contract (deny-list, extension/filename shapes,
 * content-type policy, and extension ↔ MIME maps) is single-sourced in
 * worker-utils and re-exported here for existing web callers.
 */
export {
  CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
  CLOUD_AGENT_IMAGE_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH,
  CLOUD_AGENT_ATTACHMENT_ACTIVE_CONTENT_TYPES,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  attachmentExtensionSchema,
  attachmentFilenameSchema,
  attachmentMessageUuidSchema,
  AttachmentsSchema,
  isDeniedAttachmentExtension,
  isActiveAttachmentContentType,
  getPromptMimeForExtension,
  getPromptMimeForFilename,
  normalizeAttachmentExtension,
  type CloudAgentImageAllowedType,
  type CloudAgentAttachmentAllowedType,
  type CloudAgentAttachmentDeniedExtension,
} from '@kilocode/worker-utils/cloud-agent-attachments';

export {
  CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE,
  cloudAgentAttachmentKey,
  type CloudAgentAttachmentService,
  type CloudAgentAttachments,
} from '@kilocode/app-shared/cloud-agent';

/**
 * Maximum prompt length (in characters) accepted by the cloud agent. Defined
 * once in the SDK so the web, mobile, and extension composers share it.
 */
export { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
