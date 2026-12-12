import { eq } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { workspacePrepareGrant as workspacePrepareGrantTable } from './sqlite-schema.js';

export type WorkspaceGrantDatabase = ReturnType<typeof drizzle>;

export const WORKSPACE_GRANT_ROW_ID = 'current';

export type WorkspacePrepareGrant = {
  workspaceId: string;
  issuedAt: number;
  expiresAt: number;
  gitHost: string | null;
  networkSecretNames: string[];
};

type GrantRow = typeof workspacePrepareGrantTable.$inferSelect;

function toRecord(row: GrantRow): WorkspacePrepareGrant {
  let names: string[] = [];
  try {
    const parsed = JSON.parse(row.network_secret_names) as unknown;
    if (Array.isArray(parsed) && parsed.every(name => typeof name === 'string')) names = parsed;
  } catch {
    names = [];
  }
  return {
    workspaceId: row.workspace_id,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    gitHost: row.git_host,
    networkSecretNames: names,
  };
}

export function readWorkspacePrepareGrant(
  db: WorkspaceGrantDatabase
): WorkspacePrepareGrant | null {
  const row = db
    .select()
    .from(workspacePrepareGrantTable)
    .where(eq(workspacePrepareGrantTable.id, WORKSPACE_GRANT_ROW_ID))
    .get();
  return row === undefined ? null : toRecord(row);
}

/**
 * Records the least-privilege grant a workspace preparation used: the git host
 * and network-secret names, never the token or secret values. A preparation
 * replaces the previous grant; the expiry drives renewal and revocation.
 */
export function issueWorkspacePrepareGrant(
  db: WorkspaceGrantDatabase,
  input: {
    workspaceId: string;
    gitHost: string | null;
    networkSecretNames: string[];
    issuedAt: number;
    expiresAt: number;
  }
): WorkspacePrepareGrant {
  const row: GrantRow = {
    id: WORKSPACE_GRANT_ROW_ID,
    workspace_id: input.workspaceId,
    issued_at: input.issuedAt,
    expires_at: input.expiresAt,
    git_host: input.gitHost,
    network_secret_names: JSON.stringify(input.networkSecretNames.slice(0, 100)),
  };
  db.insert(workspacePrepareGrantTable)
    .values(row)
    .onConflictDoUpdate({ target: workspacePrepareGrantTable.id, set: row })
    .run();
  return toRecord(row);
}

export function revokeWorkspacePrepareGrant(db: WorkspaceGrantDatabase): void {
  db.delete(workspacePrepareGrantTable)
    .where(eq(workspacePrepareGrantTable.id, WORKSPACE_GRANT_ROW_ID))
    .run();
}

/** True when a preparation would run without a live setup/Git grant. */
export function workspacePrepareGrantExpired(
  grant: WorkspacePrepareGrant | null,
  now: number
): boolean {
  return grant === null || grant.expiresAt <= now;
}
