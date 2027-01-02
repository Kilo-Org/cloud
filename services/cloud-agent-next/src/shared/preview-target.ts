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
 * optional organization UUID, with unknown keys rejected. The union is
 * JSON-Schema-representable, so the MCP catalog preserves the exactly-one
 * target contract instead of dropping a refinement.
 */
export const previewOptionsInputSchema = z.union([
  z.strictObject({
    worktreeId: PreviewWorktreeTargetIdSchema,
    cloudAgentSessionId: z.never().optional(),
    organizationId: canonicalOrganizationUuidSchema.optional(),
  }),
  z.strictObject({
    cloudAgentSessionId: PreviewWorkspaceTargetIdSchema,
    worktreeId: z.never().optional(),
    organizationId: canonicalOrganizationUuidSchema.optional(),
  }),
]);

/** Canonical `getPreviewOptions` Worker response. */
export const workerPreviewOptionsSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(false) }),
  z.strictObject({ enabled: z.literal(true), hostTemplate: z.string().min(1) }),
]);
