import { z } from 'zod';

export const workspaceTabSessionIdMaxLength = 200;
export const workspaceTabSessionIdSchema = z
  .string()
  .min(1)
  .max(workspaceTabSessionIdMaxLength)
  .refine(value => value.isWellFormed() && !value.includes('\0'), 'Invalid chat id');

export const workspaceTabImportLimits = {
  maxClosedSessionIds: 10_000,
  maxWorktrees: 500,
  maxOrderSessionIdsPerWorktree: 2_000,
  maxTotalOrderSessionIds: 10_000,
} as const;
