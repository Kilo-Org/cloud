import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2, cloud_agent_worktrees } from '@kilocode/db/schema';
import {
  worktreeSessionManifestEntrySchema,
  type WorktreeSessionManifestEntry,
} from '@kilocode/session-ingest-contracts';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import type { WorktreeTransaction } from './worktree-deletion.js';

/**
 * The complete ordered chat membership of one workspace, read from
 * `cloud_agent_worktrees.session_manifest`. An entry is immutable once written: creating a chat
 * appends exactly one entry, and only deleting that chat or the workspace removes it.
 */
const worktreeSessionManifestSchema = z.array(worktreeSessionManifestEntrySchema);

/**
 * Reads a stored manifest defensively. A value this code did not write is reported empty rather
 * than failing the session operation it guards, and the caller logs the repair it then performs.
 */
export function readWorktreeSessionManifest(value: unknown): {
  entries: WorktreeSessionManifestEntry[];
  valid: boolean;
} {
  const parsed = worktreeSessionManifestSchema.safeParse(value);
  return parsed.success ? { entries: parsed.data, valid: true } : { entries: [], valid: false };
}

/**
 * Appends one entry, keeping an existing entry for the same session unchanged. A create replay
 * therefore converges on the same manifest without rewriting the first entry's creation time.
 */
export function appendWorktreeSessionManifestEntry(
  entries: readonly WorktreeSessionManifestEntry[],
  entry: WorktreeSessionManifestEntry
): WorktreeSessionManifestEntry[] {
  if (entries.some(existing => existing.sessionId === entry.sessionId)) return [...entries];
  return [...entries, entry];
}

/** Removes the named sessions, leaving every other entry in its original order. */
export function removeWorktreeSessionManifestSessions(
  entries: readonly WorktreeSessionManifestEntry[],
  sessionIds: readonly string[]
): WorktreeSessionManifestEntry[] {
  const removed = new Set(sessionIds);
  return entries.filter(entry => !removed.has(entry.sessionId));
}

/** One row an ownership delete removed, named by its session and workspace. */
export type DeletedManifestSession = {
  session_id: string;
  cloud_agent_worktree_id: string | null;
};

function worktreesBySession(rows: readonly DeletedManifestSession[]): Map<string, string[]> {
  const byWorktree = new Map<string, string[]>();
  for (const row of rows) {
    if (row.cloud_agent_worktree_id == null) continue;
    const sessions = byWorktree.get(row.cloud_agent_worktree_id);
    if (sessions === undefined) byWorktree.set(row.cloud_agent_worktree_id, [row.session_id]);
    else sessions.push(row.session_id);
  }
  return byWorktree;
}

/**
 * The locked workspace manifests, keyed by worktree id. `null` marks an absent workspace, so an
 * existing row whose `session_manifest` is SQL or JSONB `null` remains distinguishable.
 */
export type LockedWorktreeManifests = Map<string, { session_manifest: unknown } | null>;

async function selectWorktreeManifestsForUpdate(
  tx: WorktreeTransaction,
  worktreeIds: readonly string[]
): Promise<LockedWorktreeManifests> {
  const uniqueIds = [...new Set(worktreeIds)].sort();
  const locked: LockedWorktreeManifests = new Map();
  if (uniqueIds.length === 0) return locked;
  for (const worktreeId of uniqueIds) locked.set(worktreeId, null);
  const rows = await tx
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      session_manifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(inArray(cloud_agent_worktrees.worktree_id, uniqueIds))
    .orderBy(asc(cloud_agent_worktrees.worktree_id))
    .for('update');
  for (const row of rows) {
    locked.set(row.worktreeId, { session_manifest: row.session_manifest });
  }
  return locked;
}

/**
 * Locks the workspace rows a delete will update, in a stable order, before the caller locks or
 * deletes any session row. Create, delete and full-workspace deletion all take the same workspace
 * lock first, so a same-id create and a delete cannot deadlock. The returned manifests are locked
 * for the caller's transaction and can be handed to `removeDeletedSessionsFromManifests`.
 */
export async function lockWorktreeManifests(
  tx: WorktreeTransaction,
  worktreeIds: readonly string[]
): Promise<LockedWorktreeManifests> {
  return selectWorktreeManifestsForUpdate(tx, worktreeIds);
}

/**
 * Removes deleted chats from every workspace manifest they belong to, inside the caller's
 * transaction. The caller already holds the workspace locks from `lockWorktreeManifests`, so a
 * concurrent append cannot lose this removal. Locked manifests can be passed to avoid re-reading
 * rows the caller just locked; any workspace not present there is locked in one batched read. A
 * workspace that disappeared is ignored.
 */
export async function removeDeletedSessionsFromManifests(
  tx: WorktreeTransaction,
  rows: readonly DeletedManifestSession[],
  lockedManifests?: LockedWorktreeManifests
): Promise<void> {
  const byWorktree = worktreesBySession(rows);
  if (byWorktree.size === 0) return;

  const manifests: LockedWorktreeManifests = new Map();
  const missing: string[] = [];
  for (const worktreeId of byWorktree.keys()) {
    if (lockedManifests?.has(worktreeId)) {
      manifests.set(worktreeId, lockedManifests.get(worktreeId) ?? null);
    } else {
      missing.push(worktreeId);
    }
  }
  if (missing.length > 0) {
    const locked = await selectWorktreeManifestsForUpdate(tx, missing);
    for (const [worktreeId, manifest] of locked) manifests.set(worktreeId, manifest);
  }

  const changes: Array<{ worktreeId: string; entries: WorktreeSessionManifestEntry[] }> = [];
  for (const worktreeId of [...byWorktree.keys()].sort()) {
    const manifest = manifests.get(worktreeId);
    if (manifest === null || manifest === undefined) continue;
    const current = readWorktreeSessionManifest(manifest.session_manifest);
    if (!current.valid) {
      console.warn(JSON.stringify({ event: 'worktree_session_manifest_invalid', worktreeId }));
    }
    const next = removeWorktreeSessionManifestSessions(
      current.entries,
      byWorktree.get(worktreeId) ?? []
    );
    if (next.length === current.entries.length) continue;
    changes.push({ worktreeId, entries: next });
  }
  if (changes.length === 0) return;
  if (changes.length === 1) {
    const [change] = changes;
    await tx
      .update(cloud_agent_worktrees)
      .set({ session_manifest: change.entries })
      .where(eq(cloud_agent_worktrees.worktree_id, change.worktreeId));
    return;
  }
  const worktreeIds = changes.map(change => change.worktreeId);
  const sessionManifests = changes.map(change => JSON.stringify(change.entries));
  await tx
    .update(cloud_agent_worktrees)
    .set({ session_manifest: sql`updates.session_manifest` })
    .from(
      sql`unnest(${sql.param(worktreeIds)}::text[], ${sql.param(sessionManifests)}::jsonb[]) AS updates(worktree_id, session_manifest)`
    )
    .where(eq(cloud_agent_worktrees.worktree_id, sql`updates.worktree_id`));
}

/**
 * The hosted binding behind a Kilo session: the workspace's Cloud Agent runtime id and tenant.
 * `null` means the session is a local CLI session (or its workspace row predates the registry).
 */
export async function findHostedSessionBinding(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; kiloSessionId: string }
): Promise<{ cloudAgentSessionId: string; organizationId: string | null } | null> {
  const [row] = await db
    .select({
      organizationId: cloud_agent_worktrees.organization_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'sessionId' = ${params.kiloSessionId}
        )`
      )
    )
    .limit(1);
  if (row === undefined) return null;
  const entry = readWorktreeSessionManifest(row.sessionManifest).entries.find(
    item => item.sessionId === params.kiloSessionId
  );
  return entry === undefined
    ? null
    : { cloudAgentSessionId: entry.cloudAgentSessionId, organizationId: row.organizationId };
}

/**
 * The hosted identity of a chat, for the share routes. The workspace manifest is the authority; a
 * chat the manifest does not carry (a standalone hosted chat, or a workspace row that predates the
 * registry) keeps its Cloud Agent runtime id from the legacy row.
 */
export async function findHostedShareIdentity(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; kiloSessionId: string }
): Promise<{
  cloudAgentSessionId: string;
  organizationId: string | null;
  /** The manifest workspace that names the chat, or null when only a legacy row carried it. */
  worktreeId: string | null;
} | null> {
  const [worktree] = await db
    .select({
      worktreeId: cloud_agent_worktrees.worktree_id,
      organizationId: cloud_agent_worktrees.organization_id,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        isNull(cloud_agent_worktrees.deletion_completed_at),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'sessionId' = ${params.kiloSessionId}
        )`
      )
    )
    .limit(1);
  if (worktree !== undefined) {
    const entry = readWorktreeSessionManifest(worktree.sessionManifest).entries.find(
      item => item.sessionId === params.kiloSessionId
    );
    if (entry !== undefined) {
      return {
        cloudAgentSessionId: entry.cloudAgentSessionId,
        organizationId: worktree.organizationId,
        worktreeId: worktree.worktreeId,
      };
    }
  }
  const [row] = await db
    .select({
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      organizationId: cli_sessions_v2.organization_id,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.session_id, params.kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, params.kiloUserId),
        isNotNull(cli_sessions_v2.cloud_agent_session_id)
      )
    )
    .limit(1);
  return row?.cloudAgentSessionId
    ? {
        cloudAgentSessionId: row.cloudAgentSessionId,
        organizationId: row.organizationId,
        worktreeId: null,
      }
    : null;
}

/** The repository a hosted session's workspace has checked out, for public share metadata. */
export async function findHostedSessionRepository(
  db: Pick<WorkerDb, 'select'>,
  params: { kiloUserId: string; cloudAgentSessionId: string }
): Promise<{ gitUrl: string | null; gitBranch: string | null } | null> {
  const [row] = await db
    .select({
      gitUrl: cloud_agent_worktrees.git_url,
      gitBranch: cloud_agent_worktrees.git_branch,
      sessionManifest: cloud_agent_worktrees.session_manifest,
    })
    .from(cloud_agent_worktrees)
    .where(
      and(
        eq(cloud_agent_worktrees.kilo_user_id, params.kiloUserId),
        isNull(cloud_agent_worktrees.deletion_started_at),
        sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${cloud_agent_worktrees.session_manifest}) AS entry
          WHERE entry->>'cloudAgentSessionId' = ${params.cloudAgentSessionId}
        )`
      )
    )
    .limit(1);
  return row === undefined ? null : { gitUrl: row.gitUrl, gitBranch: row.gitBranch };
}
