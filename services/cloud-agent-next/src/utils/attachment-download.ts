import type { R2Client } from '@kilocode/worker-utils';
import {
  AttachmentsSchema,
  buildCloudAgentAttachmentObjectKey,
  type CloudAgentAttachmentService,
} from '@kilocode/worker-utils/cloud-agent-attachments';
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

function sanitizeLocalPathSegment(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9-_]/g, '-');
  if (sanitized.length === 0) {
    throw new Error('Invalid attachment path segment');
  }
  return sanitized;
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

  const filenameIssues = issues
    .filter(issue => issue.path[0] === 'files' && typeof issue.path[1] === 'number')
    .sort((a, b) => (a.path[1] as number) - (b.path[1] as number));
  const firstFilenameIssue = filenameIssues[0];
  if (firstFilenameIssue?.message.startsWith('Attachment extension ')) {
    throw new Error(firstFilenameIssue.message);
  }

  throw new Error('Invalid attachment filename');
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
        buildCloudAgentAttachmentObjectKey({ userId, service, messageUuid, filename })
      ),
      localPath: `${tmpDir}/${filename}`,
    });
  }
  return presignedAttachments;
}
