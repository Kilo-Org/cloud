import { z } from 'zod';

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

export const CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE = 'cloud-agent' as const;

export type CloudAgentAttachmentService =
  | typeof CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE
  | 'app-builder';

/**
 * R2 object-key layout shared by every attachment producer and consumer:
 * `${userId}/${service}/${messageUuid}/${filename}`.
 */
export function cloudAgentAttachmentKeyPrefix(
  userId: string,
  messageUuid: string,
  service: CloudAgentAttachmentService = CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE
): string {
  return `${userId}/${service}/${messageUuid}`;
}

export function cloudAgentAttachmentObjectKey(
  userId: string,
  messageUuid: string,
  filename: string,
  service: CloudAgentAttachmentService = CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE
): string {
  return `${cloudAgentAttachmentKeyPrefix(userId, messageUuid, service)}/${filename}`;
}

export function cloudAgentAttachmentObjectKeys(
  userId: string,
  messageUuid: string,
  files: readonly string[],
  service: CloudAgentAttachmentService = CLOUD_AGENT_ATTACHMENT_DEFAULT_SERVICE
): string[] {
  return files.map(file => cloudAgentAttachmentObjectKey(userId, messageUuid, file, service));
}
