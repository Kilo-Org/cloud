import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { isPreviewEnabled, previewHostTemplate, previewTargetId } from '../../preview/host.js';
import { previewTargetSchema } from '../../shared/preview-target.js';
import { cloudAgentPreviewOptionsReadProcedure } from '../auth.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';
import { canonicalOrganizationId } from '../../shared/organization-id.js';

const previewOptionsInputSchema = z
  .object({
    worktreeId: z.string().max(256).optional(),
    cloudAgentSessionId: z.string().max(256).optional(),
    organizationId: z.string().max(256).transform(canonicalOrganizationId).optional(),
  })
  .strict()
  .transform((input, ctx) => {
    const target = previewTargetSchema.safeParse(input);
    if (!target.success) {
      ctx.addIssue({ code: 'custom', message: 'Expected exactly one preview target' });
      return z.NEVER;
    }
    return { target: target.data, organizationId: input.organizationId };
  });

/**
 * Tells the web app whether to offer preview for a target, and its preview
 * hostname with a `{port}` placeholder. The Worker's suffix turns preview on;
 * the Worker owns the label format, so the web app needs no preview
 * configuration of its own. The hostname is not a secret: entry needs a ticket.
 * Legacy callers can pass `organizationId`, but it does not affect the result.
 */
export const getPreviewOptions = cloudAgentPreviewOptionsReadProcedure
  .input(previewOptionsInputSchema)
  .output(
    z.discriminatedUnion('enabled', [
      z.object({ enabled: z.literal(false) }).strict(),
      z.object({ enabled: z.literal(true), hostTemplate: z.string() }).strict(),
    ])
  )
  .query(({ ctx, input }) => {
    assertHostedTenant(effectiveHostedTenant(ctx), input.organizationId);
    const suffix = ctx.env.PREVIEW_HOST_SUFFIX;
    if (ctx.utsSessionReaderUserId !== undefined && input.organizationId !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Preview scope is personal only' });
    }
    if (!isPreviewEnabled(suffix)) return { enabled: false as const };
    const targetId = previewTargetId(input.target);
    if (targetId === null) return { enabled: false as const };
    const hostTemplate = previewHostTemplate(targetId, suffix);
    if (hostTemplate === null) return { enabled: false as const };
    return { enabled: true as const, hostTemplate };
  });
