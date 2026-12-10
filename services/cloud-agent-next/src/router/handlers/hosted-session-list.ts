import {
  cloudAgentWorktreeIdSchema,
  sessionIdSchema,
  validateCloudAgentRootSessionsCursor,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { protectedProcedure } from '../auth.js';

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
    const tenant = effectiveHostedTenant(ctx);
    const params = { kiloUserId: ctx.userId, limit: input.limit, cursor: input.cursor };
    const page = tenant
      ? await ctx.env.SESSION_INGEST.listTenantCloudAgentRootSessions(tenant.organizationId, params)
      : await ctx.env.SESSION_INGEST.listCloudAgentRootSessions(params);
    return {
      items: page.items.map(item => ({ ...item, userId: ctx.userId })),
      nextCursor: page.nextCursor,
    };
  });
