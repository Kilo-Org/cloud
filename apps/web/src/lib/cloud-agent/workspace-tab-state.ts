import 'server-only';

import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { queueWorkspaceUpdates } from './session-events';
import {
  workspaceTabImportLimits,
  workspaceTabSessionIdSchema as sessionIdSchema,
} from './workspace-tab-contract';
import {
  findWorkspaceRootMemberships,
  workspaceOpenTabOrderSql,
  workspaceRootMembershipSql,
  workspaceScopeCondition,
} from './worktree-session-manifest';

const scopeSchema = z.object({ organizationId: z.uuid().toLowerCase().nullable() });

export const workspaceTabInputSchema = scopeSchema.extend({
  worktreeId: cloudAgentWorktreeIdSchema,
  sessionId: sessionIdSchema,
});
export const reorderWorkspaceTabInputSchema = workspaceTabInputSchema.extend({
  beforeSessionId: sessionIdSchema.nullable(),
});
export const replaceWorkspaceTabInputSchema = scopeSchema.extend({
  worktreeId: cloudAgentWorktreeIdSchema,
  oldSessionId: sessionIdSchema,
  newSessionId: sessionIdSchema,
});
export const importWorkspaceTabsInputSchema = scopeSchema.extend({
  closedSessionIds: z.array(sessionIdSchema).max(workspaceTabImportLimits.maxClosedSessionIds),
  sessionOrderByWorktree: z
    .record(
      cloudAgentWorktreeIdSchema,
      z.array(sessionIdSchema).max(workspaceTabImportLimits.maxOrderSessionIdsPerWorktree)
    )
    .refine(
      orders => Object.keys(orders).length <= workspaceTabImportLimits.maxWorktrees,
      'Too many workspaces'
    )
    .refine(
      orders =>
        Object.values(orders).reduce((count, ids) => count + ids.length, 0) <=
        workspaceTabImportLimits.maxTotalOrderSessionIds,
      'Too many chat tabs'
    ),
});

export type WorkspaceTabScope = { userId: string; organizationId: string | null };
type WorkspaceTabDatabase = Pick<typeof db, 'select' | 'update' | 'transaction'>;
type TabUpdate = Pick<
  typeof cloud_agent_worktrees.$inferInsert,
  'closed_session_ids' | 'tab_order'
>;
type TabExpressions = { [Key in keyof Required<TabUpdate>]: SQL<string[]> };

function writableWorkspace(scope: WorkspaceTabScope, worktreeId?: string) {
  return and(
    workspaceScopeCondition(scope),
    worktreeId === undefined ? undefined : eq(cloud_agent_worktrees.worktree_id, worktreeId)
  );
}

function textArray(values: readonly string[]): SQL<string[]> {
  return sql`array[${sql.join(
    values.map(value => sql`${value}`),
    sql`, `
  )}]::text[]`;
}

async function updateTabs(
  scope: WorkspaceTabScope,
  worktreeId: string,
  sessionIds: readonly string[],
  expressions: TabExpressions,
  fromDb: WorkspaceTabDatabase
) {
  const rows = await fromDb.transaction(async tx => {
    const [workspace] = await tx
      .select({ worktreeId: cloud_agent_worktrees.worktree_id })
      .from(cloud_agent_worktrees)
      .where(writableWorkspace(scope, worktreeId))
      .for('update');
    if (!workspace) return [];
    return tx
      .update(cloud_agent_worktrees)
      .set(expressions)
      .where(
        and(
          writableWorkspace(scope, worktreeId),
          ...sessionIds.map(sessionId => workspaceRootMembershipSql(scope, sessionId))
        )
      )
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
  });
  if (rows.length === 0) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace chat not found' });
  }
  return { worktreeIds: rows.map(row => row.worktreeId) };
}

export function closeWorkspaceTab(
  scope: WorkspaceTabScope,
  input: z.infer<typeof workspaceTabInputSchema>,
  fromDb: WorkspaceTabDatabase = db
) {
  return updateTabs(
    scope,
    input.worktreeId,
    [input.sessionId],
    {
      closed_session_ids: sql`${textArray([input.sessionId])} || array_remove(${cloud_agent_worktrees.closed_session_ids}, ${input.sessionId})`,
      tab_order: sql`array_remove(${cloud_agent_worktrees.tab_order}, ${input.sessionId})`,
    },
    fromDb
  );
}

export async function reopenWorkspaceTab(
  scope: WorkspaceTabScope,
  input: z.infer<typeof workspaceTabInputSchema>,
  fromDb: WorkspaceTabDatabase = db
) {
  const result = await fromDb.transaction(async tx => {
    const [workspace] = await tx
      .select({
        worktreeId: cloud_agent_worktrees.worktree_id,
        closedSessionIds: cloud_agent_worktrees.closed_session_ids,
      })
      .from(cloud_agent_worktrees)
      .where(
        and(
          writableWorkspace(scope, input.worktreeId),
          workspaceRootMembershipSql(scope, input.sessionId)
        )
      )
      .for('update');
    if (!workspace) return null;
    if (!workspace.closedSessionIds.includes(input.sessionId)) {
      return { worktreeIds: [] as string[] };
    }
    const rows = await tx
      .update(cloud_agent_worktrees)
      .set({
        closed_session_ids: sql`array_remove(${cloud_agent_worktrees.closed_session_ids}, ${input.sessionId})`,
        tab_order: sql`case when ${input.sessionId} = any(${cloud_agent_worktrees.tab_order})
          then ${cloud_agent_worktrees.tab_order}
          else ${workspaceOpenTabOrderSql(scope)} || ${textArray([input.sessionId])} end`,
      })
      .where(
        and(
          writableWorkspace(scope, input.worktreeId),
          workspaceRootMembershipSql(scope, input.sessionId)
        )
      )
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
    return { worktreeIds: rows.map(row => row.worktreeId) };
  });
  if (!result) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Workspace chat not found' });
  }
  return result;
}

export function reorderWorkspaceTab(
  scope: WorkspaceTabScope,
  input: z.infer<typeof reorderWorkspaceTabInputSchema>,
  fromDb: WorkspaceTabDatabase = db
) {
  const remaining = sql<
    string[]
  >`array_remove(${workspaceOpenTabOrderSql(scope)}, ${input.sessionId})`;
  const tabOrder =
    input.beforeSessionId === null
      ? sql<string[]>`${remaining} || ${textArray([input.sessionId])}`
      : sql<string[]>`array(
          select value from (
            select value, ordinal * 2 as position
              from unnest(${remaining}) with ordinality as tabs(value, ordinal)
            union all select ${input.sessionId},
              coalesce(array_position(${remaining}, ${input.beforeSessionId})::bigint * 2 - 1,
                cardinality(${remaining})::bigint * 2 + 1)
          ) ordered_tabs order by position
        )`;
  return updateTabs(
    scope,
    input.worktreeId,
    input.beforeSessionId === null ? [input.sessionId] : [input.sessionId, input.beforeSessionId],
    {
      closed_session_ids: sql`${cloud_agent_worktrees.closed_session_ids}`,
      tab_order:
        input.beforeSessionId === input.sessionId
          ? sql`${cloud_agent_worktrees.tab_order}`
          : sql`case when ${input.sessionId} = any(${cloud_agent_worktrees.closed_session_ids})
              then ${cloud_agent_worktrees.tab_order}
              else ${tabOrder} end`,
    },
    fromDb
  );
}

export function replaceWorkspaceTab(
  scope: WorkspaceTabScope,
  input: z.infer<typeof replaceWorkspaceTabInputSchema>,
  fromDb: WorkspaceTabDatabase = db
) {
  if (input.oldSessionId === input.newSessionId) {
    return reopenWorkspaceTab(scope, { ...input, sessionId: input.newSessionId }, fromDb);
  }
  const withoutNew = sql<
    string[]
  >`array_remove(${workspaceOpenTabOrderSql(scope)}, ${input.newSessionId})`;
  return updateTabs(
    scope,
    input.worktreeId,
    [input.oldSessionId, input.newSessionId],
    {
      closed_session_ids: sql`${textArray([input.oldSessionId])} || array_remove(array_remove(
        ${cloud_agent_worktrees.closed_session_ids}, ${input.newSessionId}), ${input.oldSessionId})`,
      tab_order: sql`case when ${input.oldSessionId} = any(${withoutNew})
        then array_replace(${withoutNew}, ${input.oldSessionId}, ${input.newSessionId})
        else ${withoutNew} || ${textArray([input.newSessionId])} end`,
    },
    fromDb
  );
}

export async function importWorkspaceTabs(
  scope: WorkspaceTabScope,
  input: z.infer<typeof importWorkspaceTabsInputSchema>,
  fromDb: WorkspaceTabDatabase = db
) {
  const allIds = [
    ...new Set([...input.closedSessionIds, ...Object.values(input.sessionOrderByWorktree).flat()]),
  ];
  if (allIds.length === 0) return { worktreeIds: [] };
  const membershipById = await findWorkspaceRootMemberships(fromDb, scope, allIds);
  const groups = new Map<string, { closed: string[]; order: string[] }>();
  const group = (worktreeId: string) => {
    let value = groups.get(worktreeId);
    if (!value) {
      value = { closed: [], order: [] };
      groups.set(worktreeId, value);
    }
    return value;
  };
  const closedIds = new Set(input.closedSessionIds);
  for (const id of new Set(input.closedSessionIds.toReversed())) {
    const worktreeId = membershipById.get(id);
    if (worktreeId) group(worktreeId).closed.push(id);
  }
  for (const [worktreeId, order] of Object.entries(input.sessionOrderByWorktree)) {
    for (const id of new Set(order)) {
      if (!closedIds.has(id) && membershipById.get(id) === worktreeId)
        group(worktreeId).order.push(id);
    }
  }
  const worktreeIds = [...groups.keys()].sort();
  if (worktreeIds.length === 0) return { worktreeIds: [] };
  const importedArray = (field: 'closed' | 'order') => sql<
    string[]
  >`case ${cloud_agent_worktrees.worktree_id}
    ${sql.join(
      [...groups].map(([id, values]) => sql`when ${id} then ${textArray(values[field])}`),
      sql` `
    )}
    else '{}'::text[] end`;
  const unseenMembers = (ids: SQL<string[]>) => sql<string[]>`array(
    select value from unnest(${ids}) with ordinality as imported(value, ordinal)
    where not (value = any(${cloud_agent_worktrees.closed_session_ids} || ${cloud_agent_worktrees.tab_order}))
      and ${workspaceRootMembershipSql(scope, sql`imported.value`)}
    order by ordinal
  )`;
  const rows = await fromDb.transaction(async tx => {
    const condition = and(
      writableWorkspace(scope),
      inArray(cloud_agent_worktrees.worktree_id, worktreeIds)
    );
    await tx
      .select({ worktreeId: cloud_agent_worktrees.worktree_id })
      .from(cloud_agent_worktrees)
      .where(condition)
      .orderBy(cloud_agent_worktrees.worktree_id)
      .for('update');
    return tx
      .update(cloud_agent_worktrees)
      .set({
        closed_session_ids: sql`${cloud_agent_worktrees.closed_session_ids} || ${unseenMembers(importedArray('closed'))}`,
        tab_order: sql`${cloud_agent_worktrees.tab_order} || ${unseenMembers(importedArray('order'))}`,
      })
      .where(condition)
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
  });
  return { worktreeIds: rows.map(row => row.worktreeId) };
}

const workspaceTabProcedure = baseProcedure.input(scopeSchema).use(async ({ ctx, input, next }) => {
  assertSignedOrganizationScope(ctx, input.organizationId ?? undefined);
  if (input.organizationId !== null) await ensureOrganizationAccess(ctx, input.organizationId);
  return next({ ctx: { tabScope: { userId: ctx.user.id, organizationId: input.organizationId } } });
});

async function updateAndNotify(
  scope: WorkspaceTabScope,
  update: Promise<{ worktreeIds: string[] }>
) {
  const result = await update;
  queueWorkspaceUpdates(scope, result.worktreeIds);
  return result;
}

export const workspaceTabProcedures = {
  closeWorkspaceTab: workspaceTabProcedure
    .input(workspaceTabInputSchema)
    .mutation(({ ctx, input }) =>
      updateAndNotify(ctx.tabScope, closeWorkspaceTab(ctx.tabScope, input))
    ),
  reopenWorkspaceTab: workspaceTabProcedure
    .input(workspaceTabInputSchema)
    .mutation(({ ctx, input }) =>
      updateAndNotify(ctx.tabScope, reopenWorkspaceTab(ctx.tabScope, input))
    ),
  reorderWorkspaceTab: workspaceTabProcedure
    .input(reorderWorkspaceTabInputSchema)
    .mutation(({ ctx, input }) =>
      updateAndNotify(ctx.tabScope, reorderWorkspaceTab(ctx.tabScope, input))
    ),
  replaceWorkspaceTab: workspaceTabProcedure
    .input(replaceWorkspaceTabInputSchema)
    .mutation(({ ctx, input }) =>
      updateAndNotify(ctx.tabScope, replaceWorkspaceTab(ctx.tabScope, input))
    ),
  importWorkspaceTabs: workspaceTabProcedure
    .input(importWorkspaceTabsInputSchema)
    .mutation(({ ctx, input }) =>
      updateAndNotify(ctx.tabScope, importWorkspaceTabs(ctx.tabScope, input))
    ),
};
