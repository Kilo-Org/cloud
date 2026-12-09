#!/usr/bin/env tsx
/**
 * Backfills the Cloud Agent workspace membership manifest and the Session Sync hosted bindings
 * before the read cutover.
 *
 * 1. `cloud_agent_worktrees.session_manifest` receives one entry per member chat from
 *    `cli_sessions_v2` (`cloud_agent_worktree_id` set, no parent). The merge never removes an
 *    entry, so a chat created while the scan runs is kept.
 * 2. `shared_cloud_agent_sessions` receives every live public share row.
 * 3. Every PostgreSQL-verified hosted Cloud Agent root is reconciled in Session Sync:
 *    `precreateHostedSession` with `adoptExisting` and no allocation, which creates an empty
 *    session object, upgrades a matching native `idle_90d` row in place, or reports the session as
 *    already hosted (keeping its committed lease). A failure is unresolved and stops the rollout
 *    (exit code 1).
 *
 * The Session Sync call needs a `session-sync:hosted-lifecycle.write` token for the
 * `cloud-agent-next` workload: set `SESSION_SYNC_INTERNAL_TOKEN`, and `SESSION_SYNC_INTERNAL_URL`
 * (or `--session-sync-url`). Without them, use `--skip-session-sync` for the PostgreSQL-only part.
 *
 * Usage:
 *   SESSION_SYNC_INTERNAL_URL=https://session-sync.example.com \
 *   SESSION_SYNC_INTERNAL_TOKEN=... \
 *   pnpm exec tsx scripts/backfill-worktree-session-manifest.ts [options]
 *
 * Options:
 *   --dry-run               Compute and report, write nothing, call Session Sync not at all.
 *   --batch-size <n>        Rows per page (default 200).
 *   --skip-manifest         Skip the worktree membership manifest.
 *   --skip-shared           Skip the public share rows.
 *   --skip-session-sync     Skip the Session Sync reconciliation (PostgreSQL only).
 *   --report <path>         Also write the JSON report to this file.
 *   --verbose               Name each unresolved row on stderr.
 *   --session-sync-max-rows <n>     Process at most n roots, then report a resume cursor.
 *   --session-sync-start-after <json> Resume after {"sessionId":"...","kiloUserId":"..."}.
 *   --session-sync-obligations <path> Durable cleanup journal (default
 *                            .backfill-session-sync-obligations.json in the working directory).
 *
 * A Session Sync token expires. A run that stops at its row bound, or on an authorization
 * refusal, prints the last processed row as `sessionSync.nextCursor` and exits non-zero; rerun
 * with `--session-sync-start-after` and a fresh token to continue exactly there.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

import { computeDatabaseUrl, createDrizzleClient } from '@kilocode/db';
import {
  cloud_agent_worktrees,
  cli_sessions_v2,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  backfillWorktreeSessionManifest,
  reconcileHostedRoot,
  runHostedReconciliation,
  type HostedCleanupObligation,
  type HostedReconciliationRun,
  type HostedRootLiveness,
} from '@kilocode/db/worktree-session-manifest-backfill';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClient,
} from '@kilocode/worker-utils/session-sync-internal-client';
import type { SessionSyncPrincipal } from '@kilocode/worker-utils/session-sync-internal-contract';
import { and, asc, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';

function loadEnvFile(path: string) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = rawValue.replace(/^['"]|['"]$/g, '');
  }
}

function getArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    readFileSync(new URL(import.meta.url), 'utf8')
      .split('\n')
      .slice(0, 42)
      .join('\n')
  );
  process.exit(0);
}

const dryRun = args.includes('--dry-run');
const verbose = args.includes('--verbose');
const batchSize = Number(getArg(args, '--batch-size') ?? 200);
if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) {
  throw new Error('--batch-size must be an integer between 1 and 10000');
}
const reportPath = getArg(args, '--report');
const runManifest = !args.includes('--skip-manifest');
const runShared = !args.includes('--skip-shared');
const runSessionSync = !args.includes('--skip-session-sync');
const obligationsPath = resolve(
  process.cwd(),
  getArg(args, '--session-sync-obligations') ?? '.backfill-session-sync-obligations.json'
);
const sessionSyncStartAfter = parseCursor(getArg(args, '--session-sync-start-after'));
const maxRowsValue = getArg(args, '--session-sync-max-rows');
const sessionSyncMaxRows = maxRowsValue === undefined ? undefined : Number(maxRowsValue);
if (
  sessionSyncMaxRows !== undefined &&
  (!Number.isInteger(sessionSyncMaxRows) || sessionSyncMaxRows < 1)
) {
  throw new Error('--session-sync-max-rows must be a positive integer');
}

/** A resume cursor is the JSON form of the last processed row. */
function parseCursor(value: string | undefined): RootCursor {
  if (value === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(
      '--session-sync-start-after must be JSON: {"sessionId":"...","kiloUserId":"..."}'
    );
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { sessionId?: unknown }).sessionId !== 'string' ||
    typeof (parsed as { kiloUserId?: unknown }).kiloUserId !== 'string'
  ) {
    throw new Error(
      '--session-sync-start-after must be JSON: {"sessionId":"...","kiloUserId":"..."}'
    );
  }
  return parsed as RootCursor;
}

loadEnvFile(resolve(process.cwd(), '.env.local'));
loadEnvFile(resolve(process.cwd(), '.env'));

type ManifestSummary = {
  worktreesScanned: number;
  worktreesUpdated: number;
  worktreesSkipped: number;
  entriesAdded: number;
  unresolved: number;
};

type SharedSummary = { rowsScanned: number; rowsInserted: number };

type RootRow = {
  sessionId: string;
  kiloUserId: string;
  organizationId: string | null;
  cloudAgentSessionId: string;
  title: string | null;
  createdOnPlatform: string;
  lastActivityAt: string | null;
};

type RootCursor = { sessionId: string; kiloUserId: string } | null;

function keysetCondition(cursor: RootCursor): SQL | undefined {
  if (cursor === null) return undefined;
  return sql`(${cli_sessions_v2.session_id}, ${cli_sessions_v2.kilo_user_id}) > (${cursor.sessionId}, ${cursor.kiloUserId})`;
}

function principalFor(row: RootRow): SessionSyncPrincipal {
  return {
    userID: row.kiloUserId,
    tenant: row.organizationId
      ? { type: 'organization', id: row.organizationId }
      : { type: 'user', id: row.kiloUserId },
  };
}

function sessionSyncClient(): SessionSyncInternalClient | null {
  const origin = getArg(args, '--session-sync-url') ?? process.env.SESSION_SYNC_INTERNAL_URL;
  const token = process.env.SESSION_SYNC_INTERNAL_TOKEN;
  if (!origin || !token) return null;
  return createSessionSyncInternalClient({ origin, token });
}

async function backfillManifests(
  db: ReturnType<typeof createDrizzleClient>['db']
): Promise<ManifestSummary> {
  const summary: ManifestSummary = {
    worktreesScanned: 0,
    worktreesUpdated: 0,
    worktreesSkipped: 0,
    entriesAdded: 0,
    unresolved: 0,
  };
  let cursor = '';
  for (;;) {
    const worktrees = await db
      .select({
        worktreeId: cloud_agent_worktrees.worktree_id,
        deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
        deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
      })
      .from(cloud_agent_worktrees)
      .where(gt(cloud_agent_worktrees.worktree_id, cursor))
      .orderBy(asc(cloud_agent_worktrees.worktree_id))
      .limit(batchSize);
    if (worktrees.length === 0) break;
    const lastWorktree = worktrees[worktrees.length - 1];
    if (lastWorktree === undefined) break;
    cursor = lastWorktree.worktreeId;

    for (const worktree of worktrees) {
      summary.worktreesScanned += 1;
      // The per-worktree call re-reads and locks the current state in write mode, so a chat
      // deleted or a workspace entering deletion after this page was read is never resurrected.
      const result = await backfillWorktreeSessionManifest(db, {
        worktreeId: worktree.worktreeId,
        dryRun,
      });
      if (result.status === 'updated') {
        summary.worktreesUpdated += 1;
        summary.entriesAdded += result.entriesAdded;
      } else if (result.status === 'invalid') {
        summary.unresolved += 1;
        if (verbose) console.error(`worktree ${worktree.worktreeId}: stored manifest is not valid`);
      } else if (result.status === 'skipped') {
        summary.worktreesSkipped += 1;
      }
    }
    if (worktrees.length < batchSize) break;
  }
  return summary;
}

async function backfillSharedSessions(
  db: ReturnType<typeof createDrizzleClient>['db']
): Promise<SharedSummary> {
  const summary: SharedSummary = { rowsScanned: 0, rowsInserted: 0 };
  let cursor = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const rows = await db
      .select({
        publicId: cli_sessions_v2.public_id,
        kiloUserId: cli_sessions_v2.kilo_user_id,
        organizationId: cli_sessions_v2.organization_id,
        sessionId: cli_sessions_v2.session_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          isNotNull(cli_sessions_v2.public_id),
          isNotNull(cli_sessions_v2.cloud_agent_session_id),
          gt(cli_sessions_v2.public_id, cursor)
        )
      )
      .orderBy(asc(cli_sessions_v2.public_id))
      .limit(batchSize);
    if (rows.length === 0) break;
    const lastRow = rows[rows.length - 1];
    if (lastRow?.publicId === null || lastRow?.publicId === undefined) break;
    cursor = lastRow.publicId;
    summary.rowsScanned += rows.length;
    if (dryRun) continue;
    for (const row of rows) {
      if (row.publicId === null || row.cloudAgentSessionId === null) continue;
      const inserted = await db
        .insert(shared_cloud_agent_sessions)
        .values({
          public_id: row.publicId,
          kilo_user_id: row.kiloUserId,
          organization_id: row.organizationId,
          session_id: row.sessionId,
          cloud_agent_session_id: row.cloudAgentSessionId,
        })
        .onConflictDoNothing({ target: shared_cloud_agent_sessions.public_id })
        .returning({ publicId: shared_cloud_agent_sessions.public_id });
      summary.rowsInserted += inserted.length;
    }
    if (rows.length < batchSize) break;
  }
  return summary;
}

async function readRootLiveness(
  db: ReturnType<typeof createDrizzleClient>['db'],
  root: { sessionId: string; kiloUserId: string; cloudAgentSessionId: string }
): Promise<HostedRootLiveness> {
  const [live] = await db
    .select({
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
      deletionStartedAt: cloud_agent_worktrees.deletion_started_at,
      deletionCompletedAt: cloud_agent_worktrees.deletion_completed_at,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      cloud_agent_worktrees,
      eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id)
    )
    .where(
      and(
        eq(cli_sessions_v2.session_id, root.sessionId),
        eq(cli_sessions_v2.kilo_user_id, root.kiloUserId)
      )
    )
    .limit(1);
  if (
    !live ||
    live.parentSessionId !== null ||
    live.cloudAgentSessionId !== root.cloudAgentSessionId
  ) {
    return 'deleted';
  }
  if (live.deletionStartedAt != null || live.deletionCompletedAt != null) return 'deleted';
  return 'live';
}

/**
 * The durable pre-RPC cleanup journal. A precreate may commit while its reply is lost, and the
 * PostgreSQL row can be gone by the next scan, so every exact binding is written here before the
 * call and cleared only once the root is live or its tombstone succeeded.
 */
function obligationKey(entry: HostedCleanupObligation): string {
  return JSON.stringify([entry.sessionId, entry.kiloUserId, entry.cloudAgentSessionId]);
}

function readObligations(): HostedCleanupObligation[] {
  if (!existsSync(obligationsPath)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(obligationsPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap(value => {
      if (typeof value !== 'object' || value === null) return [];
      const record = value as Record<string, unknown>;
      const { sessionId, kiloUserId, organizationId, cloudAgentSessionId } = record;
      if (
        typeof sessionId !== 'string' ||
        typeof kiloUserId !== 'string' ||
        typeof cloudAgentSessionId !== 'string' ||
        !(organizationId === null || typeof organizationId === 'string')
      ) {
        return [];
      }
      return [
        {
          sessionId,
          kiloUserId,
          organizationId: organizationId ?? null,
          cloudAgentSessionId,
        },
      ];
    });
  } catch {
    return [];
  }
}

function writeObligations(entries: readonly HostedCleanupObligation[]): void {
  const temporary = `${obligationsPath}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`);
  renameSync(temporary, obligationsPath);
}

function recordObligation(entry: HostedCleanupObligation): void {
  const entries = readObligations();
  const key = obligationKey(entry);
  if (entries.some(candidate => obligationKey(candidate) === key)) return;
  writeObligations([...entries, entry]);
}

function clearObligation(entry: HostedCleanupObligation): void {
  const key = obligationKey(entry);
  const entries = readObligations();
  const next = entries.filter(candidate => obligationKey(candidate) !== key);
  if (next.length !== entries.length) writeObligations(next);
}

function obligationPrincipal(entry: HostedCleanupObligation): SessionSyncPrincipal {
  return {
    userID: entry.kiloUserId,
    tenant: entry.organizationId
      ? { type: 'organization', id: entry.organizationId }
      : { type: 'user', id: entry.kiloUserId },
  };
}

/** Replays every journal entry; the exact binding is the tombstone fence. */
async function replayObligations(
  client: SessionSyncInternalClient
): Promise<{ replayed: number; failed: number; authRefused: boolean }> {
  let replayed = 0;
  let failed = 0;
  for (const entry of readObligations()) {
    const removal = await client.deleteHostedSession(entry.sessionId, {
      version: 1,
      principal: obligationPrincipal(entry),
      cleanup: { mode: 'authorized_journal', cloudAgentSessionId: entry.cloudAgentSessionId },
    });
    if (
      removal.ok ||
      removal.code === 'session_not_found' ||
      removal.code === 'session_type_conflict'
    ) {
      replayed += 1;
      clearObligation(entry);
      continue;
    }
    failed += 1;
    if (removal.status === 401 || removal.status === 403)
      return { replayed, failed, authRefused: true };
  }
  return { replayed, failed, authRefused: false };
}

async function reconcileSessionSync(
  db: ReturnType<typeof createDrizzleClient>['db'],
  client: SessionSyncInternalClient,
  options: { startAfter: RootCursor; maxRows?: number }
): Promise<HostedReconciliationRun> {
  const readPage = async (after: RootCursor, limit: number) => {
    const rows = await db
      .select({
        sessionId: cli_sessions_v2.session_id,
        kiloUserId: cli_sessions_v2.kilo_user_id,
        organizationId: cli_sessions_v2.organization_id,
        cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
        title: cli_sessions_v2.title,
        createdOnPlatform: cli_sessions_v2.created_on_platform,
        lastActivityAt: cli_sessions_v2.last_activity_at,
      })
      .from(cli_sessions_v2)
      .where(
        and(
          isNotNull(cli_sessions_v2.cloud_agent_session_id),
          isNull(cli_sessions_v2.parent_session_id),
          keysetCondition(after)
        )
      )
      .orderBy(asc(cli_sessions_v2.session_id), asc(cli_sessions_v2.kilo_user_id))
      .limit(limit);
    return rows.flatMap(row => {
      if (row.cloudAgentSessionId === null) return [];
      return [
        {
          sessionId: row.sessionId,
          kiloUserId: row.kiloUserId,
          organizationId: row.organizationId,
          cloudAgentSessionId: row.cloudAgentSessionId,
          title: row.title,
          createdOnPlatform: row.createdOnPlatform,
          lastActivityAt: row.lastActivityAt,
        },
      ];
    });
  };

  return runHostedReconciliation({
    batchSize,
    ...(options.maxRows === undefined ? {} : { maxRows: options.maxRows }),
    startAfter: options.startAfter,
    readPage,
    reconcile: async root => {
      const activityAt = root.lastActivityAt === null ? undefined : Date.parse(root.lastActivityAt);
      const obligation: HostedCleanupObligation = {
        sessionId: root.sessionId,
        kiloUserId: root.kiloUserId,
        organizationId: root.organizationId,
        cloudAgentSessionId: root.cloudAgentSessionId,
      };
      let authRefused = false;
      const result = await reconcileHostedRoot({
        ...root,
        recordObligation: async () => recordObligation(obligation),
        clearObligation: async () => clearObligation(obligation),
        readLiveness: () => readRootLiveness(db, root),
        precreate: async () => {
          const answer = await client.precreateHostedSession(root.sessionId, {
            version: 1,
            principal: principalFor(root),
            cloudAgentSessionId: root.cloudAgentSessionId,
            ...(root.title ? { title: root.title } : {}),
            createdOnPlatform: root.createdOnPlatform,
            ...(activityAt === undefined || !Number.isFinite(activityAt)
              ? {}
              : { lastActivityAt: Math.max(0, activityAt) }),
            // A PostgreSQL-verified root may have uploaded native history as an idle session
            // before this cutover. Adoption is permitted only here, and only for a matching local
            // row. No allocation is named: an already hosted identity answers as such and keeps
            // its lease.
            adoptExisting: true,
          });
          if (answer.ok) {
            return {
              ok: true,
              created: answer.value.created,
              adopted: answer.value.adopted,
            };
          }
          const code = answer.status === null ? answer.code : `${answer.status}:${answer.code}`;
          authRefused = answer.status === 401 || answer.status === 403;
          return { ok: false, code, ...(authRefused ? { authRefused: true } : {}) };
        },
        deleteHosted: async () => {
          const removal = await client.deleteHostedSession(root.sessionId, {
            version: 1,
            principal: principalFor(root),
            cleanup: { mode: 'authorized_journal', cloudAgentSessionId: root.cloudAgentSessionId },
          });
          if (removal.ok) return { ok: true };
          const deleteAuthRefused = removal.status === 401 || removal.status === 403;
          if (deleteAuthRefused) authRefused = true;
          return {
            ok: false,
            code: removal.status === null ? removal.code : `${removal.status}:${removal.code}`,
            ...(deleteAuthRefused ? { authRefused: true } : {}),
          };
        },
      });
      if (result.outcome === 'failed' && verbose) {
        console.error(`session ${root.cloudAgentSessionId}: ${result.failureCode ?? 'unknown'}`);
      }
      return { ...result, ...(authRefused ? { authRefused: true } : {}) };
    },
  });
}

async function main(): Promise<void> {
  const client = createDrizzleClient({
    connectionString: computeDatabaseUrl(),
    poolConfig: { max: 1 },
  });
  let report: Record<string, unknown>;
  try {
    const sessionSync = runSessionSync && !dryRun ? sessionSyncClient() : null;
    if (runSessionSync && !dryRun && sessionSync === null) {
      throw new Error(
        'Set SESSION_SYNC_INTERNAL_URL and SESSION_SYNC_INTERNAL_TOKEN, or pass --skip-session-sync'
      );
    }
    // Replay cleanup obligations first: a lost adoption reply or a failed compensation from an
    // earlier run must be settled before the scan advances past the rows that proved it.
    const obligations = sessionSync === null ? null : await replayObligations(sessionSync);
    report = {
      dryRun,
      manifest: runManifest ? await backfillManifests(client.db) : null,
      sharedSessions: runShared ? await backfillSharedSessions(client.db) : null,
      cleanupObligations:
        obligations === null ? null : { ...obligations, pending: readObligations().length },
      sessionSync:
        sessionSync === null || obligations?.authRefused
          ? null
          : await (async () => {
              const run = await reconcileSessionSync(client.db, sessionSync, {
                startAfter: sessionSyncStartAfter,
                ...(sessionSyncMaxRows === undefined ? {} : { maxRows: sessionSyncMaxRows }),
              });
              return {
                ...run.summary,
                nextCursor: run.nextCursor,
                stop: run.stop,
                complete: run.stop === 'complete',
              };
            })(),
    };
  } finally {
    await client.pool.end();
  }
  const json = JSON.stringify(report, null, 2);
  console.log(json);
  if (reportPath !== undefined) writeFileSync(resolve(process.cwd(), reportPath), `${json}\n`);

  const sessionSync = report.sessionSync as
    | (HostedReconciliationRun['summary'] & {
        nextCursor: RootCursor;
        stop: HostedReconciliationRun['stop'];
        complete: boolean;
      })
    | null;
  const manifest = report.manifest as ManifestSummary | null;
  if (sessionSync !== null && !sessionSync.complete) {
    if (sessionSync.nextCursor === null) {
      console.error(
        `Session Sync reconciliation stopped early (${sessionSync.stop}); no row was processed, ` +
          'so rerun without --session-sync-start-after.'
      );
    } else {
      console.error(
        `Session Sync reconciliation stopped early (${sessionSync.stop}); resume with ` +
          `--session-sync-start-after '${JSON.stringify(sessionSync.nextCursor)}'.`
      );
    }
    process.exitCode = 1;
  }
  if ((sessionSync?.failed ?? 0) > 0 || (manifest?.unresolved ?? 0) > 0) {
    console.error('Backfill left unresolved rows; the read cutover is gated on a clean report.');
    process.exitCode = 1;
  }
  const cleanup = report.cleanupObligations as {
    replayed: number;
    failed: number;
    pending: number;
  } | null;
  if (cleanup !== null && (cleanup.failed > 0 || cleanup.pending > 0)) {
    console.error(
      `Backfill left ${cleanup.pending} hosted cleanup obligation(s) (${cleanup.failed} failed); ` +
        `rerun with the same --session-sync-obligations path to retry them.`
    );
    process.exitCode = 1;
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
