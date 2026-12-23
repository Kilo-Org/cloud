import 'server-only';
import { after } from 'next/server';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_user_settings, cloud_agent_workspace_folders } from '@kilocode/db/schema';
import { isDefaultSessionTitle } from '@kilocode/session-ingest-contracts';
import {
  buildWorkspaceStacks,
  type WorkspaceStackNode,
} from '@/components/cloud-agent-next/workspace-stacks';
import { repositoryKeyFromGitUrl } from '@/components/cloud-agent-next/worktree-meta';
import { formatAssociatedPr } from '@/lib/session-associated-pr';
import { triggerBatchReviewDecisionFetchIfNeeded } from '@/lib/integrations/platforms/github/batch-review-decisions';
import {
  aggregateWorkspaceActivity,
  selectVisibleWorkspaceGroups,
  workspaceDestination,
  type WorkspaceDestination,
} from './workspace-activity';
import { normalizeGitUrl } from '@/lib/integrations/platforms/github/normalize-git-url';
import { throwIfCallerAborted } from '@/lib/session-trpc-errors';
import type { WorkspaceRegistryRow } from './worktree-session-manifest';
import { DEFAULT_WORKSPACE_ORDER, type WorkspaceOrder } from './workspace-folders';
import {
  createWorkspaceReadContext,
  hydrateWorkspaceSummaries,
  readLegacyWorkspaceDirectory,
  readManifestWorkspaceDirectory,
  readRegistryStackRows,
  readWorkspaceDirectory,
  readWorkspaceRegistry,
  readWorkspaceStackDirectory,
  readWorkspaceChatPage,
  type WorkspaceDirectoryRow,
  type WorkspaceStackDirectoryRow,
  type WorkspaceReadContext,
  type WorkspaceReadScope,
} from './workspace-read-model-queries';

export type { WorkspaceChatSummary } from './workspace-read-model-queries';
export { readWorkspaceChatPage };

type ClassifiedWorkspace = WorkspaceDirectoryRow & {
  status: ReturnType<typeof aggregateWorkspaceActivity>;
  destination: WorkspaceDestination;
  stackRootId: string;
  stackDepth: number;
};

type WorkspaceGroup = { root: ClassifiedWorkspace; layers: ClassifiedWorkspace[] };

async function readWorkspaceFolders(scope: WorkspaceReadScope) {
  return db
    .select({
      id: cloud_agent_workspace_folders.id,
      kind: cloud_agent_workspace_folders.kind,
      smartPreset: cloud_agent_workspace_folders.smart_preset,
    })
    .from(cloud_agent_workspace_folders)
    .where(
      and(
        eq(cloud_agent_workspace_folders.kilo_user_id, scope.userId),
        scope.organizationId === null
          ? isNull(cloud_agent_workspace_folders.organization_id)
          : eq(cloud_agent_workspace_folders.organization_id, scope.organizationId)
      )
    );
}

async function resolveWorkspaceOrder(userId: string, requested?: WorkspaceOrder) {
  if (requested) return requested;
  const [settings] = await db
    .select({ workspaceOrder: cloud_agent_user_settings.workspace_order })
    .from(cloud_agent_user_settings)
    .where(eq(cloud_agent_user_settings.kilo_user_id, userId))
    .limit(1);
  return settings?.workspaceOrder ?? DEFAULT_WORKSPACE_ORDER;
}

function workspaceStackCandidateComponents(rows: WorkspaceStackDirectoryRow[]) {
  const nodes: WorkspaceStackNode[] = rows.map(row => ({
    worktreeId: row.worktreeId,
    parentWorktreeId: row.parentWorktreeId,
    branch: row.branch,
    baseBranch: row.baseBranch,
    repositoryKey: repositoryKeyFromGitUrl(row.gitUrl),
    pr: row.pr
      ? {
          number: row.pr.pr_number,
          url: row.pr.pr_url,
          state: row.pr.pr_state,
          baseRef: row.pr.pr_base_ref,
          stackNumber: row.pr.stack_number,
          stackPosition: row.pr.stack_position,
          stackSize: row.pr.stack_size,
          headSha: row.pr.pr_head_sha,
        }
      : null,
  }));
  const byId = new Map(nodes.map(node => [node.worktreeId, node]));
  const positions = new Map(nodes.map((node, index) => [node.worktreeId, index]));
  const adjacent = new Map(nodes.map(node => [node.worktreeId, new Set<string>()]));
  const link = (a: string, b: string) => {
    if (!byId.has(a) || !byId.has(b) || a === b) return;
    adjacent.get(a)?.add(b);
    adjacent.get(b)?.add(a);
  };
  const stacks = new Map<string, string>();
  const branches = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parentWorktreeId) link(node.worktreeId, node.parentWorktreeId);
    if (!node.repositoryKey) continue;
    if (node.branch) {
      const key = `${node.repositoryKey}\0${node.branch}`;
      const members = branches.get(key);
      if (members) members.push(node.worktreeId);
      else branches.set(key, [node.worktreeId]);
    }
    if (node.pr?.stackNumber === null || node.pr?.stackNumber === undefined) continue;
    const key = `${node.repositoryKey}#${node.pr.stackNumber}`;
    const previous = stacks.get(key);
    if (previous) link(node.worktreeId, previous);
    stacks.set(key, node.worktreeId);
  }
  const linkedBranches = new Set<string>();
  for (const node of nodes) {
    if (!node.repositoryKey || !node.pr?.baseRef) continue;
    const key = `${node.repositoryKey}\0${node.pr.baseRef}`;
    const members = branches.get(key);
    const first = members?.[0];
    if (!first) continue;
    link(node.worktreeId, first);
    if (linkedBranches.has(key)) continue;
    linkedBranches.add(key);
    for (const member of members) link(first, member);
  }
  const visited = new Set<string>();
  const components: WorkspaceStackNode[][] = [];
  for (const node of nodes) {
    if (visited.has(node.worktreeId)) continue;
    const pending = [node.worktreeId];
    const component: WorkspaceStackNode[] = [];
    while (pending.length > 0) {
      const id = pending.pop();
      if (!id || visited.has(id)) continue;
      visited.add(id);
      const member = byId.get(id);
      if (member) component.push(member);
      for (const neighbor of adjacent.get(id) ?? []) pending.push(neighbor);
    }
    components.push(
      component.sort(
        (a, b) => (positions.get(a.worktreeId) ?? 0) - (positions.get(b.worktreeId) ?? 0)
      )
    );
  }
  return components;
}

function workspaceStacks(rows: WorkspaceStackDirectoryRow[]) {
  return workspaceStackCandidateComponents(rows).flatMap(buildWorkspaceStacks);
}

function classifyWorkspaces(
  rows: WorkspaceDirectoryRow[],
  folders: Awaited<ReturnType<typeof readWorkspaceFolders>>
): WorkspaceGroup[] {
  const workspaces = new Map<string, ClassifiedWorkspace>(
    rows.map(row => [
      row.worktreeId,
      {
        ...row,
        status: aggregateWorkspaceActivity([
          row.latest,
          ...row.active.filter(session => session.sessionId !== row.latest.sessionId),
        ]),
        destination: { kind: 'ungrouped' },
        stackRootId: row.worktreeId,
        stackDepth: 0,
      },
    ])
  );
  return workspaceStacks(rows).flatMap(stack => {
    const members = stack.entries.flatMap(entry => {
      const row = workspaces.get(entry.node.worktreeId);
      return row ? [{ ...row, stackRootId: stack.rootWorktreeId, stackDepth: entry.depth }] : [];
    });
    const [root, ...layers] = members;
    if (!root) return [];
    const destinationRow = (row: ClassifiedWorkspace) => ({
      folderId: row.folderId,
      prState: row.pr?.pr_state ?? null,
      status: row.status.sessionStatus,
    });
    const destination = workspaceDestination(
      { root: destinationRow(root), layers: layers.map(destinationRow) },
      folders
    );
    return [
      { root: { ...root, destination }, layers: layers.map(row => ({ ...row, destination })) },
    ];
  });
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

type WorkspaceSortRow = Pick<
  ClassifiedWorkspace,
  'worktreeId' | 'sidebarPosition' | 'createdAt' | 'lastActivityAt'
>;

function workspaceComparator(order: WorkspaceOrder) {
  return (a: WorkspaceSortRow, b: WorkspaceSortRow) => {
    if (order === 'manual') {
      const positions =
        Number(a.sidebarPosition !== null) - Number(b.sidebarPosition !== null) ||
        compareText(a.sidebarPosition ?? '', b.sidebarPosition ?? '');
      if (positions !== 0) return positions;
    }
    if (order === 'activity') {
      const activity = Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt);
      if (activity !== 0) return activity;
    }
    return (
      Date.parse(b.createdAt) - Date.parse(a.createdAt) || compareText(a.worktreeId, b.worktreeId)
    );
  };
}

async function hydrateWorkspaces(
  scope: WorkspaceReadScope,
  rows: ClassifiedWorkspace[],
  context: WorkspaceReadContext
) {
  const hydration = new Map(
    (
      await hydrateWorkspaceSummaries(
        scope,
        rows.map(row => row.worktreeId),
        context
      )
    ).map(row => [row.worktreeId, row])
  );
  const workspaces = rows.flatMap(row => {
    const hydrated = hydration.get(row.worktreeId);
    if (!hydrated) return [];
    const { rootTitle, latestOpenSessionId } = hydrated;
    const pr = row.pr
      ? formatAssociatedPr(
          {
            platform: null,
            pr_url: null,
            pr_number: null,
            updated_at: null,
            git_url: row.gitUrl,
            pr_link_verified_at: null,
          },
          { ...row.pr, pr_from_workspace: true, pr_observations: hydrated.observations }
        )
      : null;
    return [
      {
        worktreeId: row.worktreeId,
        name: row.name,
        defaultTitle: rootTitle?.trim() && !isDefaultSessionTitle(rootTitle) ? rootTitle : null,
        branch: row.branch,
        createdAt: row.createdAt,
        lastActivityAt: row.lastActivityAt,
        folderId: row.folderId,
        sidebarPosition: row.sidebarPosition,
        parentWorktreeId: row.parentWorktreeId,
        baseBranch: row.baseBranch,
        baseSha: row.baseSha,
        rootSessionId: hydrated.rootSessionId,
        latestSessionId: row.latest.sessionId,
        latestOpenSessionId,
        cloudAgentSessionId: latestOpenSessionId
          ? hydrated.latestOpenCloudAgentSessionId
          : row.latest.cloudAgentSessionId,
        gitUrl: row.gitUrl,
        pr,
        status: row.status,
        sessionStatus: row.status.sessionStatus,
        destination: row.destination,
        stackRootId: row.stackRootId,
        stackDepth: row.stackDepth,
        chatCount: hydrated.chatCount,
        openChatCount: hydrated.chatCount - hydrated.closedChatCount,
        closedChatCount: hydrated.closedChatCount,
        chatTabsRevision: hydrated.chatTabsRevision,
        hasOpenRun: hydrated.hasOpenRun,
      },
    ];
  });
  if (workspaces.some(workspace => workspace.pr?.reviewDecisionPending)) {
    after(() => triggerBatchReviewDecisionFetchIfNeeded(true, scope));
  }
  return workspaces;
}

export type WorkspaceSummary = Awaited<ReturnType<typeof hydrateWorkspaces>>[number];

function normalizeWorkspaceSearch(search?: string) {
  const value = search?.trim().toLowerCase() ?? '';
  return value.startsWith('#') ? value.slice(1) : value;
}

function registryGitUrlMatches(
  row: Pick<WorkspaceRegistryRow, 'gitUrl'>,
  gitUrl: string | string[] | undefined
): boolean {
  if (gitUrl === undefined) return true;
  const urls = (Array.isArray(gitUrl) ? gitUrl : [gitUrl]).map(normalizeGitUrl);
  return row.gitUrl !== null && urls.includes(normalizeGitUrl(row.gitUrl));
}

function manualFolderIds(folders: Awaited<ReturnType<typeof readWorkspaceFolders>>): Set<string> {
  return new Set(folders.filter(folder => folder.kind === 'manual').map(folder => folder.id));
}

function stackDestinationKey(
  stack: ReturnType<typeof workspaceStacks>[number],
  registryById: ReadonlyMap<string, WorkspaceRegistryRow>,
  manualFolders: ReadonlySet<string>
): string {
  const folderId = registryById.get(stack.rootWorktreeId)?.folderId ?? null;
  return folderId !== null && manualFolders.has(folderId) ? folderId : 'ungrouped';
}

function stackDestinationTotals(
  stacks: ReturnType<typeof workspaceStacks>,
  registryById: ReadonlyMap<string, WorkspaceRegistryRow>,
  manualFolders: ReadonlySet<string>
): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const stack of stacks) {
    const key = stackDestinationKey(stack, registryById, manualFolders);
    totals[key] = (totals[key] ?? 0) + 1;
  }
  return totals;
}

function stackByWorktree(
  stacks: ReturnType<typeof workspaceStacks>
): Map<string, ReturnType<typeof workspaceStacks>[number]> {
  const byWorktree = new Map<string, ReturnType<typeof workspaceStacks>[number]>();
  for (const stack of stacks) {
    for (const entry of stack.entries) byWorktree.set(entry.node.worktreeId, stack);
  }
  return byWorktree;
}

export async function listWorkspaceSummaries(
  scope: WorkspaceReadScope,
  input: {
    createdOnPlatform?: string | string[];
    gitUrl?: string | string[];
    sortMode?: WorkspaceOrder;
    limit?: number;
    cursor?: number;
    search?: string;
  },
  signal?: AbortSignal
) {
  throwIfCallerAborted(signal);
  const search = normalizeWorkspaceSearch(input.search);
  const context = createWorkspaceReadContext();
  const [registry, folders, workspaceOrder] = await Promise.all([
    readWorkspaceRegistry(scope, context),
    readWorkspaceFolders(scope),
    resolveWorkspaceOrder(scope.userId, input.sortMode),
  ]);
  throwIfCallerAborted(signal);
  const compare = workspaceComparator(workspaceOrder);
  const offset = input.cursor ?? 0;
  const limit = input.limit ?? 100;
  // Smart folders and platform filters need hydrated chat status and PR state for every group.
  // Non-search listing also selects the newest stacks by hydrated activity, so only search
  // pagination in a pre-hydration order can rank candidates from the unhydrated registry before
  // hydrating them. Activity order ranks by hydrated Session Sync data and cannot stop a batched
  // scan early, so hydrate it in one pass instead of ruling out batches sequentially.
  const canComputeDestinationsWithoutHydration =
    input.createdOnPlatform === undefined && folders.every(folder => folder.kind !== 'smart');

  if (!search || !canComputeDestinationsWithoutHydration || workspaceOrder === 'activity') {
    const rows = await readWorkspaceDirectory(scope, { ...input, search }, context);
    throwIfCallerAborted(signal);
    const groups = classifyWorkspaces(rows, folders);
    const visible = selectVisibleWorkspaceGroups(groups);
    const matching = search
      ? groups
          .flatMap(group => [group.root, ...group.layers])
          .filter(row => row.searchMatch)
          .sort(compare)
      : [];
    const selected = search
      ? matching.slice(offset, offset + limit)
      : [...visible.groups]
          .sort((a, b) => compare(a.root, b.root))
          .flatMap(group => [group.root, ...group.layers]);
    const workspaces = await hydrateWorkspaces(scope, selected, context);
    throwIfCallerAborted(signal);
    return {
      workspaces,
      workspaceOrder,
      destinationTotals: visible.totals,
      truncated: !search && visible.groups.length < groups.length,
      nextCursor: search && matching.length > offset + limit ? offset + limit : null,
    };
  }

  const legacyIds = registry.filter(row => row.manifest.length === 0).map(row => row.worktreeId);
  const legacyIdSet = new Set(legacyIds);
  const manifestRegistry = registry.filter(
    row => row.manifest.length > 0 && registryGitUrlMatches(row, input.gitUrl)
  );
  const [legacyResult, manifestStackRows] = await Promise.all([
    legacyIds.length === 0
      ? Promise.resolve([])
      : readLegacyWorkspaceDirectory(scope, {
          createdOnPlatform: input.createdOnPlatform,
          gitUrl: input.gitUrl,
          search,
          directoryIds: legacyIds,
        }),
    readRegistryStackRows(scope, manifestRegistry),
  ]);
  throwIfCallerAborted(signal);
  // The stack query expands repository and PR families, so it can also return a manifest workspace
  // that shares a family with a legacy seed. Manifest workspaces are hydrated by their own path;
  // keeping them in the legacy set would duplicate their stack entries and destination totals.
  const legacyRows = legacyResult.filter(row => legacyIdSet.has(row.worktreeId));
  const registryById = new Map(registry.map(row => [row.worktreeId, row]));
  const manualFolders = manualFolderIds(folders);
  const stacks = workspaceStacks(
    [...legacyRows, ...manifestStackRows].sort((left, right) =>
      left.worktreeId.localeCompare(right.worktreeId)
    )
  );
  const destinationTotals = stackDestinationTotals(stacks, registryById, manualFolders);
  const legacyById = new Map(legacyRows.map(row => [row.worktreeId, row]));

  type SearchCandidate = WorkspaceSortRow & { isManifest: boolean };
  const candidates: SearchCandidate[] = [
    ...legacyRows.map(row => ({
      worktreeId: row.worktreeId,
      sidebarPosition: row.sidebarPosition,
      createdAt: row.createdAt,
      lastActivityAt: row.lastActivityAt,
      isManifest: false,
    })),
    ...manifestRegistry.map(row => ({
      worktreeId: row.worktreeId,
      sidebarPosition: row.sidebarPosition,
      createdAt: row.createdAt,
      lastActivityAt: row.lastActivityAt ?? row.createdAt,
      isManifest: true,
    })),
  ].sort(compare);
  const byWorktree = stackByWorktree(stacks);
  const descriptorById = new Map(candidates.map(row => [row.worktreeId, row]));
  const seenStacks = new Set<ReturnType<typeof workspaceStacks>[number]>();
  const units: { members: SearchCandidate[]; min: SearchCandidate }[] = [];
  for (const candidate of candidates) {
    const stack = byWorktree.get(candidate.worktreeId);
    if (!stack || seenStacks.has(stack)) continue;
    seenStacks.add(stack);
    const members = stack.entries.flatMap(entry => {
      const descriptor = descriptorById.get(entry.node.worktreeId);
      return descriptor ? [descriptor] : [];
    });
    units.push({ members, min: candidate });
  }
  const batchSize = Math.max(offset + limit + 1, 1);
  const manifestById = new Map<string, WorkspaceDirectoryRow>();
  const requestedManifestIds = new Set<string>();
  const processedRows: WorkspaceDirectoryRow[] = [];
  let matching: ClassifiedWorkspace[] = [];
  let index = 0;
  while (index < units.length) {
    throwIfCallerAborted(signal);
    const batch: typeof units = [];
    let memberCount = 0;
    while (index < units.length && (batch.length === 0 || memberCount < batchSize)) {
      const unit = units[index];
      if (!unit) break;
      batch.push(unit);
      memberCount += unit.members.length;
      index += 1;
    }
    const hydrateIds = [
      ...new Set(
        batch.flatMap(unit =>
          unit.members.filter(member => member.isManifest).map(member => member.worktreeId)
        )
      ),
    ].filter(id => !requestedManifestIds.has(id));
    if (hydrateIds.length > 0) {
      for (const id of hydrateIds) requestedManifestIds.add(id);
      const rows = await readManifestWorkspaceDirectory(
        scope,
        {
          createdOnPlatform: input.createdOnPlatform,
          gitUrl: input.gitUrl,
          search,
        },
        context,
        hydrateIds
      );
      throwIfCallerAborted(signal);
      for (const row of rows) manifestById.set(row.worktreeId, row);
    }
    for (const unit of batch) {
      for (const member of unit.members) {
        const row = member.isManifest
          ? manifestById.get(member.worktreeId)
          : legacyById.get(member.worktreeId);
        if (row) processedRows.push(row);
      }
    }
    const groups = classifyWorkspaces(processedRows, folders);
    matching = groups
      .flatMap(group => [group.root, ...group.layers])
      .filter(row => row.searchMatch)
      .sort(compare);
    // This branch only handles orders whose comparator uses pre-hydration fields, so a full page
    // entirely ahead of the next unit's minimum candidate can stop the batched scan early.
    if (matching.length >= offset + limit + 1 && index < units.length) {
      const boundary = matching[offset + limit - 1];
      const nextMin = units[index]?.min;
      if (boundary && nextMin && compare(boundary, nextMin) <= 0) break;
    }
  }
  const selected = matching.slice(offset, offset + limit);
  const workspaces = await hydrateWorkspaces(scope, selected, context);
  throwIfCallerAborted(signal);
  return {
    workspaces,
    workspaceOrder,
    destinationTotals,
    truncated: false,
    nextCursor: matching.length > offset + limit ? offset + limit : null,
  };
}

export async function readWorkspaceSummaries(
  scope: WorkspaceReadScope,
  input: {
    worktreeIds: string[];
    includeAncestors?: boolean;
    createdOnPlatform?: string | string[];
    gitUrl?: string | string[];
    search?: string;
  }
) {
  if (input.worktreeIds.length === 0) return { workspaces: [] };
  const context = createWorkspaceReadContext();
  const [directory, folders] = await Promise.all([
    readWorkspaceStackDirectory(scope, input.worktreeIds, input, context),
    readWorkspaceFolders(scope),
  ]);
  const requested = new Set(input.worktreeIds);
  const directoryIds = workspaceStackCandidateComponents(directory)
    .filter(component => component.some(node => requested.has(node.worktreeId)))
    .flatMap(buildWorkspaceStacks)
    .flatMap(stack =>
      stack.entries.some(entry => requested.has(entry.node.worktreeId))
        ? stack.entries.map(entry => entry.node.worktreeId)
        : []
    );
  if (directoryIds.length === 0) return { workspaces: [] };
  const rows = await readWorkspaceDirectory(
    scope,
    {
      directoryIds,
      createdOnPlatform: input.createdOnPlatform,
      gitUrl: input.gitUrl,
      search: normalizeWorkspaceSearch(input.search),
    },
    context
  );
  const groups = classifyWorkspaces(rows, folders);
  const selected = groups.flatMap(group => {
    const members = [group.root, ...group.layers];
    if (!members.some(row => requested.has(row.worktreeId))) return [];
    return (
      input.includeAncestors ? members : members.filter(row => requested.has(row.worktreeId))
    ).filter(row => row.searchMatch);
  });
  return { workspaces: await hydrateWorkspaces(scope, selected, context) };
}
