import { z } from 'zod';
import {
  PreviewWorkspaceTargetIdSchema,
  PreviewWorktreeTargetIdSchema,
} from '@kilocode/uts-contracts';
import { canonicalOrganizationUuidSchema } from './organization-id';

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

/**
 * Canonical `getPreviewOptions` request: one flat preview target plus an
 * optional organization UUID, with unknown keys rejected.
 */
export const previewOptionsInputSchema = z
  .strictObject({
    worktreeId: PreviewWorktreeTargetIdSchema.optional(),
    cloudAgentSessionId: PreviewWorkspaceTargetIdSchema.optional(),
    organizationId: canonicalOrganizationUuidSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const hasWorktree = input.worktreeId !== undefined;
    const hasSession = input.cloudAgentSessionId !== undefined;
    if (hasWorktree === hasSession) {
      ctx.addIssue({ code: 'custom', message: 'Expected exactly one preview target' });
    }
  });

/** Canonical `getPreviewOptions` Worker response. */
export const workerPreviewOptionsSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({ enabled: z.literal(true), hostTemplate: z.string().min(1) }),
]);
