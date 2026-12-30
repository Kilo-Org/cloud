import { hasOrganizationAccess } from '@kilocode/worker-utils';
import { TRPCError } from '@trpc/server';
import { getPgDb } from '../../db/pg.js';
import { effectiveHostedTenant } from '../../hosted-tenant.js';
import { protectedProcedure } from '../auth.js';
import { listHostedRootSessions } from '../../session-sync-root-sessions.js';
import { assertHostedWorkspaceUser } from './hosted-workspace-repositories.js';
import {
  filterInteractiveSessionSso,
  requireInteractiveSessionSso,
} from '../../interactive-session-sso.js';
import {
  hostedSessionSummarySchema,
  listHostedSessionsInputSchema as listHostedSessionsInput,
  listHostedSessionsOutputSchema as listHostedSessionsOutput,
} from '../../shared/hosted-workspace-contracts.js';

export { hostedSessionSummarySchema, listHostedSessionsInput, listHostedSessionsOutput };

export const listHostedSessions = protectedProcedure
  .input(listHostedSessionsInput)
  .output(listHostedSessionsOutput)
  .query(async ({ input, ctx }) => {
    assertHostedWorkspaceUser(ctx);
    // A bound credential lists exactly its tenant: an organization, or the personal index for a
    // personal-bound token. An unbound credential keeps the previous rule and lists the caller's
    // personal roots plus the organizations it can still reach.
    const tenant = effectiveHostedTenant(ctx);
    if (tenant !== undefined && tenant.organizationId !== null) {
      if (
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
      await requireInteractiveSessionSso(ctx.env, tenant.organizationId);
    }
    const page = await listHostedRootSessions(ctx.env, ctx.executionCtx, {
      userId: ctx.userId,
      organizationId: tenant === undefined ? undefined : tenant.organizationId,
      limit: input.limit,
      cursor: input.cursor,
    });
    if (page === null) {
      throw new Error('Session Sync summaries are unavailable');
    }
    const items = await filterInteractiveSessionSso(
      ctx.env,
      page.items,
      item => item.organizationId
    );
    return {
      items: items.map(item => ({ ...item, userId: ctx.userId })),
      nextCursor: page.nextCursor,
    };
  });
