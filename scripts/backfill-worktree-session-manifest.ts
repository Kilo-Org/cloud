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
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';

import { computeDatabaseUrl, createDrizzleClient } from '@kilocode/db';
import {
  cloud_agent_worktrees,
  cli_sessions_v2,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  classifyHostedPrecreate,
  emptyReconciliationSummary,
  mergeWorktreeSessionManifest,
  sameSessionManifest,
  summarizeHostedReconciliation,
  type HostedReconciliationSummary,
} from '@kilocode/db/worktree-session-manifest-backfill';
import { worktreeSessionManifestEntrySchema } from '@kilocode/session-ingest-contracts';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClient,
} from '@kilocode/worker-utils/session-sync-internal-client';
import type { SessionSyncPrincipal } from '@kilocode/worker-utils/session-sync-internal-contract';
import { and, asc, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';

const manifestSchema = z.array(worktreeSessionManifestEntrySchema);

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
      .slice(0, 32)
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

loadEnvFile(resolve(process.cwd(), '.env.local'));
loadEnvFile(resolve(process.cwd(), '.env'));

type ManifestSummary = {
  worktreesScanned: number;
  worktreesUpdated: number;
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
    entriesAdded: 0,
    unresolved: 0,
  };
  let cursor = '';
  for (;;) {
    const worktrees = await db
      .select({
        worktreeId: cloud_agent_worktrees.worktree_id,
        kiloUserId: cloud_agent_worktrees.kilo_user_id,
        sessionManifest: cloud_agent_worktrees.session_manifest,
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
      const parsedStored = manifestSchema.safeParse(worktree.sessionManifest);
      if (!parsedStored.success) {
        summary.unresolved += 1;
        if (verbose) console.error(`worktree ${worktree.worktreeId}: stored manifest is not valid`);
        continue;
      }
      const members = await db
        .select({
          sessionId: cli_sessions_v2.session_id,
          cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
          createdAt: cli_sessions_v2.created_at,
        })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.cloud_agent_worktree_id, worktree.worktreeId),
            eq(cli_sessions_v2.kilo_user_id, worktree.kiloUserId),
            isNull(cli_sessions_v2.parent_session_id),
            isNotNull(cli_sessions_v2.cloud_agent_session_id)
          )
        )
        .orderBy(asc(cli_sessions_v2.created_at), asc(cli_sessions_v2.session_id));
      const candidates = members.flatMap(member => {
        if (member.cloudAgentSessionId === null) return [];
        const createdAt = new Date(member.createdAt).toISOString();
        return [
          {
            sessionId: member.sessionId,
            cloudAgentSessionId: member.cloudAgentSessionId,
            createdAt: Number.isFinite(Date.parse(createdAt))
              ? createdAt
              : new Date(0).toISOString(),
          },
        ];
      });

      let stored = parsedStored.data;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const merged = mergeWorktreeSessionManifest(stored, candidates);
        if (sameSessionManifest(stored, merged)) break;
        if (dryRun) {
          summary.entriesAdded += merged.length - stored.length;
          summary.worktreesUpdated += 1;
          break;
        }
        // Compare-and-set on the observed manifest: a chat appended after the read survives.
        const updated = await db.execute<{ worktree_id: string }>(sql`
          UPDATE ${cloud_agent_worktrees}
          SET session_manifest = ${JSON.stringify(merged)}::jsonb
          WHERE worktree_id = ${worktree.worktreeId}
            AND session_manifest = ${JSON.stringify(stored)}::jsonb
          RETURNING worktree_id
        `);
        if (updated.rows.length > 0) {
          summary.worktreesUpdated += 1;
          summary.entriesAdded += merged.length - stored.length;
          break;
        }
        const [current] = await db
          .select({ sessionManifest: cloud_agent_worktrees.session_manifest })
          .from(cloud_agent_worktrees)
          .where(eq(cloud_agent_worktrees.worktree_id, worktree.worktreeId))
          .limit(1);
        const reparsed = manifestSchema.safeParse(current?.sessionManifest);
        if (!reparsed.success) {
          summary.unresolved += 1;
          break;
        }
        stored = reparsed.data;
        if (attempt === 2) summary.unresolved += 1;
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

async function reconcileSessionSync(
  db: ReturnType<typeof createDrizzleClient>['db'],
  client: SessionSyncInternalClient
): Promise<HostedReconciliationSummary> {
  const summary = emptyReconciliationSummary();
  let cursor: RootCursor = null;
  for (;;) {
    const condition = keysetCondition(cursor);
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
        condition === undefined
          ? and(
              isNotNull(cli_sessions_v2.cloud_agent_session_id),
              isNull(cli_sessions_v2.parent_session_id)
            )
          : and(
              isNotNull(cli_sessions_v2.cloud_agent_session_id),
              isNull(cli_sessions_v2.parent_session_id),
              condition
            )
      )
      .orderBy(asc(cli_sessions_v2.session_id), asc(cli_sessions_v2.kilo_user_id))
      .limit(batchSize);
    if (rows.length === 0) break;
    const last = rows[rows.length - 1];
    if (last === undefined) break;
    cursor = { sessionId: last.sessionId, kiloUserId: last.kiloUserId };

    for (const row of rows) {
      if (row.cloudAgentSessionId === null) continue;
      const root: RootRow = {
        sessionId: row.sessionId,
        kiloUserId: row.kiloUserId,
        organizationId: row.organizationId,
        cloudAgentSessionId: row.cloudAgentSessionId,
        title: row.title,
        createdOnPlatform: row.createdOnPlatform,
        lastActivityAt: row.lastActivityAt,
      };
      const activityAt = root.lastActivityAt === null ? undefined : Date.parse(root.lastActivityAt);
      const result = await client.precreateHostedSession(root.sessionId, {
        version: 1,
        principal: principalFor(root),
        cloudAgentSessionId: root.cloudAgentSessionId,
        ...(root.title ? { title: root.title } : {}),
        createdOnPlatform: root.createdOnPlatform,
        ...(activityAt === undefined || !Number.isFinite(activityAt)
          ? {}
          : { lastActivityAt: Math.max(0, activityAt) }),
        // A PostgreSQL-verified root may have uploaded native history as an idle session before
        // this cutover. Adoption is permitted only here, and only for a matching local row. No
        // allocation is named: an already hosted identity answers as such and keeps its lease.
        adoptExisting: true,
      });
      const classified = classifyHostedPrecreate(
        result.ok
          ? { ok: true, value: { created: result.value.created, adopted: result.value.adopted } }
          : {
              ok: false,
              code: result.status === null ? result.code : `${result.status}:${result.code}`,
            }
      );
      if (classified.outcome === 'failed' && verbose) {
        console.error(
          `session ${root.cloudAgentSessionId}: ${classified.failureCode ?? 'unknown'}`
        );
      }
      summarizeHostedReconciliation(summary, classified.outcome, classified.failureCode);
    }
    if (rows.length < batchSize) break;
  }
  return summary;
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
    report = {
      dryRun,
      manifest: runManifest ? await backfillManifests(client.db) : null,
      sharedSessions: runShared ? await backfillSharedSessions(client.db) : null,
      sessionSync: sessionSync === null ? null : await reconcileSessionSync(client.db, sessionSync),
    };
  } finally {
    await client.pool.end();
  }
  const json = JSON.stringify(report, null, 2);
  console.log(json);
  if (reportPath !== undefined) writeFileSync(resolve(process.cwd(), reportPath), `${json}\n`);

  const sessionSync = report.sessionSync as HostedReconciliationSummary | null;
  const manifest = report.manifest as ManifestSummary | null;
  if ((sessionSync?.failed ?? 0) > 0 || (manifest?.unresolved ?? 0) > 0) {
    console.error('Backfill left unresolved rows; the read cutover is gated on a clean report.');
    process.exitCode = 1;
  }
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
