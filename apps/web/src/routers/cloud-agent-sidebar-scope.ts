import 'server-only';
import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete';
import {
  cloudAgentSessionIdSchema,
  cloudAgentWorktreeIdSchema,
} from '@kilocode/session-ingest-contracts';
import { cloudAgentScopedProcedureNames } from '@kilocode/worker-utils/cloud-agent-authority';
import { type SidebarOperation } from '@kilocode/worker-utils/workspace-sidebar-grant';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull, type AnyColumn, type SQL } from 'drizzle-orm';
import * as z from 'zod';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import {
  createCloudAgentNextClient,
  rethrowCloudAgentError,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure, type TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
} from '@kilocode/web-shared/routers/organizations/utils';
import { queueWorkspaceUpdates } from '@/lib/cloud-agent/session-events';

export const uuidSchema = z.uuid().transform(id => id.toLowerCase());

export const scopeInputSchema = z.object({
  organizationId: canonicalOrganizationIdSchema.nullable(),
});

export const workspaceSessionIdSchema = cloudAgentSessionIdSchema;

export type SidebarScope = { userId: string; organizationId: string | null };

type OwnerScopedTable = {
  kilo_user_id: AnyColumn;
  organization_id: AnyColumn;
};

export function ownerScopeCondition(table: OwnerScopedTable, scope: SidebarScope): SQL {
  return and(
    eq(table.kilo_user_id, scope.userId),
    scope.organizationId === null
      ? isNull(table.organization_id)
      : eq(table.organization_id, scope.organizationId)
  ) as SQL;
}

/**
 * A Cloud Agent parent may only reach the sidebar surface through the shared
 * authority allowlist, which permits only the folder procedures below. Revalidate
 * the live parent on the Worker before the transaction opens, so a revoked
 * authority or a remote failure cannot write.
 */
async function revalidateScopedFolderAccess(
  ctx: TRPCContext,
  procedure: string,
  organizationId: string | null,
  rawInput: unknown
): Promise<void> {
  const authority = ctx.cloudAgentAuthority;
  if (authority === undefined) return;
  const workspaceFolders = cloudAgentScopedProcedureNames.workspaceFolders;
  if (
    (procedure !== workspaceFolders.list && procedure !== workspaceFolders.moveWorktree) ||
    authority.ownerId !== ctx.user.id ||
    authority.organizationId !== organizationId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Cloud Agent authority denied' });
  }

  const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
    headers: ctx.headersList,
    ...(authority.organizationId === null ? {} : { organizationId: authority.organizationId }),
    tokenSource: 'cloud-agent',
  });
  const client = createCloudAgentNextClient(token);

  let operation: SidebarOperation = { type: 'list' };
  if (procedure === workspaceFolders.moveWorktree) {
    const target = z
      .object({
        cloudAgentSessionId: workspaceSessionIdSchema,
        worktreeId: cloudAgentWorktreeIdSchema,
      })
      .safeParse(rawInput);
    if (!target.success) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'A child workspace is required' });
    }
    operation = {
      type: 'move',
      childSessionId: target.data.cloudAgentSessionId,
      worktreeId: target.data.worktreeId,
    };
  }
  const derived = z
    .strictObject({ proof: z.string().min(1).max(8192) })
    .safeParse(await client.authorizeWorkspaceSidebar({ operation }).catch(rethrowCloudAgentError));
  if (!derived.success) {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Workspace authority is temporarily unavailable',
    });
  }
}

async function authorizeSidebarScope(
  ctx: TRPCContext,
  procedure: string,
  organizationId: string | null,
  rawInput: unknown
): Promise<SidebarScope> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (organizationId !== null) await assertOrganizationSso(ctx, organizationId);
  await revalidateScopedFolderAccess(ctx, procedure, organizationId, rawInput);
  return { userId: ctx.user.id, organizationId };
}

async function assertReadableSidebarScope(scope: SidebarScope): Promise<void> {
  if (scope.organizationId === null) {
    const [user] = await db
      .select({ blockedReason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, scope.userId));
    if (!user || isGoneOrDeletingBlockedReason(user.blockedReason)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace folders are unavailable' });
    }
    return;
  }

  const organizationId = scope.organizationId;
  const [account] = await db
    .select({
      blockedReason: kilocode_users.blocked_reason,
      membershipId: organization_memberships.id,
      activeOrganizationId: organizations.id,
    })
    .from(kilocode_users)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.kilo_user_id, kilocode_users.id),
        eq(organization_memberships.organization_id, organizationId)
      )
    )
    .leftJoin(
      organizations,
      and(
        eq(organizations.id, organization_memberships.organization_id),
        isNull(organizations.deleted_at)
      )
    )
    .where(eq(kilocode_users.id, scope.userId));
  if (!account || isGoneOrDeletingBlockedReason(account.blockedReason)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace folders are unavailable' });
  }
  if (!account.membershipId || !account.activeOrganizationId) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization membership required' });
  }
}

export const cloudAgentSidebarReadScopeProcedure = baseProcedure
  .input(scopeInputSchema)
  .use(async ({ ctx, input, path, getRawInput, next }) => {
    const scope = await authorizeSidebarScope(ctx, path, input.organizationId, await getRawInput());
    await assertReadableSidebarScope(scope);
    const result = await next({ ctx: { sidebarDb: db, sidebarScope: scope } });
    if (!result.ok) throw result.error;
    return result;
  });

export const cloudAgentSidebarScopeProcedure = baseProcedure
  .input(scopeInputSchema)
  .use(async ({ ctx, input, path, getRawInput, next }) => {
    const scope = await authorizeSidebarScope(ctx, path, input.organizationId, await getRawInput());
    const changedWorktreeIds = new Set<string>();
    const committed = await db.transaction(async tx => {
      const [user] = await tx
        .select({ blockedReason: kilocode_users.blocked_reason })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, scope.userId))
        .for('no key update');

      if (!user || isGoneOrDeletingBlockedReason(user.blockedReason)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Workspace folders are unavailable' });
      }

      if (scope.organizationId !== null) {
        const [membership] = await tx
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
          .where(
            and(
              eq(organization_memberships.kilo_user_id, scope.userId),
              eq(organization_memberships.organization_id, scope.organizationId),
              isNull(organizations.deleted_at)
            )
          )
          .for('share', { of: organization_memberships });
        if (!membership) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Organization membership required' });
        }
      }

      const result = await next({
        ctx: { sidebarDb: tx, sidebarScope: scope, changedWorktreeIds },
      });
      if (!result.ok) throw result.error;
      return result;
    });
    if (changedWorktreeIds.size > 0) queueWorkspaceUpdates(scope, [...changedWorktreeIds]);
    return committed;
  });
