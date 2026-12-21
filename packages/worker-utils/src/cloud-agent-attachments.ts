import { z } from 'zod';
import {
  CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
  CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
} from '@kilocode/app-shared/cloud-agent';

export { CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS };

const deniedExtensions = new Set<string>(CLOUD_AGENT_ATTACHMENT_DENIED_EXTENSIONS);

export const attachmentFilenameSchema = z
  .string()
  .regex(
    CLOUD_AGENT_ATTACHMENT_RELAXED_FILENAME_REGEX,
    'Attachment filename must be a UUID with a 1-16 character lowercase alphanumeric extension'
  )
  .superRefine((filename, ctx) => {
    const suffix = filename.slice(filename.lastIndexOf('.') + 1);
    if (deniedExtensions.has(suffix)) {
      ctx.addIssue({ code: 'custom', message: `Attachment extension "${suffix}" is not allowed` });
    }
  });

export const AttachmentsSchema = z.object({
  path: z.uuid(),
  files: z.array(attachmentFilenameSchema).min(1).max(CLOUD_AGENT_ATTACHMENT_MAX_COUNT),
});
