import {
  cloudAgentWorktreeIdSchema,
  sessionIdSchema,
  validateCloudAgentRootSessionsCursor,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { protectedProcedure } from '../auth.js';
import { listHostedRootSessions } from '../../session-sync-root-sessions.js';

export const listHostedSessionsInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(100),
    cursor: z
      .string()
      .min(1)
      .max(256)
      .refine(validateCloudAgentRootSessionsCursor, 'Invalid hosted sessions cursor')
      .optional(),
  })
  .strict();

export const hostedSessionSummarySchema = z
  .object({
    kiloSessionId: sessionIdSchema,
    cloudAgentSessionId: z.string().min(1),
    workspaceId: cloudAgentWorktreeIdSchema.nullable(),
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    title: z.string().max(512).nullable(),
    gitUrl: z.string().max(2048).nullable(),
    gitBranch: z.string().max(512).nullable(),
    profileId: z.string().nullable(),
    createdOnPlatform: z.string().min(1),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
  })
  .strict();

export const listHostedSessionsOutput = z
  .object({
    items: z.array(hostedSessionSummarySchema),
    nextCursor: z.string().min(1).max(256).refine(validateCloudAgentRootSessionsCursor).nullable(),
  })
  .strict();

export const listHostedSessions = protectedProcedure
  .input(listHostedSessionsInput)
  .output(listHostedSessionsOutput)
  .query(async ({ input, ctx }) => {
    // An organization-bound credential lists only that organization's roots. A caller with no
    // hosted tenant, or a personal one, stays in its personal index: this endpoint has no
    // organization selector, so the narrower tenant is the correct one.
    const tenant = effectiveHostedTenant(ctx);
    const page = await listHostedRootSessions(ctx.env, undefined, {
      userId: ctx.userId,
      organizationId: tenant?.organizationId ?? null,
      limit: input.limit,
      cursor: input.cursor,
    });
    if (page === null) {
      throw new Error('Session Sync summaries are unavailable');
    }
    return {
      items: page.items.map(item => ({ ...item, userId: ctx.userId })),
      nextCursor: page.nextCursor,
    };
  });
