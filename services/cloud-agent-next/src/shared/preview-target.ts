import { z } from 'zod';
import { cloudAgentSessionIdSchema, cloudAgentWorktreeIdSchema } from './kilo-session-id.js';

export const previewTargetSchema = z.union([
  z.object({
    worktreeId: cloudAgentWorktreeIdSchema,
    cloudAgentSessionId: z.never().optional(),
  }),
  z.object({
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    worktreeId: z.never().optional(),
  }),
]);

export type PreviewTarget = z.infer<typeof previewTargetSchema>;
