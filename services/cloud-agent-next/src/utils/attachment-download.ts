import type { R2Client } from '@kilocode/worker-utils';
import {
  AttachmentsSchema,
  buildAttachmentObjectKey,
  type AttachmentService,
} from '@kilocode/worker-utils/cloud-agent-attachments';
import type { Attachments } from '../router/schemas.js';

export type { AttachmentService };

export type PresignedAttachment = {
  filename: string;
  signedUrl: string;
  localPath: string;
};

export function deriveAttachmentService(createdOnPlatform?: string): AttachmentService {
  return createdOnPlatform === 'app-builder' ? 'app-builder' : 'cloud-agent';
}

function sanitizeLocalPathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9-_]/g, '-');
}

function validateAttachments(attachments: Attachments): void {
  const parsed = AttachmentsSchema.safeParse(attachments);
  if (parsed.success) return;

  const issues = parsed.error.issues;
  if (issues.some(issue => issue.path[0] === 'path')) {
    throw new Error('Invalid attachment message UUID');
  }
  if (issues.some(issue => issue.path[0] === 'files' && issue.path.length === 1)) {
    throw new Error('Invalid attachment file count');
  }
  const filenameIssue = issues.find(issue => issue.path[0] === 'files' && issue.path.length > 1);
  if (filenameIssue) {
    throw new Error(
      filenameIssue.message.startsWith('Attachment filename must be')
        ? 'Invalid attachment filename'
        : filenameIssue.message
    );
  }
  throw new Error(issues[0]?.message ?? 'Invalid attachments');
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
  const tmpDir = `/tmp/attachments/${sanitizeLocalPathSegment(sessionId)}/${sanitizeLocalPathSegment(userId)}/${messageUuid}`;

  const presignedAttachments: PresignedAttachment[] = [];
  for (const filename of attachments.files) {
    presignedAttachments.push({
      filename,
      signedUrl: await r2Client.getSignedURL(
        bucketName,
        buildAttachmentObjectKey({ userId, service, messageUuid, filename })
      ),
      localPath: `${tmpDir}/${filename}`,
    });
  }
  return presignedAttachments;
}
