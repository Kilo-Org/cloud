import 'server-only';
import {
  cli_sessions_v2,
  cloud_agent_workspace_folders,
  cloud_agent_worktrees,
  operation_ledgers,
} from '@kilocode/db/schema';
import {
  WORKSPACE_SESSION_ID_PREFIX,
  WORKSPACE_SESSION_ID_PREFIX_PATTERN,
  WORKTREE_ID_PREFIX,
  appendWorktreeSessionManifestEntries,
  parseWorktreeSessionManifest,
  cloudAgentWorktreeIdSchema,
  cloudAgentWorktreeLedgerLocationSchema,
  type CloudAgentWorktreeLocation,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { TRPCError } from '@trpc/server';
import { and, asc, eq, exists, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import * as z from 'zod';
import { isUniqueViolation } from '@/lib/db-errors';
import { isTransientRuntimeError, throwIfCallerAborted } from '@/lib/session-trpc-errors';
import {
  SMART_FOLDER_WORKTREE_ORDER_LIMIT,
  smartFolderPresetSchema,
  workspaceFolderColorSchema,
  workspaceFolderKindSchema,
  workspaceFolderNameSchema,
  workspaceFolderSortModeSchema,
  type WorkspaceFolder,
} from '@/lib/cloud-agent/workspace-folders';
import { type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createControlTokenForRequest } from '@/lib/auth/resource-delegation';
import {
  createCloudAgentNextClient,
  rethrowCloudAgentError,
} from '@/lib/cloud-agent-next/cloud-agent-client';
import {
  cloudAgentSidebarReadScopeProcedure,
  cloudAgentSidebarScopeProcedure,
  ownerScopeCondition,
  scopeInputSchema,
  uuidSchema,
  workspaceSessionIdSchema,
  type SidebarScope,
} from './cloud-agent-sidebar-scope';
import { validatedRootManifestEntries } from './worktree-session-manifest';

// Matches `workspace_${z.uuid()}` with the same RFC 9562, nil, and max UUID
// grammar as `z.uuid()`, so the list semi-join agrees with
// `workspaceSessionIdSchema.safeParse`.
const WORKSPACE_SESSION_ID_SQL_PATTERN = `^${WORKSPACE_SESSION_ID_PREFIX_PATTERN}(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`;

const folderInputSchema = z.object({ folderId: uuidSchema });
const folderOutputSchema = z.object({
  id: z.uuid(),
  name: workspaceFolderNameSchema,
  color: workspaceFolderColorSchema,
  kind: workspaceFolderKindSchema,
  smartPreset: smartFolderPresetSchema.nullable(),
  sortMode: workspaceFolderSortModeSchema,
  manualWorktreeOrder: z.array(z.string()),
  worktreeIds: z.array(z.string()),
});

const folderFields = {
  id: cloud_agent_workspace_folders.id,
  name: cloud_agent_workspace_folders.name,
  color: cloud_agent_workspace_folders.color,
  kind: cloud_agent_workspace_folders.kind,
  smartPreset: cloud_agent_workspace_folders.smart_preset,
  sortMode: cloud_agent_workspace_folders.sort_mode,
  manualWorktreeOrder: cloud_agent_workspace_folders.manual_worktree_order,
};

function ownedRootSessions(tx: DrizzleTransaction, scope: SidebarScope, worktreeId: string) {
  return tx
    .select({
      createdAt: cli_sessions_v2.created_at,
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        ownerScopeCondition(cli_sessions_v2, scope),
        eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id));
}

function ownedRootSessionsForWorktrees(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  worktreeIds: readonly string[]
) {
  return tx
    .select({
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      createdAt: cli_sessions_v2.created_at,
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        ownerScopeCondition(cli_sessions_v2, scope),
        inArray(cli_sessions_v2.cloud_agent_worktree_id, [...worktreeIds]),
        isNull(cli_sessions_v2.parent_session_id)
      )
    )
    .orderBy(
      asc(cli_sessions_v2.cloud_agent_worktree_id),
      asc(cli_sessions_v2.created_at),
      asc(cli_sessions_v2.session_id)
    );
}

type OwnedRootSession = {
  worktreeId: string | null;
  createdAt: string;
  sessionId: string;
  cloudAgentSessionId: string | null;
};

function groupOwnedRootSessions(
  rows: readonly OwnedRootSession[]
): Map<string, OwnedRootSession[]> {
  const rootsByWorktree = new Map<string, OwnedRootSession[]>();
  for (const row of rows) {
    if (row.worktreeId === null) continue;
    const roots = rootsByWorktree.get(row.worktreeId);
    if (roots) roots.push(row);
    else rootsByWorktree.set(row.worktreeId, [row]);
  }
  return rootsByWorktree;
}

const worktreeRuntimeAllocationSchema = cloudAgentWorktreeLedgerLocationSchema;

/**
 * Runtime locations for a worktree materialized from a standalone session.
 *
 * Worktree rows created when a Cloud Agent session starts record the sandbox
 * that hosts it. Filing an already-ungrouped session has no create event, so
 * the row would start with `runtime_locations: []` and worktree deletion
 * could not locate the sandbox to tear it down. Read the same `create_cloud`
 * ledger entry that deletion's ownership fallback reads, so the materialized
 * row carries the location the teardown path needs.
 */
async function readWorktreeRuntimeLocationsBySessionIds(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  cloudAgentSessionIds: readonly string[]
): Promise<Map<string, CloudAgentWorktreeLocation[]>> {
  const uniqueSessionIds = [...new Set(cloudAgentSessionIds)];
  const locationsBySession = new Map<string, CloudAgentWorktreeLocation[]>();
  if (uniqueSessionIds.length === 0) return locationsBySession;

  const rows = await tx
    .select({
      cloudAgentSessionId: sql<string>`${operation_ledgers.canonical_result}->>'cloudAgentSessionId'`,
      organizationId: operation_ledgers.organization_id,
      canonicalResult: operation_ledgers.canonical_result,
    })
    .from(operation_ledgers)
    .where(
      and(
        eq(operation_ledgers.kilo_user_id, scope.userId),
        eq(operation_ledgers.domain, 'session'),
        eq(operation_ledgers.intent, 'create_cloud'),
        isNull(operation_ledgers.resource_key),
        sql`${operation_ledgers.canonical_result}->>'cloudAgentSessionId' = ANY(${sql.param(uniqueSessionIds)}::text[])`
      )
    );

  const locationsByKey = new Map<string, Map<string, CloudAgentWorktreeLocation>>();
  for (const row of rows) {
    // Match the row's scope the way deletion's allocation fallback does
    // (`allocationLocation`), rather than filtering `organization_id` in SQL:
    // the column is text and a narrowing predicate would silently drop rows.
    if (row.organizationId !== scope.organizationId) continue;
    const allocation = worktreeRuntimeAllocationSchema.safeParse(row.canonicalResult);
    if (!allocation.success || allocation.data.cloudAgentSessionId !== row.cloudAgentSessionId) {
      continue;
    }
    const { sandboxId, sandboxProvider } = allocation.data;
    let locations = locationsByKey.get(row.cloudAgentSessionId);
    if (!locations) {
      locations = new Map();
      locationsByKey.set(row.cloudAgentSessionId, locations);
    }
    locations.set(`${sandboxProvider}:${sandboxId}`, { sandboxId, provider: sandboxProvider });
  }

  for (const sessionId of uniqueSessionIds) {
    const locations = locationsByKey.get(sessionId);
    // Two distinct allocations mean the workspace was relocated; seeding either
    // would advertise a sandbox that no longer hosts it, so refuse to seed.
    if (locations && locations.size > 1) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Workspace runtime history is unavailable. Refresh and try again.',
      });
    }
    locationsBySession.set(sessionId, locations ? [...locations.values()] : []);
  }
  return locationsBySession;
}

async function readWorktreeRuntimeLocations(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  cloudAgentSessionId: string
): Promise<CloudAgentWorktreeLocation[]> {
  const locations = await readWorktreeRuntimeLocationsBySessionIds(tx, scope, [
    cloudAgentSessionId,
  ]);
  return locations.get(cloudAgentSessionId) ?? [];
}

async function lockMovableWorktree(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  worktreeId: string
) {
  const selectWorktree = () =>
    tx
      .select()
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
      .for('update');

  let [worktree] = await selectWorktree();
  let inserted = false;
  if (!worktree) {
    const roots = await ownedRootSessions(tx, scope, worktreeId);
    const firstRoot = roots.find(
      root => workspaceSessionIdSchema.safeParse(root.cloudAgentSessionId).success
    );
    if (!firstRoot) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
    }
    // The row may be missing because the worktree predates metadata
    // registration. Seed the location deletion needs from the same ledger
    // entry the standalone moveSession path uses, so this path cannot leave
    // runtime_locations empty either.
    const runtimeLocations = await readWorktreeRuntimeLocations(
      tx,
      scope,
      workspaceSessionIdSchema.parse(firstRoot.cloudAgentSessionId)
    );
    const [created] = await tx
      .insert(cloud_agent_worktrees)
      .values({
        worktree_id: worktreeId,
        kilo_user_id: scope.userId,
        organization_id: scope.organizationId,
        created_at: firstRoot.createdAt,
        runtime_locations: runtimeLocations,
      })
      .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id })
      .returning({ worktreeId: cloud_agent_worktrees.worktree_id });
    inserted = created !== undefined;
    [worktree] = await selectWorktree();
  }

  if (
    !worktree ||
    worktree.kilo_user_id !== scope.userId ||
    worktree.organization_id !== scope.organizationId
  ) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
  }
  if (worktree.deletion_started_at !== null || worktree.deletion_completed_at !== null) {
    throw new TRPCError({ code: 'CONFLICT', message: 'Worktree is being deleted' });
  }

  const roots = await ownedRootSessions(tx, scope, worktreeId).for('share');
  if (!roots.some(root => workspaceSessionIdSchema.safeParse(root.cloudAgentSessionId).success)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
  }
  if (inserted) {
    const entries = validatedRootManifestEntries(roots);
    if (entries.length > 0) {
      await tx
        .update(cloud_agent_worktrees)
        .set({ session_manifest: entries })
        .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
    }
  }
}

async function materializeMovableWorktrees(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  worktreeIds: readonly string[]
): Promise<void> {
  if (worktreeIds.length === 0) return;
  const sortedIds = [...worktreeIds].sort();
  const roots = await ownedRootSessionsForWorktrees(tx, scope, sortedIds).for('share');
  const rootsByWorktree = groupOwnedRootSessions(roots);
  const prepared: Array<{
    worktreeId: string;
    sessionId: string;
    firstRoot: OwnedRootSession;
    roots: OwnedRootSession[];
  }> = [];
  for (const worktreeId of sortedIds) {
    const worktreeRoots = rootsByWorktree.get(worktreeId) ?? [];
    const firstRoot = worktreeRoots.find(
      root => workspaceSessionIdSchema.safeParse(root.cloudAgentSessionId).success
    );
    if (!firstRoot) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
    }
    prepared.push({
      worktreeId,
      sessionId: workspaceSessionIdSchema.parse(firstRoot.cloudAgentSessionId),
      firstRoot,
      roots: worktreeRoots,
    });
  }
  const runtimeLocations = await readWorktreeRuntimeLocationsBySessionIds(
    tx,
    scope,
    prepared.map(entry => entry.sessionId)
  );
  await tx
    .insert(cloud_agent_worktrees)
    .values(
      prepared.map(({ worktreeId, sessionId, firstRoot, roots: worktreeRoots }) => {
        const sessionManifest = validatedRootManifestEntries(worktreeRoots);
        return {
          worktree_id: worktreeId,
          kilo_user_id: scope.userId,
          organization_id: scope.organizationId,
          created_at: firstRoot.createdAt,
          runtime_locations: runtimeLocations.get(sessionId) ?? [],
          ...(sessionManifest.length > 0 ? { session_manifest: sessionManifest } : {}),
        };
      })
    )
    .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id });
}

async function lockScopedChildSession(
  tx: DrizzleTransaction,
  scope: SidebarScope,
  child: { cloudAgentSessionId: string; worktreeId: string }
) {
  const [session] = await tx
    .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
    .from(cli_sessions_v2)
    .where(
      and(
        ownerScopeCondition(cli_sessions_v2, scope),
        eq(cli_sessions_v2.cloud_agent_session_id, child.cloudAgentSessionId)
      )
    )
    .for('update');
  if (!session || session.worktreeId !== child.worktreeId) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
  }
}

const worktreePositionEntrySchema = z.object({
  worktreeId: cloudAgentWorktreeIdSchema,
  position: z.string().min(1).max(1024),
});

const worktreePositionListSchema = z
  .array(worktreePositionEntrySchema)
  .max(SMART_FOLDER_WORKTREE_ORDER_LIMIT)
  .refine(entries => new Set(entries.map(entry => entry.worktreeId)).size === entries.length, {
    message: 'Worktree IDs must be unique',
  });

const setWorktreePositionsInputSchema = z
  .object({
    folderId: uuidSchema.nullable(),
    positions: worktreePositionListSchema.optional(),
    worktrees: worktreePositionListSchema.optional(),
  })
  .superRefine((input, ctx) => {
    const provided = [input.positions, input.worktrees].filter(value => value !== undefined);
    if (provided.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['positions'],
        message: 'Provide worktree positions',
      });
    }
  });

const createFolderInputSchema = z
  .object({
    name: workspaceFolderNameSchema,
    color: workspaceFolderColorSchema,
    kind: workspaceFolderKindSchema.optional(),
    smartPreset: smartFolderPresetSchema.optional(),
    sortMode: workspaceFolderSortModeSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if (input.kind === 'smart' && input.smartPreset === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['smartPreset'],
        message: 'A smart folder requires a preset',
      });
    }
    if (input.kind === 'manual' && input.smartPreset !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['smartPreset'],
        message: 'A manual folder cannot have a smart preset',
      });
    }
  });

/**
 * The scoped MCP tool list abandons the grant-status read after 2.5 s. The same
 * budget here stops the web-to-worker call when the caller is gone.
 */
const WORKSPACE_SIDEBAR_STATUS_TIMEOUT_MS = 2_500;

const WORKSPACE_SIDEBAR_STATUS_UNAVAILABLE_MESSAGE =
  'Workspace authority is temporarily unavailable';

function isRetryableGrantStatusFailure(error: unknown): boolean {
  if (isTransientRuntimeError(error)) return true;
  return (
    error instanceof TRPCError && (error.code === 'SERVICE_UNAVAILABLE' || error.code === 'TIMEOUT')
  );
}

export const workspaceFoldersRouter = createTRPCRouter({
  /**
   * Whether the calling connection still holds a live workspace sidebar grant.
   * The Cloud Agent MCP server asks this before it advertises the folder tools;
   * a connection without a Cloud Agent authority may always use them.
   */
  grantStatus: baseProcedure
    .input(scopeInputSchema)
    .output(z.object({ allowed: z.boolean() }))
    .query(async ({ ctx }) => {
      const authority = ctx.cloudAgentAuthority;
      if (authority === undefined) return { allowed: true };
      const { token } = await createControlTokenForRequest(ctx.user, 'cloud-agent-next', {
        headers: ctx.headersList,
        ...(authority.organizationId === null ? {} : { organizationId: authority.organizationId }),
        tokenSource: 'cloud-agent',
        ...(ctx.verifiedCloudAgentAuth === undefined
          ? {}
          : { verifiedCloudAgentAuth: ctx.verifiedCloudAgentAuth }),
      });
      const client = createCloudAgentNextClient(token);
      try {
        return z.strictObject({ allowed: z.boolean() }).parse(
          await client
            .workspaceSidebarStatus({
              signal: AbortSignal.timeout(WORKSPACE_SIDEBAR_STATUS_TIMEOUT_MS),
            })
            .catch(rethrowCloudAgentError)
        );
      } catch (error) {
        if (isRetryableGrantStatusFailure(error)) {
          throw new TRPCError({
            code: 'SERVICE_UNAVAILABLE',
            message: WORKSPACE_SIDEBAR_STATUS_UNAVAILABLE_MESSAGE,
            cause: error,
          });
        }
        throw error;
      }
    }),

  list: cloudAgentSidebarReadScopeProcedure
    .output(z.object({ folders: z.array(folderOutputSchema) }))
    .query(async ({ ctx, signal }) => {
      throwIfCallerAborted(signal);
      if (ctx.cloudAgentAuthority !== undefined) {
        // Scoped parents may choose a folder by metadata, but workspace IDs are
        // ordinary-user listing data and must not cross the authority boundary.
        const rows = await ctx.sidebarDb
          .select(folderFields)
          .from(cloud_agent_workspace_folders)
          .where(ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope))
          .orderBy(
            asc(cloud_agent_workspace_folders.position),
            asc(cloud_agent_workspace_folders.id)
          );
        throwIfCallerAborted(signal);
        return {
          folders: rows.map(folder => ({ ...folder, manualWorktreeOrder: [], worktreeIds: [] })),
        };
      }

      const rows = await ctx.sidebarDb
        .select({
          ...folderFields,
          worktreeId: cloud_agent_worktrees.worktree_id,
        })
        .from(cloud_agent_workspace_folders)
        .leftJoin(
          cloud_agent_worktrees,
          and(
            eq(cloud_agent_worktrees.folder_id, cloud_agent_workspace_folders.id),
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            isNull(cloud_agent_worktrees.deletion_started_at),
            isNull(cloud_agent_worktrees.deletion_completed_at),
            exists(
              ctx.sidebarDb
                .select({ one: sql`1` })
                .from(cli_sessions_v2)
                .where(
                  and(
                    eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id),
                    ownerScopeCondition(cli_sessions_v2, ctx.sidebarScope),
                    isNull(cli_sessions_v2.parent_session_id),
                    isNotNull(cli_sessions_v2.cloud_agent_session_id),
                    sql`${cli_sessions_v2.cloud_agent_session_id} ~ ${WORKSPACE_SESSION_ID_SQL_PATTERN}`
                  )
                )
            )
          )
        )
        .where(ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope))
        .orderBy(
          asc(cloud_agent_workspace_folders.position),
          asc(cloud_agent_workspace_folders.id),
          asc(cloud_agent_worktrees.worktree_id)
        );
      throwIfCallerAborted(signal);

      const folders = new Map<
        string,
        Omit<WorkspaceFolder, 'worktreeIds'> & { worktreeIds: Set<string> }
      >();
      for (const row of rows) {
        let folder = folders.get(row.id);
        if (!folder) {
          folder = {
            id: row.id,
            name: row.name,
            color: row.color,
            kind: row.kind,
            smartPreset: row.smartPreset,
            sortMode: row.sortMode,
            manualWorktreeOrder: row.manualWorktreeOrder,
            worktreeIds: new Set(),
          };
          folders.set(row.id, folder);
        }
        const worktreeId = cloudAgentWorktreeIdSchema.safeParse(row.worktreeId);
        if (worktreeId.success) {
          folder.worktreeIds.add(worktreeId.data);
        }
      }
      throwIfCallerAborted(signal);
      return {
        folders: Array.from(folders.values(), folder => ({
          ...folder,
          worktreeIds: [...folder.worktreeIds],
        })),
      };
    }),

  create: cloudAgentSidebarScopeProcedure
    .input(createFolderInputSchema)
    .output(folderOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const [last] = await ctx.sidebarDb
        .select({ position: max(cloud_agent_workspace_folders.position) })
        .from(cloud_agent_workspace_folders)
        .where(ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope));

      try {
        const [folder] = await ctx.sidebarDb
          .insert(cloud_agent_workspace_folders)
          .values({
            kilo_user_id: ctx.sidebarScope.userId,
            organization_id: ctx.sidebarScope.organizationId,
            name: input.name,
            color: input.color,
            position: (last?.position ?? -1) + 1,
            kind: input.kind ?? (input.smartPreset === undefined ? 'manual' : 'smart'),
            smart_preset: input.smartPreset ?? null,
            ...(input.sortMode === undefined ? {} : { sort_mode: input.sortMode }),
          })
          .returning(folderFields);
        if (!folder) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Folder creation failed',
          });
        }
        return { ...folder, worktreeIds: [] };
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'That smart folder already exists',
          });
        }
        throw error;
      }
    }),

  update: cloudAgentSidebarScopeProcedure
    .input(
      folderInputSchema
        .extend({
          name: workspaceFolderNameSchema.optional(),
          color: workspaceFolderColorSchema.optional(),
          sortMode: workspaceFolderSortModeSchema.optional(),
        })
        .refine(
          input =>
            input.name !== undefined || input.color !== undefined || input.sortMode !== undefined,
          { message: 'Provide a name, color, or sort mode' }
        )
    )
    .mutation(async ({ ctx, input }) => {
      const [folder] = await ctx.sidebarDb
        .update(cloud_agent_workspace_folders)
        .set({ name: input.name, color: input.color, sort_mode: input.sortMode })
        .where(
          and(
            ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
            eq(cloud_agent_workspace_folders.id, input.folderId)
          )
        )
        .returning({ id: cloud_agent_workspace_folders.id });
      if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
      return { success: true };
    }),

  delete: cloudAgentSidebarScopeProcedure
    .input(folderInputSchema)
    .mutation(async ({ ctx, input }) => {
      const members = await ctx.sidebarDb
        .select({ worktreeId: cloud_agent_worktrees.worktree_id })
        .from(cloud_agent_worktrees)
        .where(
          and(
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            eq(cloud_agent_worktrees.folder_id, input.folderId),
            isNull(cloud_agent_worktrees.deletion_started_at),
            isNull(cloud_agent_worktrees.deletion_completed_at)
          )
        );
      const [folder] = await ctx.sidebarDb
        .delete(cloud_agent_workspace_folders)
        .where(
          and(
            ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
            eq(cloud_agent_workspace_folders.id, input.folderId)
          )
        )
        .returning({ id: cloud_agent_workspace_folders.id });
      if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
      for (const member of members) ctx.changedWorktreeIds.add(member.worktreeId);
      return { success: true };
    }),

  moveWorktree: cloudAgentSidebarScopeProcedure
    .input(
      z.object({
        worktreeId: cloudAgentWorktreeIdSchema,
        folderId: uuidSchema.nullable(),
        cloudAgentSessionId: workspaceSessionIdSchema.optional(),
        position: z.string().min(1).max(1024).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.folderId !== null) {
        const [folder] = await ctx.sidebarDb
          .select({
            id: cloud_agent_workspace_folders.id,
            kind: cloud_agent_workspace_folders.kind,
          })
          .from(cloud_agent_workspace_folders)
          .where(
            and(
              ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
              eq(cloud_agent_workspace_folders.id, input.folderId)
            )
          )
          .for('key share');
        if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
        if (folder.kind === 'smart') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Workspaces cannot be moved into a smart folder',
          });
        }
      }

      await lockMovableWorktree(ctx.sidebarDb, ctx.sidebarScope, input.worktreeId);

      if (ctx.cloudAgentAuthority !== undefined) {
        if (input.cloudAgentSessionId === undefined) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'A child workspace is required' });
        }
        await lockScopedChildSession(ctx.sidebarDb, ctx.sidebarScope, {
          cloudAgentSessionId: input.cloudAgentSessionId,
          worktreeId: input.worktreeId,
        });
      }

      await ctx.sidebarDb
        .update(cloud_agent_worktrees)
        .set({
          folder_id: input.folderId,
          ...(input.position === undefined ? {} : { sidebar_position: input.position }),
        })
        .where(
          and(
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            eq(cloud_agent_worktrees.worktree_id, input.worktreeId)
          )
        );
      ctx.changedWorktreeIds.add(input.worktreeId);
      return { success: true };
    }),

  setWorktreePositions: cloudAgentSidebarScopeProcedure
    .input(setWorktreePositionsInputSchema)
    .mutation(async ({ ctx, input }) => {
      if (input.folderId !== null) {
        const [folder] = await ctx.sidebarDb
          .select({
            id: cloud_agent_workspace_folders.id,
            kind: cloud_agent_workspace_folders.kind,
          })
          .from(cloud_agent_workspace_folders)
          .where(
            and(
              ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
              eq(cloud_agent_workspace_folders.id, input.folderId)
            )
          )
          .for('key share');
        if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
        if (folder.kind === 'smart') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Workspaces cannot be moved into a smart folder',
          });
        }
      }

      const entries = input.positions ?? input.worktrees ?? [];
      const worktreeIds = entries.map(entry => entry.worktreeId);
      if (worktreeIds.length === 0) return { success: true };
      const sortedEntries = [...entries].sort((a, b) =>
        a.worktreeId < b.worktreeId ? -1 : a.worktreeId > b.worktreeId ? 1 : 0
      );
      const sortedIds = sortedEntries.map(entry => entry.worktreeId);

      const existing = await ctx.sidebarDb
        .select({ worktreeId: cloud_agent_worktrees.worktree_id })
        .from(cloud_agent_worktrees)
        .where(inArray(cloud_agent_worktrees.worktree_id, sortedIds))
        .orderBy(asc(cloud_agent_worktrees.worktree_id))
        .for('update');
      const existingIds = new Set(existing.map(row => row.worktreeId));
      const missingIds = sortedIds.filter(worktreeId => !existingIds.has(worktreeId));
      if (missingIds.length > 0) {
        await materializeMovableWorktrees(ctx.sidebarDb, ctx.sidebarScope, missingIds);
      }

      const locked = await ctx.sidebarDb
        .select({
          worktreeId: cloud_agent_worktrees.worktree_id,
          userId: cloud_agent_worktrees.kilo_user_id,
          organizationId: cloud_agent_worktrees.organization_id,
          deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
          deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
        })
        .from(cloud_agent_worktrees)
        .where(inArray(cloud_agent_worktrees.worktree_id, sortedIds))
        .orderBy(asc(cloud_agent_worktrees.worktree_id))
        .for('update');
      for (const row of locked) {
        if (
          row.userId !== ctx.sidebarScope.userId ||
          row.organizationId !== ctx.sidebarScope.organizationId
        ) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
        }
        if (row.deletionStartedAt !== null || row.deletionCompletedAt !== null) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Worktree is being deleted' });
        }
      }
      if (locked.length !== sortedIds.length) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
      }

      const rootsByWorktree = groupOwnedRootSessions(
        await ownedRootSessionsForWorktrees(ctx.sidebarDb, ctx.sidebarScope, sortedIds).for('share')
      );
      for (const worktreeId of sortedIds) {
        const roots = rootsByWorktree.get(worktreeId) ?? [];
        if (
          !roots.some(root => workspaceSessionIdSchema.safeParse(root.cloudAgentSessionId).success)
        ) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
        }
      }

      await ctx.sidebarDb
        .update(cloud_agent_worktrees)
        .set({
          folder_id: input.folderId,
          sidebar_position: sql`CASE ${cloud_agent_worktrees.worktree_id} ${sql.join(
            sortedEntries.map(
              ({ worktreeId, position }) => sql`WHEN ${worktreeId}::text THEN ${position}::text`
            ),
            sql` `
          )} END`,
        })
        .where(
          and(
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            inArray(cloud_agent_worktrees.worktree_id, sortedIds)
          )
        );
      for (const worktreeId of worktreeIds) ctx.changedWorktreeIds.add(worktreeId);
      return { success: true };
    }),

  moveSession: cloudAgentSidebarScopeProcedure
    .input(z.object({ sessionId: workspaceSessionIdSchema, folderId: uuidSchema.nullable() }))
    .mutation(async ({ ctx, input }) => {
      if (input.folderId !== null) {
        const [folder] = await ctx.sidebarDb
          .select({
            id: cloud_agent_workspace_folders.id,
            kind: cloud_agent_workspace_folders.kind,
          })
          .from(cloud_agent_workspace_folders)
          .where(
            and(
              ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
              eq(cloud_agent_workspace_folders.id, input.folderId)
            )
          )
          .for('key share');
        if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
        if (folder.kind === 'smart') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Sessions cannot be moved into a smart folder',
          });
        }
      }

      const readSession = () =>
        ctx.sidebarDb
          .select({
            createdAt: cli_sessions_v2.created_at,
            lastActivityAt: cli_sessions_v2.last_activity_at,
            gitUrl: cli_sessions_v2.git_url,
            gitBranch: cli_sessions_v2.git_branch,
            cloudAgentWorktreeId: cli_sessions_v2.cloud_agent_worktree_id,
          })
          .from(cli_sessions_v2)
          .where(
            and(
              ownerScopeCondition(cli_sessions_v2, ctx.sidebarScope),
              eq(cli_sessions_v2.cloud_agent_session_id, input.sessionId),
              isNull(cli_sessions_v2.parent_session_id)
            )
          );

      // Read first so an ungrouped session can derive its worktree id without
      // taking a row lock. The authoritative lock is taken below in the same
      // order worktree deletion uses (worktree row, then root rows), which
      // avoids the ABBA deadlock of locking the root before its worktree.
      const [session] = await readSession();
      if (!session) throw new TRPCError({ code: 'NOT_FOUND', message: 'Session not found' });

      const groupedWorktreeId = session.cloudAgentWorktreeId;
      // An ungrouped session dropped on Ungrouped has nothing to move. Skip it
      // so direct callers cannot materialize a worktree by asking for the state
      // the session is already in.
      if (groupedWorktreeId === null && input.folderId === null) return { success: true };

      const worktreeId =
        groupedWorktreeId ??
        `${WORKTREE_ID_PREFIX}${input.sessionId.slice(WORKSPACE_SESSION_ID_PREFIX.length)}`;
      let sessionManifest: WorktreeSessionManifestEntry[] | undefined;
      if (groupedWorktreeId) {
        await lockMovableWorktree(ctx.sidebarDb, ctx.sidebarScope, groupedWorktreeId);
        const [lockedSession] = await readSession().for('update');
        if (!lockedSession || lockedSession.cloudAgentWorktreeId !== groupedWorktreeId) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Session moved. Refresh and try again.',
          });
        }
      } else {
        const runtimeLocations = await readWorktreeRuntimeLocations(
          ctx.sidebarDb,
          ctx.sidebarScope,
          input.sessionId
        );
        await ctx.sidebarDb
          .insert(cloud_agent_worktrees)
          .values({
            worktree_id: worktreeId,
            kilo_user_id: ctx.sidebarScope.userId,
            organization_id: ctx.sidebarScope.organizationId,
            created_at: session.createdAt,
            last_activity_at: session.lastActivityAt ?? session.createdAt,
            git_url: session.gitUrl,
            git_branch: session.gitBranch,
            runtime_locations: runtimeLocations,
          })
          .onConflictDoNothing({ target: cloud_agent_worktrees.worktree_id });
        // The insert may have conflicted with an existing row, so lock it and
        // re-validate ownership and the deletion fence before linking the
        // session. Without this, a conflicting foreign or deleting worktree
        // would be linked and the mutation could report success.
        const [worktree] = await ctx.sidebarDb
          .select({
            kiloUserId: cloud_agent_worktrees.kilo_user_id,
            organizationId: cloud_agent_worktrees.organization_id,
            deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
            deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
            sessionManifest: cloud_agent_worktrees.session_manifest,
          })
          .from(cloud_agent_worktrees)
          .where(eq(cloud_agent_worktrees.worktree_id, worktreeId))
          .for('update');
        if (
          !worktree ||
          worktree.kiloUserId !== ctx.sidebarScope.userId ||
          worktree.organizationId !== ctx.sidebarScope.organizationId
        ) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Worktree not found' });
        }
        if (worktree.deletionStartedAt !== null || worktree.deletionCompletedAt !== null) {
          throw new TRPCError({ code: 'CONFLICT', message: 'Worktree is being deleted' });
        }
        const linked = await ctx.sidebarDb
          .update(cli_sessions_v2)
          .set({ cloud_agent_worktree_id: worktreeId })
          .where(
            and(
              ownerScopeCondition(cli_sessions_v2, ctx.sidebarScope),
              eq(cli_sessions_v2.cloud_agent_session_id, input.sessionId),
              isNull(cli_sessions_v2.parent_session_id),
              isNull(cli_sessions_v2.cloud_agent_worktree_id)
            )
          )
          .returning({
            sessionId: cli_sessions_v2.session_id,
            cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
            createdAt: cli_sessions_v2.created_at,
          });
        if (linked.length === 0) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Session moved. Refresh and try again.',
          });
        }
        const storedManifest = parseWorktreeSessionManifest(worktree.sessionManifest);
        if (storedManifest.valid) {
          const next = appendWorktreeSessionManifestEntries(
            storedManifest.entries,
            validatedRootManifestEntries(linked)
          );
          if (next.length > storedManifest.entries.length) sessionManifest = next;
        } else {
          const roots = await ownedRootSessions(ctx.sidebarDb, ctx.sidebarScope, worktreeId).for(
            'share'
          );
          sessionManifest = validatedRootManifestEntries(roots);
        }
        // A standalone root's descendants carry a null worktree id. Link them
        // in the same transaction so worktree deletion, which discovers
        // members by worktree id and refuses roots with unregistered children,
        // can tear the new workspace down.
        await ctx.sidebarDb
          .update(cli_sessions_v2)
          .set({ cloud_agent_worktree_id: worktreeId })
          .where(
            and(
              ownerScopeCondition(cli_sessions_v2, ctx.sidebarScope),
              eq(cli_sessions_v2.cloud_agent_session_scope_id, input.sessionId),
              isNull(cli_sessions_v2.cloud_agent_worktree_id)
            )
          );
      }

      await ctx.sidebarDb
        .update(cloud_agent_worktrees)
        .set({
          folder_id: input.folderId,
          ...(sessionManifest !== undefined && { session_manifest: sessionManifest }),
        })
        .where(
          and(
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            eq(cloud_agent_worktrees.worktree_id, worktreeId)
          )
        );
      ctx.changedWorktreeIds.add(worktreeId);
      return { success: true };
    }),

  reorderWorktrees: cloudAgentSidebarScopeProcedure
    .input(
      folderInputSchema.extend({
        worktreeIds: z
          .array(cloudAgentWorktreeIdSchema)
          .max(SMART_FOLDER_WORKTREE_ORDER_LIMIT)
          .refine(ids => new Set(ids).size === ids.length, {
            message: 'Worktree IDs must be unique',
          }),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const [folder] = await ctx.sidebarDb
        .select({ kind: cloud_agent_workspace_folders.kind })
        .from(cloud_agent_workspace_folders)
        .where(
          and(
            ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
            eq(cloud_agent_workspace_folders.id, input.folderId)
          )
        )
        .for('update');
      if (!folder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Folder not found' });
      if (folder.kind !== 'smart') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'A smart folder is required' });
      }
      const rows = await ctx.sidebarDb
        .select({
          worktreeId: cloud_agent_worktrees.worktree_id,
          deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
          deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
        })
        .from(cloud_agent_worktrees)
        // A foreign worktree is ignored like an unknown one, so its ID is never confirmed.
        .where(
          and(
            ownerScopeCondition(cloud_agent_worktrees, ctx.sidebarScope),
            inArray(cloud_agent_worktrees.worktree_id, input.worktreeIds)
          )
        )
        .orderBy(asc(cloud_agent_worktrees.worktree_id))
        .for('share');
      const deletingIds = new Set<string>();
      for (const row of rows) {
        if (row.deletionStartedAt !== null || row.deletionCompletedAt !== null) {
          deletingIds.add(row.worktreeId);
        }
      }
      // Order keys need owned roots, not runtime metadata or control-plane session IDs.
      const roots = await ctx.sidebarDb
        .select({ worktreeId: cli_sessions_v2.cloud_agent_worktree_id })
        .from(cli_sessions_v2)
        .where(
          and(
            ownerScopeCondition(cli_sessions_v2, ctx.sidebarScope),
            inArray(cli_sessions_v2.cloud_agent_worktree_id, input.worktreeIds),
            isNull(cli_sessions_v2.parent_session_id)
          )
        )
        .orderBy(asc(cli_sessions_v2.cloud_agent_worktree_id), asc(cli_sessions_v2.session_id))
        .for('share');
      const eligibleIds = new Set(roots.map(root => root.worktreeId));
      await ctx.sidebarDb
        .update(cloud_agent_workspace_folders)
        .set({
          manual_worktree_order: input.worktreeIds.filter(
            id => eligibleIds.has(id) && !deletingIds.has(id)
          ),
        })
        .where(eq(cloud_agent_workspace_folders.id, input.folderId));
      return { success: true };
    }),

  reorder: cloudAgentSidebarScopeProcedure
    .input(
      z.object({
        folderIds: z.array(uuidSchema).refine(ids => new Set(ids).size === ids.length, {
          message: 'Folder IDs must be unique',
        }),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const folders = await ctx.sidebarDb
        .select({ id: cloud_agent_workspace_folders.id })
        .from(cloud_agent_workspace_folders)
        .where(ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope));
      const currentIds = new Set(folders.map(folder => folder.id));
      if (
        currentIds.size !== input.folderIds.length ||
        input.folderIds.some(id => !currentIds.has(id))
      ) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Folder order changed. Refresh and try again.',
        });
      }
      if (input.folderIds.length > 0) {
        await ctx.sidebarDb
          .update(cloud_agent_workspace_folders)
          .set({
            position: sql`CASE ${cloud_agent_workspace_folders.id} ${sql.join(
              input.folderIds.map(
                (id, position) => sql`WHEN ${id}::uuid THEN ${position}::integer`
              ),
              sql` `
            )} END`,
          })
          .where(
            and(
              ownerScopeCondition(cloud_agent_workspace_folders, ctx.sidebarScope),
              inArray(cloud_agent_workspace_folders.id, input.folderIds)
            )
          );
      }
      return { success: true };
    }),
});
