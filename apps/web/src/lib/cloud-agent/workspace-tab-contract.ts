import { z } from 'zod';
import { isBindableSessionValue } from './workspace-scope';

export const workspaceTabSessionIdMaxLength = 200;
export const workspaceTabSessionIdSchema = z
  .string()
  .min(1)
  .max(workspaceTabSessionIdMaxLength)
  .refine(isBindableSessionValue, 'Session id contains invalid characters');

export const workspaceTabImportLimits = {
  maxClosedSessionIds: 10_000,
  maxWorktrees: 500,
  maxOrderSessionIdsPerWorktree: 2_000,
  maxTotalOrderSessionIds: 10_000,
} as const;
