import { z } from 'zod';

export const MAX_AUTO_COMMIT_MESSAGE_BYTES = 16 * 1024;
export const MAX_AUTO_COMMIT_REPOSITORY_LENGTH = 500;

export const commitHashSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const commitPushStatusSchema = z.enum(['pushed', 'failed', 'not_attempted', 'unknown']);
export type CommitPushStatus = z.infer<typeof commitPushStatusSchema>;

export const commitMessageSchema = z
  .string()
  .max(MAX_AUTO_COMMIT_MESSAGE_BYTES)
  .refine(
    message => new TextEncoder().encode(message).byteLength <= MAX_AUTO_COMMIT_MESSAGE_BYTES,
    'Commit message exceeds the size limit'
  );

/**
 * The single declaration of a stored auto-commit record. Wire completion
 * events reuse this shape with every commit field optional, so a new field
 * reaches storage, the SDK, and the protocol from one place.
 */
export const autoCommitRecordShape = {
  repository: z.string().min(1).max(MAX_AUTO_COMMIT_REPOSITORY_LENGTH).optional(),
  commitHash: commitHashSchema,
  commitMessage: commitMessageSchema,
  messageId: z.string().min(1).max(256),
  userMessageId: z.string().min(1).max(256),
  committedAt: z.iso.datetime({ offset: true }),
  pushStatus: commitPushStatusSchema,
  commitMessageTruncated: z.literal(true).optional(),
};

export const autoCommitRecordSchema = z.object(autoCommitRecordShape);
export type AutoCommitRecord = z.infer<typeof autoCommitRecordSchema>;
