import { TRPCError } from '@trpc/server';
import { isPreviewEnabled, previewHostTemplate, previewTargetId } from '../../preview/host.js';
import {
  previewOptionsInputSchema,
  workerPreviewOptionsSchema,
} from '../../shared/preview-target.js';
import { cloudAgentPreviewOptionsReadProcedure } from '../auth.js';
import { assertHostedTenant, effectiveHostedTenant } from '../../hosted-tenant.js';

/**
 * Tells the web app whether to offer preview for a target, and its preview
 * hostname with a `{port}` placeholder. The Worker's suffix turns preview on;
 * the Worker owns the label format, so the web app needs no preview
 * configuration of its own. The hostname is not a secret: entry needs a ticket.
 * Legacy callers can pass `organizationId`, but it does not affect the result.
 */
export const getPreviewOptions = cloudAgentPreviewOptionsReadProcedure
  .input(previewOptionsInputSchema)
  .output(workerPreviewOptionsSchema)
  .query(({ ctx, input }) => {
    assertHostedTenant(effectiveHostedTenant(ctx), input.organizationId);
    const suffix = ctx.env.PREVIEW_HOST_SUFFIX;
    if (ctx.utsSessionReaderUserId !== undefined && input.organizationId !== undefined) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Preview scope is personal only' });
    }
    if (!isPreviewEnabled(suffix)) return { enabled: false as const };
    const targetId = previewTargetId(input);
    if (targetId === null) return { enabled: false as const };
    const hostTemplate = previewHostTemplate(targetId, suffix);
    if (hostTemplate === null) return { enabled: false as const };
    return { enabled: true as const, hostTemplate };
  });
