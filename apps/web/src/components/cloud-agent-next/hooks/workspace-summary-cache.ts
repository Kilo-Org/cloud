import type { QueryCache } from '@tanstack/react-query';
import { sidebarQueryMatchesScope } from './sidebar-query-scope';
import { MAX_STACK_ANCESTRY } from '../workspace-stacks';

export type WorkspaceSummaryRow = {
  worktreeId: string;
  parentWorktreeId: string | null;
  stackRootId: string;
};

type IndexableQuery = {
  queryHash: string;
  queryKey: readonly unknown[];
  state: {
    data: unknown;
    dataUpdateCount: number;
    dataUpdatedAt: number;
  };
};

type WorkspaceQueryIndex = {
  data: unknown;
  dataUpdateCount: number;
  expiresAt: number;
  ids: Map<string, WorkspaceSummaryRow>;
  stackRoots: Map<string, WorkspaceSummaryRow[]>;
  order: Map<string, number>;
};

export const WORKSPACE_SUMMARY_INDEX_LIMITS = {
  maxEntries: 256,
  ttlMs: 30_000,
} as const;

export class WorkspaceSummaryQueryIndexCache {
  private readonly entries = new Map<string, WorkspaceQueryIndex>();

  constructor(
    private readonly maxEntries: number = WORKSPACE_SUMMARY_INDEX_LIMITS.maxEntries,
    private readonly ttlMs: number = WORKSPACE_SUMMARY_INDEX_LIMITS.ttlMs
  ) {}

  clear(): void {
    this.entries.clear();
  }

  delete(queryHash: string): void {
    this.entries.delete(queryHash);
  }

  get(query: IndexableQuery, now = Date.now()): WorkspaceQueryIndex | null {
    const existing = this.entries.get(query.queryHash);
    if (existing) {
      if (
        existing.expiresAt <= now ||
        existing.data !== query.state.data ||
        existing.dataUpdateCount !== query.state.dataUpdateCount
      ) {
        this.entries.delete(query.queryHash);
      } else {
        this.entries.delete(query.queryHash);
        this.entries.set(query.queryHash, existing);
        return existing;
      }
    }
    const index = buildWorkspaceQueryIndex(query, now + this.ttlMs);
    if (!index) return null;
    while (this.entries.size >= Math.max(1, this.maxEntries)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    this.entries.set(query.queryHash, index);
    return index;
  }
}

function buildWorkspaceQueryIndex(
  query: IndexableQuery,
  expiresAt: number
): WorkspaceQueryIndex | null {
  const data = query.state.data;
  if (!data || typeof data !== 'object') return null;
  const ids = new Map<string, WorkspaceSummaryRow>();
  const order = new Map<string, number>();
  let rowIndex = 0;
  const addRow = (row: WorkspaceSummaryRow) => {
    ids.set(row.worktreeId, row);
    if (!order.has(row.worktreeId)) order.set(row.worktreeId, rowIndex);
    rowIndex += 1;
  };
  if ('pages' in data && Array.isArray(data.pages)) {
    for (const page of data.pages) {
      if (!page || typeof page !== 'object' || !('workspaces' in page)) continue;
      const workspaces = page.workspaces;
      if (!Array.isArray(workspaces)) continue;
      for (const row of workspaces) addRow(row);
    }
  } else if ('workspaces' in data && Array.isArray(data.workspaces)) {
    for (const row of data.workspaces) addRow(row);
  } else {
    return null;
  }
  const stackRoots = new Map<string, WorkspaceSummaryRow[]>();
  for (const row of ids.values()) {
    const stackRootId = row.stackRootId;
    let rows = stackRoots.get(stackRootId);
    if (!rows) {
      rows = [];
      stackRoots.set(stackRootId, rows);
    }
    rows.push(row);
  }
  return {
    data: query.state.data,
    dataUpdateCount: query.state.dataUpdateCount,
    expiresAt,
    ids,
    stackRoots,
    order,
  };
}

const rowTokens = new WeakMap<WorkspaceSummaryRow, number>();
let nextRowToken = 1;

function getRowToken(row: WorkspaceSummaryRow): number {
  let token = rowTokens.get(row);
  if (token === undefined) {
    token = nextRowToken;
    nextRowToken += 1;
    rowTokens.set(row, token);
  }
  return token;
}

export type ScopedWorkspaceSummaries<T extends WorkspaceSummaryRow = WorkspaceSummaryRow> = {
  version: string;
  rows: T[];
  updatedAtById: Map<string, number>;
};

type ScopedWorkspaceSource = {
  query: IndexableQuery;
  index: WorkspaceQueryIndex;
};

export function deriveScopedWorkspaceSummaries<
  T extends WorkspaceSummaryRow = WorkspaceSummaryRow,
>({
  cache,
  listFilter,
  summaryFilter,
  organizationId,
  userId,
  seeds,
  excludeQueryHash,
  indexCache,
}: {
  cache: QueryCache;
  listFilter: { queryKey: readonly unknown[] };
  summaryFilter: { queryKey: readonly unknown[] };
  organizationId: string | null;
  userId?: string;
  seeds: readonly string[];
  excludeQueryHash?: string;
  indexCache: WorkspaceSummaryQueryIndexCache;
}): ScopedWorkspaceSummaries<T> {
  const sources: ScopedWorkspaceSource[] = [];
  const addSource = (query: IndexableQuery) => {
    if (query.queryHash === excludeQueryHash) return;
    if (query.state.data === undefined) return;
    if (!sidebarQueryMatchesScope(query.queryKey, organizationId, userId)) return;
    const index = indexCache.get(query);
    if (index) sources.push({ query, index });
  };
  for (const query of cache.findAll(listFilter)) addSource(query);
  for (const query of cache.findAll(summaryFilter)) addSource(query);
  sources.sort((a, b) => a.query.state.dataUpdatedAt - b.query.state.dataUpdatedAt);
  if (seeds.length === 0 || sources.length === 0) {
    return { version: '', rows: [], updatedAtById: new Map() };
  }
  const rowFor = (worktreeId: string): WorkspaceSummaryRow | undefined => {
    for (let i = sources.length - 1; i >= 0; i -= 1) {
      const row = sources[i].index.ids.get(worktreeId);
      if (row) return row;
    }
    return undefined;
  };
  const selected = new Set<string>();
  const stackRoots = new Set<string>();
  const seen = new Set<string>(seeds);
  const pending: { id: string; depth: number }[] = seeds.map(id => ({ id, depth: 0 }));
  while (pending.length > 0) {
    const entry = pending.pop();
    if (!entry) break;
    const row = rowFor(entry.id);
    if (!row) continue;
    selected.add(row.worktreeId);
    const stackRootId = row.stackRootId;
    if (stackRootId && !stackRoots.has(stackRootId)) {
      stackRoots.add(stackRootId);
      for (const source of sources) {
        const rootRows = source.index.stackRoots.get(stackRootId);
        if (!rootRows) continue;
        for (const rootRow of rootRows) selected.add(rootRow.worktreeId);
      }
    }
    if (
      row.parentWorktreeId &&
      entry.depth + 1 < MAX_STACK_ANCESTRY &&
      !seen.has(row.parentWorktreeId)
    ) {
      seen.add(row.parentWorktreeId);
      pending.push({ id: row.parentWorktreeId, depth: entry.depth + 1 });
    }
  }
  const resultById = new Map<string, T>();
  const updatedAtById = new Map<string, number>();
  if (selected.size > 0) {
    for (const source of sources) {
      const sourceRows: { order: number; row: WorkspaceSummaryRow }[] = [];
      for (const worktreeId of selected) {
        const row = source.index.ids.get(worktreeId);
        if (!row) continue;
        sourceRows.push({ order: source.index.order.get(worktreeId) ?? 0, row });
        const updatedAt = source.query.state.dataUpdatedAt;
        if (updatedAt > (updatedAtById.get(worktreeId) ?? 0)) {
          updatedAtById.set(worktreeId, updatedAt);
        }
      }
      sourceRows.sort((a, b) => a.order - b.order);
      for (const { row } of sourceRows) {
        resultById.set(row.worktreeId, row as T);
      }
    }
  }
  const rows = [...resultById.values()];
  return {
    version: rows.map(row => `${row.worktreeId}:${getRowToken(row)}`).join('|'),
    rows,
    updatedAtById,
  };
}
