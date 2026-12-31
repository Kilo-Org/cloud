import type { R2Client } from '@kilocode/worker-utils';
import {
  attachmentFilenameSchema,
  attachmentMessageUuidSchema,
  CLOUD_AGENT_ATTACHMENT_MAX_COUNT,
} from '@kilocode/worker-utils/cloud-agent-attachments';
import {
  cloudAgentAttachmentKey,
  cloudAgentSandboxAttachmentPath,
  type CloudAgentAttachmentService,
} from '@kilocode/app-shared/cloud-agent';
import type { Attachments } from '../router/schemas.js';

export type AttachmentService = CloudAgentAttachmentService;

export type PresignedAttachment = {
  filename: string;
  signedUrl: string;
  localPath: string;
};

export function deriveAttachmentService(createdOnPlatform?: string): AttachmentService {
  return createdOnPlatform === 'app-builder' ? 'app-builder' : 'cloud-agent';
}

function validateAttachments(attachments: Attachments): void {
  if (!attachmentMessageUuidSchema.safeParse(attachments.path).success) {
    throw new Error('Invalid attachment message UUID');
  }

  if (
    attachments.files.length === 0 ||
    attachments.files.length > CLOUD_AGENT_ATTACHMENT_MAX_COUNT
  ) {
    throw new Error('Invalid attachment file count');
  }

  for (const filename of attachments.files) {
    const parsed = attachmentFilenameSchema.safeParse(filename);
    if (!parsed.success) {
      const hasShapeError = parsed.error.issues.some(issue => issue.code !== 'custom');
      const deniedIssue = parsed.error.issues.find(issue => issue.code === 'custom');
      throw new Error(
        hasShapeError || !deniedIssue ? 'Invalid attachment filename' : deniedIssue.message
      );
    }
  }
}

export async function buildPresignedAttachments(
  r2Client: R2Client,
  bucketName: string,
  sessionId: string,
  userId: string,
  service: AttachmentService,
  attachments: Attachments
): Promise<PresignedAttachment[]> {
  validateAttachments(attachments);

  const messageUuid = attachments.path;

  const presignedAttachments: PresignedAttachment[] = [];
  for (const filename of attachments.files) {
    presignedAttachments.push({
      filename,
      signedUrl: await r2Client.getSignedURL(
        bucketName,
        cloudAgentAttachmentKey({ userId, service, messageUuid, filename })
      ),
      localPath: cloudAgentSandboxAttachmentPath({ sessionId, userId, messageUuid, filename }),
    });
  }
  return presignedAttachments;
}
