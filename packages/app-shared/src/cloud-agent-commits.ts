import { fullCommitShaSchema } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';

export const MAX_AUTO_COMMIT_MESSAGE_BYTES = 16 * 1024;
export const AUTO_COMMIT_REPOSITORY_MAX_LENGTH = 500;

export const AUTO_COMMIT_PUSH_STATUSES = ['pushed', 'failed', 'not_attempted', 'unknown'] as const;

export type AutoCommitPushStatus = (typeof AUTO_COMMIT_PUSH_STATUSES)[number];

export const autoCommitPushStatusSchema = z.enum(AUTO_COMMIT_PUSH_STATUSES);

export const commitHashSchema = fullCommitShaSchema;

export const autoCommitRecordSchema = z.object({
  repository: z.string().min(1).max(AUTO_COMMIT_REPOSITORY_MAX_LENGTH).optional(),
  commitHash: commitHashSchema,
  commitMessage: z
    .string()
    .max(MAX_AUTO_COMMIT_MESSAGE_BYTES)
    .refine(
      message => new TextEncoder().encode(message).byteLength <= MAX_AUTO_COMMIT_MESSAGE_BYTES,
      'Commit message exceeds the size limit'
    ),
  userMessageId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  committedAt: z.string().datetime({ offset: true }),
  pushStatus: autoCommitPushStatusSchema,
  commitMessageTruncated: z.literal(true).optional(),
});

export type AutoCommitRecord = z.infer<typeof autoCommitRecordSchema>;
