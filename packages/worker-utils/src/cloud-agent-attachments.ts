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

export const CLOUD_AGENT_ATTACHMENT_EXTENSION_REGEX = /^[a-z0-9]{1,16}$/;

export const CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\.[a-z0-9]{1,16}$/;

const deniedExtensions = new Set<string>(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS);

export function isCloudAgentAttachmentDeniedExtension(extension: string): boolean {
  return deniedExtensions.has(extension.toLowerCase());
}

export const attachmentFilenameSchema = z.string().superRefine((filename, ctx) => {
  if (!CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX.test(filename)) {
    ctx.addIssue({
      code: 'custom',
      message:
        'Attachment filename must be a UUID with a 1-16 character lowercase alphanumeric extension',
      path: [],
    });
    return;
  }
  const suffix = filename.slice(filename.lastIndexOf('.') + 1);
  if (isCloudAgentAttachmentDeniedExtension(suffix)) {
    ctx.addIssue({
      code: 'custom',
      message: `Attachment extension "${suffix}" is not allowed`,
      path: [],
    });
  }
});

export const AttachmentsSchema = z.object({
  path: z.uuid(),
  files: z.array(attachmentFilenameSchema).min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});
