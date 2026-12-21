import { z } from 'zod';
import { worktreeIdSchema, workspaceAnchorSessionIdSchema } from './kilo-session-id.js';

export const previewTargetSchema = z.union([
  z.object({
    worktreeId: worktreeIdSchema,
    cloudAgentSessionId: z.never().optional(),
  }),
  z.object({
    cloudAgentSessionId: workspaceAnchorSessionIdSchema,
    worktreeId: z.never().optional(),
  }),
]);

export type PreviewTarget = z.infer<typeof previewTargetSchema>;
