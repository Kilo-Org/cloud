import type { drizzle } from 'drizzle-orm/durable-sqlite';
import type { AllocationEvent } from './allocation.js';
import { pendingRouteDeadlineAt } from './routes.js';
import {
  requiresExactWorkspaceStop,
  workspacePrepareDeadlineAt,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';

type RetryDatabase = ReturnType<typeof drizzle>;

export type CreateFailure = Extract<AllocationEvent, { type: 'create-failed' }>;

type DispatchingPrepare = { dispatching(attempt: number): boolean };

/** The preparation deadline that can still use a retry when the workspace requires an exact stop. */
export function createRetryWorkspaceDeadlineAt(
  workspace: WorkspaceSpecRecord | null,
  prepare: DispatchingPrepare | undefined
): number | null {
  return requiresExactWorkspaceStop(workspace) && prepare?.dispatching(workspace.prepareAttempt)
    ? workspacePrepareDeadlineAt(workspace)
    : null;
}

/** The latest live demand for a retry; missing deadlines count as zero. */
export function createRetryDemandDeadlineAt(
  routeDeadlineAt: number | null,
  workspaceDeadlineAt: number | null
): number {
  return Math.max(routeDeadlineAt ?? 0, workspaceDeadlineAt ?? 0);
}

/** A retry expires at the earlier of its own deadline and the current demand deadline. */
export function createRetryExpiryAt(demandDeadlineAt: number, retryDeadlineAt?: number): number {
  return Math.min(demandDeadlineAt, retryDeadlineAt ?? Infinity);
}

export function createRetryExpired(
  demandDeadlineAt: number,
  retryDeadlineAt: number | undefined,
  at: number
): boolean {
  return at >= createRetryExpiryAt(demandDeadlineAt, retryDeadlineAt);
}

export async function createRetryDemandDeadline(
  db: RetryDatabase,
  workspace: WorkspaceSpecRecord | null,
  prepare: DispatchingPrepare | undefined
): Promise<number> {
  return createRetryDemandDeadlineAt(
    await pendingRouteDeadlineAt(db),
    createRetryWorkspaceDeadlineAt(workspace, prepare)
  );
}
