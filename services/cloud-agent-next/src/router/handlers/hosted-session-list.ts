import {
  cloudAgentWorktreeIdSchema,
  sessionIdSchema,
  validateCloudAgentRootSessionsCursor,
} from '@kilocode/session-ingest-contracts';
import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { getPgDb } from '../../db/pg.js';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import {
  filterInteractiveSessionSsoItems,
  requireInteractiveSessionSso,
} from '../../interactive-session-sso.js';
import { protectedProcedure } from '../auth.js';
import { listHostedRootSessions } from '../../session-sync-root-sessions.js';
import { assertHostedWorkspaceUser } from './hosted-workspace-repositories.js';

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
    assertHostedWorkspaceUser(ctx);
    // A bound credential lists exactly its tenant: an organization, or the personal index for a
    // personal-bound token. An unbound credential keeps the previous rule and lists the caller's
    // personal roots plus the organizations it can still reach.
    const tenant = effectiveHostedTenant(ctx);
    if (
      tenant !== undefined &&
      tenant.organizationId !== null &&
      !(await hasOrganizationAccess(getPgDb(ctx.env), {
        kiloUserId: ctx.userId,
        organizationId: tenant.organizationId,
      }))
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Organization access denied',
      });
    }
    if (tenant !== undefined && tenant.organizationId !== null) {
      await requireInteractiveSessionSso(ctx.env, tenant.organizationId);
    }
    const page = await listHostedRootSessions(ctx.env, undefined, {
      userId: ctx.userId,
      organizationId: tenant === undefined ? undefined : tenant.organizationId,
      limit: input.limit,
      cursor: input.cursor,
    });
    if (page === null) {
      throw new Error('Session Sync summaries are unavailable');
    }
    const items = await filterInteractiveSessionSsoItems(
      ctx.env,
      page.items,
      item => item.organizationId
    );
    return {
      items: items.map(item => ({ ...item, userId: ctx.userId })),
      nextCursor: page.nextCursor,
    };
  });
