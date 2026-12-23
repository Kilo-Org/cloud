import { isLatestRunFailureStatus } from '@kilocode/session-ingest-contracts';
import { stackedWorkspacePushReason } from './stacked-workspace-preparation';

/** The PR details a stack node needs; mirrors the flat PR cache fields. */
export type WorkspaceStackPr = {
  number: number | null;
  url: string | null;
  state: string | null;
  baseRef: string | null;
  stackNumber: number | null;
  stackPosition: number | null;
  stackSize: number | null;
  headSha: string | null;
};

export type WorkspaceStackNode = {
  worktreeId: string;
  parentWorktreeId: string | null;
  branch: string | null;
  baseBranch: string | null;
  /** Host-aware repository identity; never just the full name. */
  repositoryKey: string | null;
  pr: WorkspaceStackPr | null;
};

export type WorkspaceStackEntry = {
  node: WorkspaceStackNode;
  depth: number;
};

export type WorkspaceStack = {
  rootWorktreeId: string;
  entries: WorkspaceStackEntry[];
};

export type StackUrgency = 'attention' | 'running' | 'failed' | 'idle';

type ParentEdge = { parentId: string; inferred: boolean };

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStackPosition(a: WorkspaceStackNode, b: WorkspaceStackNode): number {
  const aPosition = a.pr?.stackPosition ?? Number.POSITIVE_INFINITY;
  const bPosition = b.pr?.stackPosition ?? Number.POSITIVE_INFINITY;
  if (aPosition !== bPosition) return aPosition - bPosition;
  return compareText(a.branch ?? '', b.branch ?? '') || compareText(a.worktreeId, b.worktreeId);
}

/**
 * Edges come from the durable stack link first. PR data only fills gaps:
 * a shared GitHub stack number, then a PR whose base is another worktree's
 * branch in the same repository.
 */
function hostIdentity(key: string): string | null {
  return key.split('/', 1)[0]?.includes('.') ? key : null;
}

function sameRepository(a: WorkspaceStackNode, b: WorkspaceStackNode): boolean {
  if (a.repositoryKey === null || b.repositoryKey === null) return true;
  if (a.repositoryKey === b.repositoryKey) return true;
  // A display-name fallback cannot prove a different host, so keep the durable
  // parent link. Two host-qualified git URLs can prove a cross-repository edge.
  return hostIdentity(a.repositoryKey) === null || hostIdentity(b.repositoryKey) === null;
}

function buildParentEdges(
  nodesById: ReadonlyMap<string, WorkspaceStackNode>
): Map<string, ParentEdge> {
  const edges = new Map<string, ParentEdge>();

  for (const node of nodesById.values()) {
    const parentId = node.parentWorktreeId;
    const parent = parentId ? nodesById.get(parentId) : undefined;
    if (parentId && parentId !== node.worktreeId && parent && sameRepository(node, parent)) {
      edges.set(node.worktreeId, { parentId, inferred: false });
    }
  }

  const stackGroups = new Map<string, WorkspaceStackNode[]>();
  for (const node of nodesById.values()) {
    if (edges.has(node.worktreeId)) continue;
    const stackNumber = node.pr?.stackNumber;
    if (stackNumber === null || stackNumber === undefined || !node.repositoryKey) continue;
    const key = `${node.repositoryKey}#${stackNumber}`;
    const group = stackGroups.get(key);
    if (group) group.push(node);
    else stackGroups.set(key, [node]);
  }
  for (const group of stackGroups.values()) {
    const ordered = group.length > 1 ? [...group].sort(compareStackPosition) : group;
    for (let index = 1; index < ordered.length; index++) {
      const node = ordered[index];
      const parent = ordered[index - 1];
      if (!node || !parent || edges.has(node.worktreeId)) continue;
      edges.set(node.worktreeId, { parentId: parent.worktreeId, inferred: true });
    }
  }

  const byBranch = new Map<string, WorkspaceStackNode>();
  for (const node of nodesById.values()) {
    const { repositoryKey, branch } = node;
    if (!repositoryKey || !branch) continue;
    byBranch.set(`${repositoryKey}\0${branch}`, node);
  }
  for (const node of nodesById.values()) {
    if (edges.has(node.worktreeId)) continue;
    const baseRef = node.pr?.baseRef;
    if (!baseRef || !node.repositoryKey) continue;
    const parent = byBranch.get(`${node.repositoryKey}\0${baseRef}`);
    if (
      !parent ||
      parent.worktreeId === node.worktreeId ||
      (parent.pr?.stackPosition ?? Number.POSITIVE_INFINITY) >
        (node.pr?.stackPosition ?? Number.POSITIVE_INFINITY)
    ) {
      continue;
    }
    edges.set(node.worktreeId, { parentId: parent.worktreeId, inferred: true });
  }

  return edges;
}

function resolveRoot(
  worktreeId: string,
  edges: ReadonlyMap<string, ParentEdge>,
  cache?: Map<string, string>
): string {
  const cached = cache?.get(worktreeId);
  if (cached !== undefined) return cached;
  if (!edges.get(worktreeId)) {
    cache?.set(worktreeId, worktreeId);
    return worktreeId;
  }

  const path: string[] = [];
  const seen = new Set<string>();
  let current = worktreeId;
  let root: string;
  while (true) {
    const currentCached = cache?.get(current);
    if (currentCached !== undefined) {
      root = currentCached;
      break;
    }
    const edge = edges.get(current);
    if (!edge) {
      root = current;
      break;
    }
    if (seen.has(current)) {
      const cycleStart = path.indexOf(current);
      root = [...path.slice(Math.max(cycleStart, 0)), current].sort(compareText)[0] ?? current;
      break;
    }
    seen.add(current);
    path.push(current);
    current = edge.parentId;
  }
  if (cache) {
    for (const id of path) cache.set(id, root);
    cache.set(root, root);
  }
  return root;
}

export function buildWorkspaceStacks(inputNodes: readonly WorkspaceStackNode[]): WorkspaceStack[] {
  const nodesById = new Map<string, WorkspaceStackNode>();
  for (const node of inputNodes) {
    if (!nodesById.has(node.worktreeId)) nodesById.set(node.worktreeId, node);
  }

  return buildStacks(nodesById, buildParentEdges(nodesById));
}

function buildChildren(
  nodesById: ReadonlyMap<string, WorkspaceStackNode>,
  edges: ReadonlyMap<string, ParentEdge>
): Map<string, WorkspaceStackNode[]> {
  const children = new Map<string, WorkspaceStackNode[]>();
  for (const node of nodesById.values()) {
    const edge = edges.get(node.worktreeId);
    if (!edge) continue;
    const list = children.get(edge.parentId);
    if (list) list.push(node);
    else children.set(edge.parentId, [node]);
  }
  return children;
}

function buildStackForRoot(
  rootWorktreeId: string,
  nodesById: ReadonlyMap<string, WorkspaceStackNode>,
  children: ReadonlyMap<string, WorkspaceStackNode[]>,
  seedNodes: Iterable<WorkspaceStackNode>,
  rootByNode?: ReadonlyMap<string, string>
): WorkspaceStack {
  const stack: WorkspaceStack = { rootWorktreeId, entries: [] };
  const visited = new Set<string>();
  const visit = (worktreeId: string, depth: number) => {
    if (visited.has(worktreeId)) return;
    const node = nodesById.get(worktreeId);
    if (!node) return;
    visited.add(worktreeId);
    stack.entries.push({ node, depth });
    const childList = children.get(worktreeId);
    if (!childList) return;
    if (childList.length > 1) childList.sort(compareStackPosition);
    for (const child of childList) {
      if (rootByNode && rootByNode.get(child.worktreeId) !== rootWorktreeId) continue;
      visit(child.worktreeId, depth + 1);
    }
  };
  visit(rootWorktreeId, 0);
  // A root that is itself a child (only possible in a cycle) is still emitted
  // once, with the edge that points back at it treated as a root boundary.
  for (const node of seedNodes) {
    if (!visited.has(node.worktreeId)) visit(node.worktreeId, 1);
  }
  return stack;
}

function buildStacks(
  nodesById: ReadonlyMap<string, WorkspaceStackNode>,
  edges: ReadonlyMap<string, ParentEdge>
): WorkspaceStack[] {
  const children = buildChildren(nodesById, edges);
  const rootCache = new Map<string, string>();
  const rootByNode = new Map<string, string>();
  const nodesByRoot = new Map<string, WorkspaceStackNode[]>();
  const rootOrder: string[] = [];

  for (const node of nodesById.values()) {
    const worktreeId = node.worktreeId;
    const rootId = resolveRoot(worktreeId, edges, rootCache);
    rootByNode.set(worktreeId, rootId);
    const bucket = nodesByRoot.get(rootId);
    if (bucket) bucket.push(node);
    else {
      nodesByRoot.set(rootId, [node]);
      rootOrder.push(rootId);
    }
  }

  const stacks: WorkspaceStack[] = [];
  for (const rootId of rootOrder) {
    const stack = buildStackForRoot(
      rootId,
      nodesById,
      children,
      nodesByRoot.get(rootId) ?? [],
      rootByNode
    );
    if (stack.entries.length > 0) stacks.push(stack);
  }
  return stacks;
}

export type WorkspaceStackSelection = {
  stack: WorkspaceStack | null;
  /** Root to selected worktree, following the same parent edges as the stack. */
  ancestorIds: string[];
};

export const MAX_STACK_ANCESTRY = 50;

/** Locate the full stack containing a worktree and its own root-to-current path. */
export function selectWorkspaceStack(
  inputNodes: readonly WorkspaceStackNode[],
  worktreeId: string | null | undefined,
  maxAncestry = MAX_STACK_ANCESTRY
): WorkspaceStackSelection {
  if (!worktreeId) return { stack: null, ancestorIds: [] };

  const nodesById = new Map<string, WorkspaceStackNode>();
  for (const node of inputNodes) {
    if (!nodesById.has(node.worktreeId)) nodesById.set(node.worktreeId, node);
  }
  if (!nodesById.has(worktreeId)) return { stack: null, ancestorIds: [] };

  const edges = buildParentEdges(nodesById);
  const rootId = resolveRoot(worktreeId, edges);
  const children = buildChildren(nodesById, edges);
  const stack = buildStackForRoot(rootId, nodesById, children, []);

  const ancestorIds: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = worktreeId;
  while (current && !seen.has(current) && ancestorIds.length < maxAncestry) {
    seen.add(current);
    ancestorIds.push(current);
    current = edges.get(current)?.parentId;
  }
  ancestorIds.reverse();

  return { stack, ancestorIds };
}

export type StackedWorkspaceAvailability = {
  canCreateStackedWorkspace: boolean;
  createStackedWorkspaceDisabledReason: string | null;
};

/**
 * The menu's push preflight is authoritative while the menu is open. Only fall
 * back to the lightweight branch check when no preflight has been requested.
 */
export function resolveStackedWorkspaceAvailability({
  source,
  isPending,
  isError,
  ipAllowListMessage,
  fallbackCanCreate,
  fallbackDisabledReason,
}: {
  source: { basePushed: boolean; branch: string } | null | undefined;
  isPending: boolean;
  isError: boolean;
  ipAllowListMessage?: string | null;
  fallbackCanCreate: boolean | undefined;
  fallbackDisabledReason: string | null | undefined;
}): StackedWorkspaceAvailability {
  if (ipAllowListMessage) {
    return {
      canCreateStackedWorkspace: false,
      createStackedWorkspaceDisabledReason: ipAllowListMessage,
    };
  }
  if (source) {
    return source.basePushed
      ? { canCreateStackedWorkspace: true, createStackedWorkspaceDisabledReason: null }
      : {
          canCreateStackedWorkspace: false,
          createStackedWorkspaceDisabledReason: stackedWorkspacePushReason(source.branch),
        };
  }
  if (isPending) {
    return {
      canCreateStackedWorkspace: false,
      createStackedWorkspaceDisabledReason: 'Checking whether the branch is pushed…',
    };
  }
  if (isError) {
    return {
      canCreateStackedWorkspace: false,
      createStackedWorkspaceDisabledReason:
        'Could not verify whether the branch is pushed. Try again.',
    };
  }
  return {
    canCreateStackedWorkspace: fallbackCanCreate ?? false,
    createStackedWorkspaceDisabledReason: fallbackDisabledReason ?? null,
  };
}

const URGENCY_PRIORITY: Record<StackUrgency, number> = {
  idle: 0,
  failed: 1,
  running: 2,
  attention: 3,
};

export function getStackUrgency(status: string | null | undefined): StackUrgency {
  if (isLatestRunFailureStatus(status)) return 'failed';
  switch (status) {
    case 'question':
    case 'permission':
      return 'attention';
    case 'busy':
    case 'retry':
      return 'running';
    default:
      return 'idle';
  }
}

export function getMostUrgentStackStatus(
  statuses: Iterable<string | null | undefined>
): StackUrgency {
  let selected: StackUrgency = 'idle';
  for (const status of statuses) {
    const urgency = getStackUrgency(status);
    if (URGENCY_PRIORITY[urgency] > URGENCY_PRIORITY[selected]) selected = urgency;
  }
  return selected;
}
