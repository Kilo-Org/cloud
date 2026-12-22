/**
 * Cloud Agent attachment contract is single-sourced in `@kilocode/app-shared/cloud-agent`.
 * Re-exported here for existing worker-utils and service callers.
 */
export {
  CLOUD_AGENT_IMAGE_ALLOWED_TYPES,
  CLOUD_AGENT_IMAGE_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_ALLOWED_TYPES,
  CLOUD_AGENT_ATTACHMENT_MIME_TO_EXTENSION,
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_MAX_SIZE_BYTES,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
  CLOUD_AGENT_ATTACHMENT_RELAXED_CONTENT_TYPE_REGEX,
  CLOUD_AGENT_ATTACHMENT_MAX_CONTENT_TYPE_LENGTH,
  CLOUD_AGENT_ATTACHMENT_ACTIVE_CONTENT_TYPES,
  CLOUD_AGENT_ATTACHMENT_EXTENSION_TO_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_MIME,
  CLOUD_AGENT_ATTACHMENT_FALLBACK_EXTENSION,
  attachmentExtensionSchema,
  attachmentFilenameSchema,
  AttachmentsSchema,
  isDeniedAttachmentExtension,
  isActiveAttachmentContentType,
  getPromptMimeForExtension,
  getPromptMimeForFilename,
  normalizeAttachmentExtension,
  type CloudAgentImageAllowedType,
  type CloudAgentAttachmentAllowedType,
  type CloudAgentAttachmentDeniedExtension,
} from '@kilocode/app-shared/cloud-agent';
