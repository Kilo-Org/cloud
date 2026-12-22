import { z } from 'zod';
import {
  PreviewWorkspaceTargetIdSchema,
  PreviewWorktreeTargetIdSchema,
} from '@kilocode/uts-contracts';

export const previewTargetSchema = z.union([
  z.object({
    worktreeId: PreviewWorktreeTargetIdSchema,
    cloudAgentSessionId: z.never().optional(),
  }),
  z.object({
    cloudAgentSessionId: PreviewWorkspaceTargetIdSchema,
    worktreeId: z.never().optional(),
  }),
]);

export type PreviewTarget = z.infer<typeof previewTargetSchema>;
