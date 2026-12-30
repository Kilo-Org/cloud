import { isValidPositionKey, positionBetween } from '@/lib/todos/position';
import type {
  SmartFolderPreset,
  WorkspaceFolderSortMode,
} from '@/lib/cloud-agent/workspace-folders';

import {
  comparePositionKeys as compareSharedPositionKeys,
  sortWorkspaceGroups as sortSharedWorkspaceGroups,
  type WorkspaceDestination,
} from '@/lib/cloud-agent/workspace-activity';

export { isValidPositionKey };

/** Workspace rows are ordered independently of single-session rows. */
export type WorkspaceOrder = WorkspaceFolderSortMode;

export type SidebarWorkspaceRow = {
  worktreeId: string;
  createdAt: string;
  lastActivityAt: string;
  sidebarPosition: string | null;
  statusUpdatedAt: string | null;
  destination: WorkspaceDestination;
};

export type SidebarWorkspaceGroup = {
  root: SidebarWorkspaceRow;
  layers: SidebarWorkspaceRow[];
};

export type WorkspaceDestinations = {
  manual: Map<string, SidebarWorkspaceGroup[]>;
  smart: Map<SmartFolderPreset, SidebarWorkspaceGroup[]>;
  unfiled: SidebarWorkspaceGroup[];
};

/** PostgreSQL's `collate "C"` ordering and JavaScript string ordering agree. */
export function comparePositionKeys(a: string, b: string): number {
  return compareSharedPositionKeys(a, b);
}

export function getPositionBetween(before: string | null, after: string | null): string {
  return positionBetween(before, after);
}

function time(value: string): number {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortWorkspaceGroups(
  groups: readonly SidebarWorkspaceGroup[],
  order: WorkspaceOrder
): SidebarWorkspaceGroup[] {
  return sortSharedWorkspaceGroups(groups, order);
}

type PreparedSmartFolderGroup = {
  group: SidebarWorkspaceGroup;
  position: number | undefined;
  entryTime: number;
  rootCreatedAt: number;
};

/** New smart-folder members precede the last explicitly saved order. */
export function sortSmartFolderGroups(
  groups: readonly SidebarWorkspaceGroup[],
  order: WorkspaceOrder,
  manualWorktreeOrder: readonly string[]
): SidebarWorkspaceGroup[] {
  if (order !== 'manual') return sortWorkspaceGroups(groups, order);
  const positions = new Map(manualWorktreeOrder.map((id, index) => [id, index]));
  const prepared: PreparedSmartFolderGroup[] = groups.map(group => {
    const position = positions.get(group.root.worktreeId);
    if (position !== undefined) {
      return { group, position, entryTime: 0, rootCreatedAt: 0 };
    }
    let entryTime = time(group.root.statusUpdatedAt ?? group.root.lastActivityAt);
    for (const layer of group.layers) {
      entryTime = Math.max(entryTime, time(layer.statusUpdatedAt ?? layer.lastActivityAt));
    }
    return {
      group,
      position,
      entryTime,
      rootCreatedAt: time(group.root.createdAt),
    };
  });
  return prepared
    .sort((a, b) => {
      if (a.position !== undefined && b.position !== undefined) return a.position - b.position;
      if (a.position !== undefined) return 1;
      if (b.position !== undefined) return -1;
      return (
        b.entryTime - a.entryTime ||
        b.rootCreatedAt - a.rootCreatedAt ||
        comparePositionKeys(a.group.root.worktreeId, b.group.root.worktreeId)
      );
    })
    .map(item => item.group);
}

export function groupWorkspaceGroupsByDestination(
  orderedGroups: readonly SidebarWorkspaceGroup[]
): WorkspaceDestinations {
  const manual = new Map<string, SidebarWorkspaceGroup[]>();
  const smart = new Map<SmartFolderPreset, SidebarWorkspaceGroup[]>();
  const unfiled: SidebarWorkspaceGroup[] = [];

  const push = <K>(map: Map<K, SidebarWorkspaceGroup[]>, key: K, group: SidebarWorkspaceGroup) => {
    const bucket = map.get(key);
    if (bucket) bucket.push(group);
    else map.set(key, [group]);
  };

  for (const group of orderedGroups) {
    const destination = group.root.destination;
    if (destination.kind === 'manual') push(manual, destination.folderId, group);
    else if (destination.kind === 'smart') push(smart, destination.preset, group);
    else unfiled.push(group);
  }

  return { manual, smart, unfiled };
}
