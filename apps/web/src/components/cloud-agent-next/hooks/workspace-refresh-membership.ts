import {
  selectVisibleWorkspaceGroups,
  workspaceDestinationKey,
} from '@/lib/cloud-agent/workspace-activity';
import type { WorkspaceSummary } from './useWorkspaceSummaries';

type WorkspaceGroup = { root: WorkspaceSummary; layers: WorkspaceSummary[] };

function groupByStackRoot(rows: readonly WorkspaceSummary[]): Map<string, WorkspaceSummary[]> {
  const grouped = new Map<string, WorkspaceSummary[]>();
  for (const row of rows) {
    const key = row.stackRootId;
    const existing = grouped.get(key);
    if (existing) existing.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function groupFromRows(
  rows: readonly WorkspaceSummary[],
  stackRootId: string
): WorkspaceGroup | null {
  const root = rows.find(row => row.worktreeId === stackRootId);
  if (!root) return null;
  return {
    root,
    layers: rows.filter(row => row.stackRootId === stackRootId && row.worktreeId !== stackRootId),
  };
}

export function workspaceRefreshChangesMembership(
  current: readonly WorkspaceSummary[],
  refreshed: readonly WorkspaceSummary[],
  requestedIds: readonly string[]
): boolean {
  const known = new Map(current.map(row => [row.worktreeId, row]));
  const refreshedIds = new Set(refreshed.map(row => row.worktreeId));
  if (requestedIds.some(id => known.has(id) && !refreshedIds.has(id))) return true;

  const unknownRefreshed: WorkspaceSummary[] = [];
  for (const row of refreshed) {
    const old = known.get(row.worktreeId);
    if (old) {
      if (
        workspaceDestinationKey(old.destination) !== workspaceDestinationKey(row.destination) ||
        old.stackRootId !== row.stackRootId
      )
        return true;
    } else if (known.has(row.stackRootId)) {
      return true;
    } else {
      unknownRefreshed.push(row);
    }
  }
  if (unknownRefreshed.length === 0) return false;

  const currentByStack = groupByStackRoot(current);
  const groups = new Map<string, WorkspaceGroup>();
  for (const [stackRootId, rows] of currentByStack) {
    const group = groupFromRows(rows, stackRootId);
    if (group) groups.set(group.root.worktreeId, group);
  }

  const refreshedByStack = groupByStackRoot(unknownRefreshed);
  for (const [stackRootId, refreshedRows] of refreshedByStack) {
    const currentRows = currentByStack.get(stackRootId) ?? [];
    const combined = [...currentRows, ...refreshedRows];
    const root = combined.find(row => row.worktreeId === stackRootId) ?? {
      ...refreshedRows[0],
      worktreeId: stackRootId,
    };
    groups.set(root.worktreeId, {
      root,
      layers: combined.filter(
        row => row.stackRootId === stackRootId && row.worktreeId !== root.worktreeId
      ),
    });
  }

  const { groups: visible } = selectVisibleWorkspaceGroups([...groups.values()]);
  return visible.some(group => !known.has(group.root.worktreeId));
}

export function acceptsSidebarStatusUpdate(
  current: { statusUpdatedAt: string | null; updatedAt: string },
  incoming: { statusUpdatedAt: string | null; updatedAt: string }
): boolean {
  return (
    Date.parse(incoming.statusUpdatedAt ?? incoming.updatedAt) >=
    Date.parse(current.statusUpdatedAt ?? current.updatedAt)
  );
}
