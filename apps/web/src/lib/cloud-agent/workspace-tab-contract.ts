import {
  cloudAgentWorktreeIdSchema,
  STORED_SESSION_ID_MAX_LENGTH,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { isBindableSessionValue } from './workspace-scope';

export const workspaceTabSessionIdMaxLength = STORED_SESSION_ID_MAX_LENGTH;
export const workspaceTabSessionIdSchema = z
  .string()
  .min(1)
  .max(workspaceTabSessionIdMaxLength)
  .refine(isBindableSessionValue, 'Session id contains invalid characters');

export const workspaceTabImportLimits = {
  maxClosedSessionIds: 10_000,
  maxWorktrees: 500,
  maxOrderSessionIdsPerWorktree: 2_000,
  maxTotalOrderSessionIds: 10_000,
} as const;

export const workspaceTabImportPayloadSchema = z.object({
  closedSessionIds: z
    .array(workspaceTabSessionIdSchema)
    .max(workspaceTabImportLimits.maxClosedSessionIds),
  sessionOrderByWorktree: z
    .record(
      cloudAgentWorktreeIdSchema,
      z
        .array(workspaceTabSessionIdSchema)
        .max(workspaceTabImportLimits.maxOrderSessionIdsPerWorktree)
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

const legacyWorkspaceTabImportJsonSchema = z.object({
  closedSessionIds: z.array(z.unknown()).catch([]),
  sessionOrderByWorktree: z.record(z.string(), z.array(z.unknown()).catch([])).catch({}),
});

function filterUniqueSessionIds(ids: readonly unknown[], keepLast: boolean): string[] {
  const source = keepLast ? [...ids].toReversed() : ids;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of source) {
    const parsed = workspaceTabSessionIdSchema.safeParse(id);
    if (!parsed.success || seen.has(parsed.data)) continue;
    seen.add(parsed.data);
    result.push(parsed.data);
  }
  return keepLast ? result.toReversed() : result;
}

export type LegacyWorkspaceTabImport = {
  closedSessionIds: string[];
  sessionOrderByWorktree: ReadonlyArray<readonly [string, string[]]>;
};

export function parseLegacyWorkspaceTabImport(rawValue: string): LegacyWorkspaceTabImport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return null;
  }
  const result = legacyWorkspaceTabImportJsonSchema.safeParse(
    Array.isArray(parsed) ? { closedSessionIds: parsed } : parsed
  );
  if (!result.success) return null;
  const tabs = result.data;
  return {
    closedSessionIds: filterUniqueSessionIds(tabs.closedSessionIds, true),
    sessionOrderByWorktree: Object.entries(tabs.sessionOrderByWorktree).flatMap(
      ([worktreeId, order]) => {
        if (!cloudAgentWorktreeIdSchema.safeParse(worktreeId).success) return [];
        return [[worktreeId, filterUniqueSessionIds(order, false)] as const];
      }
    ),
  };
}
