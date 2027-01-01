/**
 * Security Sync — Worker-side sync logic
 *
 * Uses Drizzle ORM via @kilocode/db for all database access (through Hyperdrive)
 * and the GitHub REST API via fetch (with tokens from GIT_TOKEN_SERVICE).
 */

import { z } from 'zod';
import { eq, and, asc, desc, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { isGitHubRateLimitPhrase } from '@kilocode/worker-utils';
import {
  canonicalOrLegacyGitHubInstallationSql,
  organizationWorkflowGitHubConnectionSql,
  organizationWorkflowGitHubPreferenceSql,
  recordSecurityAgentRepositorySyncAttempt,
  recordSecurityAgentRepositorySyncFailure,
  recordSecurityAgentRepositorySyncSuccess,
} from '@kilocode/db';
import type { WorkerDb } from '@kilocode/db/client';
import { fenceInstallationWorkGrants } from '@kilocode/db/unattended-work-grants';
import {
  agent_configs,
  github_app_installations,
  platform_integrations,
  security_findings,
  security_finding_notifications,
  security_analysis_queue,
  security_analysis_owner_state,
  security_audit_log,
  security_remediations,
  security_remediation_attempts,
  security_agent_commands,
} from '@kilocode/db/schema';
import {
  SECURITY_COMMAND_FAILURE_RESULT_CODE,
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
  type IntegrationPermissions,
  type PlatformRepository,
} from '@kilocode/db/schema-types';
import {
  DEFAULT_SECURITY_AGENT_CONFIG,
  SecurityAgentConfigSchema,
  decideAutoAnalysisEligibility,
  getSlaForSeverity,
  isOrgSecurityOwner,
  toSecurityAgentCommandOwner,
  type AutoAnalysisMinSeverity,
  type SecurityAgentConfig,
  type SecurityReviewOwner,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  DEPENDABOT_ALERT_STATES,
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  SecurityFindingStatus,
  deriveSecurityFindingAuditEventKey,
  mapDependabotAlertStateToFindingStatus,
  insertSecurityFindingAuditEvent,
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditWriterDb,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  findingOwnerPredicate,
  securitySeveritySchema,
  supersedeDuplicateFindingsInRepositories,
  toAuditEventFinding,
  upsertSecurityFindingResultSchema,
  type UpsertSecurityFindingResult,
} from './security-finding-supersession';
import {
  SecurityNotificationPolicySchema,
  isOpenFindingEligibleForNewFindingNotification,
  type SecurityNotificationPolicy,
} from '@kilocode/worker-utils/security-notification-policy';
import { resolveNotificationRecipientUserIds } from './notifications/recipients';
import { errorClass, GitHubApiError, redactedRepoRef } from './log-redaction.js';
import {
  hasSecurityReviewPermission,
  hasSecurityReviewPermissionSql,
} from './github-permissions.js';

const SecurityFindingSource = { DEPENDABOT: 'dependabot' } as const;

const AUTH_INVALID_SHORT_CIRCUIT_MS = 60 * 60 * 1000;
const AUTH_INVALID_WRITE_THROTTLE_MS = AUTH_INVALID_SHORT_CIRCUIT_MS;
const MAX_WITHDRAWN_ALERT_PROBES_PER_REPO = 20;
const DEPENDABOT_WITHDRAWN_REASON = 'withdrawn';
const DEPENDABOT_WITHDRAWN_IGNORED_BY = 'dependabot:withdrawn';

type SecuritySeverity = z.infer<typeof securitySeveritySchema>;

const dependabotAlertStateSchema = z.enum(DEPENDABOT_ALERT_STATES);
type DependabotAlertState = z.infer<typeof dependabotAlertStateSchema>;

const dependabotAlertRawSchema = z.object({
  number: z.number(),
  state: dependabotAlertStateSchema,
  dependency: z.object({
    package: z.object({ ecosystem: z.string(), name: z.string() }),
    manifest_path: z.string(),
    scope: z.enum(['development', 'runtime']).nullable(),
  }),
  security_advisory: z.object({
    ghsa_id: z.string(),
    cve_id: z.string().nullable(),
    summary: z.string(),
    description: z.string(),
    severity: securitySeveritySchema,
    cvss: z.object({ score: z.number(), vector_string: z.string().nullable() }).optional(),
    cwes: z.array(z.object({ cwe_id: z.string(), name: z.string() })).optional(),
  }),
  security_vulnerability: z.object({
    vulnerable_version_range: z.string(),
    first_patched_version: z.object({ identifier: z.string() }).nullable().optional(),
  }),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  fixed_at: z.string().datetime().nullable(),
  dismissed_at: z.string().datetime().nullable(),
  dismissed_by: z.object({ login: z.string() }).nullable().optional(),
  dismissed_reason: z.string().nullable().optional(),
  dismissed_comment: z.string().nullable().optional(),
  auto_dismissed_at: z.string().datetime().nullable().optional(),
  html_url: z.string(),
  url: z.string(),
});

type DependabotAlertRaw = z.infer<typeof dependabotAlertRawSchema>;

type ParsedSecurityFinding = {
  source: string;
  source_id: string;
  severity: SecuritySeverity;
  ghsa_id: string | null;
  cve_id: string | null;
  package_name: string;
  package_ecosystem: string;
  vulnerable_version_range: string | null;
  patched_version: string | null;
  manifest_path: string | null;
  title: string;
  description: string | null;
  status: SecurityFindingStatus;
  ignored_reason: string | null;
  ignored_by: string | null;
  fixed_at: string | null;
  dependabot_html_url: string | null;
  first_detected_at: string;
  raw_data: DependabotAlertRaw;
  cwe_ids: string[] | null;
  cvss_score: number | null;
  dependency_scope: 'development' | 'runtime' | null;
};

export const SECURITY_SYNC_OWNER_BUDGET_MS = 2 * 60 * 1000;
/** Outlives the 15-minute queue consumer wall time, so a live chunk is never taken over. */
export const SECURITY_SYNC_LEASE_TTL_MS = 20 * 60 * 1000;
export const SECURITY_SYNC_NO_PROGRESS_CHUNK_LIMIT = 2;
/** Hard upper bound on Dependabot alert pages fetched per repository sync pass. */
export const MAX_DEPENDABOT_ALERT_PAGES = 100;
/** Hard upper bound on Dependabot alerts buffered per repository sync pass. */
export const MAX_DEPENDABOT_ALERTS_PER_REPO = 10_000;

const PartialRepoSyncSchema = z.object({
  repoFullName: z.string().min(1),
  processedSourceIds: z.array(z.string()),
  errors: z.number().int().nonnegative().default(0),
  nextPageUrl: z.string().url().optional(),
  pagesFetched: z.number().int().nonnegative().optional(),
});
type PartialRepoSyncProgress = z.infer<typeof PartialRepoSyncSchema>;

const SyncRunProgressSchema = z.object({
  runId: z.string().min(1),
  completedRepos: z.array(z.string().min(1)),
  staleRepos: z.array(z.string()),
  authInvalidRepos: z.array(z.string()),
  synced: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  authInvalid: z.number().int().nonnegative(),
  reauthRequired: z.boolean(),
  noProgressChunks: z.number().int().nonnegative().default(0),
  chunkIndex: z.number().int().nonnegative().optional(),
  partialRepo: PartialRepoSyncSchema.optional(),
});

type SyncRunProgress = z.infer<typeof SyncRunProgressSchema>;

/** A writer's checkpoint: the schema fields plus the chunk fence this write installs. */
type SyncRunProgressWrite = SyncRunProgress & { chunkIndex: number };

const SyncLeaseSchema = z.object({
  runId: z.string().optional(),
  chunkIndex: z.number().int().optional(),
  expiresAt: z.string().optional(),
});

export type SyncResult = {
  synced: number;
  errors: number;
  /** Repos where Dependabot alerts are permanently disabled (safe to skip) */
  skipped: number;
  /** Repos where the GitHub installation requires reauthorization */
  authInvalid: number;
  authInvalidRepos: string[];
  reauthRequired: boolean;
  /** Repos that returned 404 or are access-blocked (deleted/transferred/inaccessible) */
  staleRepos: string[];
  /** Stable command-ledger result when an acknowledged sync resolves without normal success. */
  commandResultCode?: string;
  exhaustedBudget: boolean;
  remainingRepoCount: number;
  /** A strictly older chunk of the holding run; ack without syncing or failing the command. */
  staleChunk?: boolean;
  /** A different run holds the owner lease; fail the manual command with SYNC_ALREADY_RUNNING. */
  claimDenied?: boolean;
  /** A lease-guarded write, clear, or freshness update matched zero rows. */
  checkpointRejected?: boolean;
  /** Two consecutive budget chunks completed no repo; the run stopped. */
  noProgress?: boolean;
  /** Run id currently holding the lease, when known. */
  holderRunId?: string | null;
};

type AlertsDisabledReason =
  | 'dependabot_alerts_disabled'
  | 'dependabot_alerts_not_available'
  | 'repository_archived';

type FetchAlertsResult =
  | { status: 'success'; alerts: DependabotAlertRaw[] }
  | {
      status: 'budget_exhausted';
      alerts: DependabotAlertRaw[];
      nextPageUrl: string;
      pagesFetched: number;
    }
  | { status: 'alert_limit_exceeded'; fetchedPages: number; fetchedAlerts: number }
  | { status: 'repo_not_found' }
  | { status: 'alerts_disabled'; httpStatus: number; reason: AlertsDisabledReason }
  | { status: 'access_blocked' }
  | { status: 'permission_denied'; httpStatus: number }
  | { status: 'auth_invalid' };

/** Classify the GitHub refusal without retaining any of its body text. */
function classifyAlertsDisabledBody(body: string): AlertsDisabledReason {
  const normalized = body.toLowerCase();
  if (normalized.includes('dependabot alerts are disabled')) return 'dependabot_alerts_disabled';
  if (normalized.includes('dependabot alerts are not available')) {
    return 'dependabot_alerts_not_available';
  }
  return 'repository_archived';
}

function createEmptySyncResult(): SyncResult {
  return {
    synced: 0,
    errors: 0,
    skipped: 0,
    authInvalid: 0,
    authInvalidRepos: [],
    reauthRequired: false,
    staleRepos: [],
    exhaustedBudget: false,
    remainingRepoCount: 0,
  };
}

function readSyncRunProgress(
  runtimeState: Record<string, unknown>,
  runId: string
): SyncRunProgress | null {
  const parsed = SyncRunProgressSchema.safeParse(runtimeState.sync_run);
  if (!parsed.success || parsed.data.runId !== runId) return null;
  return parsed.data;
}

function applySyncRunProgress(result: SyncResult, progress: SyncRunProgress): void {
  result.synced = progress.synced;
  result.errors = progress.errors;
  result.skipped = progress.skipped;
  result.authInvalid = progress.authInvalid;
  result.authInvalidRepos = [...progress.authInvalidRepos];
  result.reauthRequired = progress.reauthRequired;
  result.staleRepos = [...progress.staleRepos];
}

function toSyncRunProgress(
  runId: string,
  result: SyncResult,
  completedRepos: string[],
  chunkIndex: number,
  noProgressChunks: number,
  partialRepo?: PartialRepoSyncProgress
): SyncRunProgressWrite {
  return {
    runId,
    completedRepos,
    staleRepos: result.staleRepos,
    authInvalidRepos: result.authInvalidRepos,
    synced: result.synced,
    errors: result.errors,
    skipped: result.skipped,
    authInvalid: result.authInvalid,
    reauthRequired: result.reauthRequired,
    noProgressChunks,
    chunkIndex,
    ...(partialRepo ? { partialRepo } : {}),
  };
}

function readLastCompletedRunId(runtimeState: Record<string, unknown>): string | null {
  const value = runtimeState.last_completed_run_id;
  return typeof value === 'string' ? value : null;
}

function readSyncRunRunId(runtimeState: Record<string, unknown>): string | null {
  const value = runtimeState.sync_run;
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as { runId?: unknown }).runId === 'string'
  ) {
    return (value as { runId: string }).runId;
  }
  return null;
}

type SyncLeaseReadOutcome =
  | { kind: 'completed' }
  | { kind: 'stale_chunk'; holderRunId: string | null; holderChunkIndex: number | null }
  | { kind: 'superseded'; holderRunId: string | null; holderChunkIndex: number | null };

/**
 * Classifies a runtime_state read that did not acquire the lease. `completed`
 * means this run already finished. `stale_chunk` means a newer chunk of this
 * same run holds the lease, or no different run id is visible at all (the lease
 * vanished in a millisecond race). `superseded` means a different run id is
 * actually visible on the lease or the cursor.
 */
function classifySyncLeaseRead(
  runtimeState: Record<string, unknown>,
  runId: string,
  chunkIndex: number
): SyncLeaseReadOutcome {
  if (readLastCompletedRunId(runtimeState) === runId) return { kind: 'completed' };
  const parsedLease = SyncLeaseSchema.safeParse(runtimeState.sync_lease);
  const lease = parsedLease.success ? parsedLease.data : null;
  const holderRunId = lease?.runId ?? null;
  const holderChunkIndex = lease?.chunkIndex ?? null;
  if (holderRunId === runId && (holderChunkIndex ?? -1) > chunkIndex) {
    return { kind: 'stale_chunk', holderRunId, holderChunkIndex };
  }
  const cursorRunId = readSyncRunRunId(runtimeState);
  const foreignHolder = holderRunId !== null && holderRunId !== runId;
  const foreignCursor = cursorRunId !== null && cursorRunId !== runId;
  if (foreignHolder || foreignCursor) {
    return { kind: 'superseded', holderRunId, holderChunkIndex };
  }
  return { kind: 'stale_chunk', holderRunId, holderChunkIndex };
}

async function selectOwnerRuntimeState(
  db: WorkerDb,
  owner: SecurityReviewOwner
): Promise<Record<string, unknown> | null> {
  const rows = await db
    .select({ runtime_state: agent_configs.runtime_state })
    .from(agent_configs)
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner)
      )
    )
    .limit(1);
  const value = rows[0]?.runtime_state;
  return value ?? null;
}

/**
 * Claims the single owner-sync lease for `runId` at `chunkIndex`. Returns the
 * post-image runtime_state, or null when another run holds the lease or a
 * stricter same-run chunk is live. A different run that claims the owner
 * adopts the previous run's completed repos and counters, so a takeover
 * continues the remaining work instead of restarting at the first repo.
 */
export async function claimOwnerSyncLease(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number
): Promise<{ runtimeState: Record<string, unknown> } | null> {
  const ttlSeconds = Math.floor(SECURITY_SYNC_LEASE_TTL_MS / 1000);
  const lease = sql`jsonb_build_object(
    'runId', ${runId}::text,
    'chunkIndex', to_jsonb(${chunkIndex}::int),
    'expiresAt', to_jsonb(now() + make_interval(secs => ${ttlSeconds}))
  )`;
  const skeleton = JSON.stringify({
    runId,
    completedRepos: [],
    staleRepos: [],
    authInvalidRepos: [],
    synced: 0,
    errors: 0,
    skipped: 0,
    authInvalid: 0,
    reauthRequired: false,
    noProgressChunks: 0,
  });
  const [row] = await db
    .update(agent_configs)
    .set({
      runtime_state: sql`CASE
        WHEN ${agent_configs.runtime_state}->'sync_run'->>'runId' = ${runId}
        THEN jsonb_set(COALESCE(${agent_configs.runtime_state}, '{}'::jsonb), '{sync_lease}', ${lease}, true)
        ELSE jsonb_set(
          jsonb_set(COALESCE(${agent_configs.runtime_state}, '{}'::jsonb), '{sync_lease}', ${lease}, true),
          '{sync_run}',
          ${skeleton}::jsonb || COALESCE(
            (${agent_configs.runtime_state}->'sync_run') - 'runId' - 'chunkIndex' - 'noProgressChunks',
            '{}'::jsonb
          ),
          true
        )
      END`,
    })
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner),
        sql`(
          NOT jsonb_exists(COALESCE(${agent_configs.runtime_state}, '{}'::jsonb), 'sync_lease')
          OR (
            ${agent_configs.runtime_state}->'sync_lease'->>'runId' = ${runId}
            AND COALESCE((${agent_configs.runtime_state}->'sync_lease'->>'chunkIndex')::int, -1) <= ${chunkIndex}
          )
          OR (
            ${agent_configs.runtime_state}->'sync_lease'->>'runId' IS DISTINCT FROM ${runId}
            AND (${agent_configs.runtime_state}->'sync_lease'->>'expiresAt')::timestamptz < now()
          )
        )`
      )
    )
    .returning({ runtimeState: agent_configs.runtime_state });

  if (!row?.runtimeState) return null;
  return { runtimeState: row.runtimeState };
}

export async function releaseOwnerSyncLease(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number
): Promise<{ released: boolean }> {
  const rows = await db
    .update(agent_configs)
    .set({
      runtime_state: sql`COALESCE(${agent_configs.runtime_state}, '{}'::jsonb) - 'sync_lease'`,
    })
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner),
        sql`${agent_configs.runtime_state}->'sync_lease'->>'runId' = ${runId}`,
        sql`COALESCE((${agent_configs.runtime_state}->'sync_lease'->>'chunkIndex')::int, -1) <= ${chunkIndex}`
      )
    )
    .returning({ id: agent_configs.id });
  return { released: rows.length > 0 };
}

export async function writeSyncRunProgress(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  progress: SyncRunProgressWrite
): Promise<{ written: boolean }> {
  const progressJson = JSON.stringify(progress);
  const completedReposJson = JSON.stringify(progress.completedRepos);
  const rows = await db
    .update(agent_configs)
    .set({
      runtime_state: sql`jsonb_set(
        COALESCE(${agent_configs.runtime_state}, '{}'::jsonb),
        '{sync_run}',
        ${progressJson}::jsonb || jsonb_build_object(
          'completedRepos',
          (
            SELECT COALESCE(jsonb_agg(DISTINCT elem), '[]'::jsonb)
            FROM jsonb_array_elements_text(
              COALESCE(${agent_configs.runtime_state}->'sync_run'->'completedRepos', '[]'::jsonb)
              || ${completedReposJson}::jsonb
            ) AS elem
          )
        ),
        true
      )`,
    })
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner),
        sql`${agent_configs.runtime_state}->'sync_lease'->>'runId' = ${progress.runId}`,
        sql`${agent_configs.runtime_state}->'sync_run'->>'runId' = ${progress.runId}`,
        sql`COALESCE((${agent_configs.runtime_state}->'sync_lease'->>'chunkIndex')::int, -1) <= ${progress.chunkIndex}`,
        sql`(${agent_configs.runtime_state}->'sync_run'->'chunkIndex' IS NULL OR (${agent_configs.runtime_state}->'sync_run'->>'chunkIndex')::int <= ${progress.chunkIndex})`
      )
    )
    .returning({ id: agent_configs.id });
  return { written: rows.length > 0 };
}

export async function clearSyncRunProgress(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number
): Promise<{ cleared: boolean }> {
  const rows = await db
    .update(agent_configs)
    .set({
      runtime_state: sql`COALESCE(${agent_configs.runtime_state}, '{}'::jsonb) - 'sync_run'`,
    })
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner),
        sql`${agent_configs.runtime_state}->'sync_run'->>'runId' = ${runId}`,
        sql`${agent_configs.runtime_state}->'sync_lease'->>'runId' = ${runId}`,
        sql`COALESCE((${agent_configs.runtime_state}->'sync_lease'->>'chunkIndex')::int, -1) <= ${chunkIndex}`,
        sql`(${agent_configs.runtime_state}->'sync_run'->'chunkIndex' IS NULL OR (${agent_configs.runtime_state}->'sync_run'->>'chunkIndex')::int <= ${chunkIndex})`
      )
    )
    .returning({ id: agent_configs.id });
  return { cleared: rows.length > 0 };
}

export async function advanceOwnerSyncFreshness(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number
): Promise<{ advanced: boolean }> {
  const rows = await db
    .update(agent_configs)
    .set({
      runtime_state: sql`jsonb_set(
        COALESCE(${agent_configs.runtime_state}, '{}'::jsonb) - 'sync_run',
        '{last_synced_at}',
        to_jsonb(now()),
        true
      ) || jsonb_build_object('last_completed_run_id', ${runId}::text)`,
    })
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        ownerFilter(owner),
        sql`${agent_configs.runtime_state}->'sync_run'->>'runId' = ${runId}`,
        sql`${agent_configs.runtime_state}->'sync_lease'->>'runId' = ${runId}`,
        sql`COALESCE((${agent_configs.runtime_state}->'sync_lease'->>'chunkIndex')::int, -1) <= ${chunkIndex}`,
        sql`(${agent_configs.runtime_state}->'sync_run'->'chunkIndex' IS NULL OR (${agent_configs.runtime_state}->'sync_run'->>'chunkIndex')::int <= ${chunkIndex})`
      )
    )
    .returning({ id: agent_configs.id });
  return { advanced: rows.length > 0 };
}

/** One read + classification for a lease-guarded mutation that matched zero rows. */
async function classifyOwnerMutationMiss(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number
): Promise<SyncLeaseReadOutcome | null> {
  const runtimeState = await selectOwnerRuntimeState(db, owner);
  return runtimeState ? classifySyncLeaseRead(runtimeState, runId, chunkIndex) : null;
}

/** Lease release reasons emitted by owner-scoped terminal returns. */
type OwnerLeaseReleaseReason = 'completed' | 'incomplete' | 'no_progress' | 'abandoned';

/**
 * Releases the owner lease and logs the outcome. A zero-row release is logged
 * and returned; a database error propagates so the bounded queue retry runs and
 * the lease does not stay held until the TTL expires.
 */
async function releaseOwnerSyncLeaseLogged(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number,
  reason: OwnerLeaseReleaseReason
): Promise<void> {
  const released = await releaseOwnerSyncLease(db, owner, runId, chunkIndex);
  if (released.released) {
    console.info('Security sync lease released', { runId, chunkIndex, reason });
  } else {
    console.info('Security sync lease release rejected', { runId, holderRunId: null, reason });
  }
}

/**
 * The single decision for a lease-guarded mutation (write, clear, or freshness
 * update) that matched zero rows: what to return and whether the owner lease
 * must be released. A newer chunk of this same run never releases. A superseded
 * or vanished lease releases only where the caller owns the foreign-release
 * decision. A completed run always releases and returns the empty result.
 */
function reactToOwnerMutationMiss(
  miss: SyncLeaseReadOutcome | null,
  base: SyncResult,
  options: { releaseOnSuperseded: boolean }
): { result: SyncResult; release: boolean } {
  if (miss?.kind === 'stale_chunk') {
    return {
      result: { ...base, staleChunk: true, exhaustedBudget: false, holderRunId: miss.holderRunId },
      release: false,
    };
  }
  if (miss?.kind === 'completed') {
    return { result: createEmptySyncResult(), release: true };
  }
  return {
    result: { ...base, checkpointRejected: true, exhaustedBudget: false },
    release: options.releaseOnSuperseded,
  };
}

/**
 * Fenced clear then release for an owner-scoped terminal return. The clear is
 * best-effort so a failed clear does not mask the real sync result. A zero-row
 * clear is classified against the live runtime state: a newer chunk of this run
 * owns the command (`staleChunk`, no release), a different run supersedes it
 * (`checkpointRejected`, release), or this run already completed (release and
 * return the completed result). Returns an overriding result on those
 * classifications, or null to return the caller's own result. Release errors
 * propagate.
 */
async function teardownOwnerLease(
  db: WorkerDb,
  owner: SecurityReviewOwner,
  runId: string,
  chunkIndex: number,
  reason: 'incomplete' | 'abandoned'
): Promise<SyncResult | null> {
  let cleared: boolean;
  try {
    cleared = (await clearSyncRunProgress(db, owner, runId, chunkIndex)).cleared;
  } catch (error) {
    console.error('Failed to clear Security sync run progress', {
      runId,
      chunkIndex,
      reason,
      error_type: error instanceof Error ? error.name : 'UnknownError',
    });
    await releaseOwnerSyncLeaseLogged(db, owner, runId, chunkIndex, reason);
    return null;
  }

  if (cleared) {
    await releaseOwnerSyncLeaseLogged(db, owner, runId, chunkIndex, reason);
    return null;
  }

  const miss = await classifyOwnerMutationMiss(db, owner, runId, chunkIndex);
  if (miss?.kind === 'stale_chunk') {
    console.info('Security sync checkpoint clear rejected', {
      runId,
      chunkIndex,
      reason: 'stale_chunk',
    });
  } else if (miss?.kind !== 'completed') {
    console.info('Security sync checkpoint clear rejected', {
      runId,
      chunkIndex,
      reason: 'superseded',
    });
  }
  const reaction = reactToOwnerMutationMiss(miss, createEmptySyncResult(), {
    releaseOnSuperseded: true,
  });
  if (reaction.release) {
    await releaseOwnerSyncLeaseLogged(db, owner, runId, chunkIndex, reason);
  }
  return reaction.result;
}

function createAuthInvalidSyncResult(repositories: string[]): SyncResult {
  return {
    ...createEmptySyncResult(),
    authInvalid: repositories.length,
    authInvalidRepos: [...repositories],
    reauthRequired: true,
  };
}

function ownerFilter(owner: SecurityReviewOwner) {
  if (isOrgSecurityOwner(owner)) {
    return eq(agent_configs.owned_by_organization_id, owner.organizationId);
  }
  return eq(agent_configs.owned_by_user_id, owner.userId);
}

function integrationOwnerFilter(owner: SecurityReviewOwner) {
  if (isOrgSecurityOwner(owner)) {
    return eq(platform_integrations.owned_by_organization_id, owner.organizationId);
  }
  return eq(platform_integrations.owned_by_user_id, owner.userId);
}

/**
 * The connection role an eligible sync may act on. An organization resolves the
 * shared workflow connection definition, so the same installation its Security
 * Agent entry gate reports is the one this sync reads. A personal association
 * keeps its stored role.
 */
function connectionRoleFilter(owner: SecurityReviewOwner) {
  return isOrgSecurityOwner(owner)
    ? organizationWorkflowGitHubConnectionSql()
    : eq(platform_integrations.github_connection_role, 'workflow');
}

function eligibleSecuritySyncIntegration(owner: SecurityReviewOwner) {
  return and(
    integrationOwnerFilter(owner),
    eq(platform_integrations.platform, 'github'),
    connectionRoleFilter(owner),
    eq(platform_integrations.integration_type, 'app'),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.suspended_at),
    isNull(platform_integrations.github_disconnected_at),
    isNotNull(platform_integrations.platform_installation_id),
    canonicalOrLegacyGitHubInstallationSql(),
    hasSecurityReviewPermissionSql(
      sql`COALESCE(${github_app_installations.permissions}, ${platform_integrations.permissions})`
    ),
    sql`EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories}, '[]'::jsonb)) AS repository
      WHERE jsonb_typeof(repository->'id') = 'number'
        AND jsonb_typeof(repository->'full_name') = 'string'
        AND repository->>'full_name' <> ''
    )`
  );
}

function analysisOwnerStateFilter(owner: SecurityReviewOwner) {
  if (isOrgSecurityOwner(owner)) {
    return eq(security_analysis_owner_state.owned_by_organization_id, owner.organizationId);
  }
  return eq(security_analysis_owner_state.owned_by_user_id, owner.userId);
}

/** The alert's fixed fields differ from the older ID-less row that holds its name and number. */
class LegacyFindingMismatchError extends Error {
  readonly error_code = 'LEGACY_FINDING_MISMATCH';
  readonly reason = 'legacy_finding_mismatch';

  constructor() {
    super('Older finding without a repository ID does not match this alert');
    this.name = 'LegacyFindingMismatchError';
  }
}

/** A renamed repository's alert is held by a row that cannot be merged safely. */
class FindingRenameConflictError extends Error {
  readonly error_code = 'FINDING_RENAME_CONFLICT';
  readonly reason = 'legacy_finding_conflict';

  constructor() {
    super('Renamed repository conflicts with an older finding');
    this.name = 'FindingRenameConflictError';
  }
}

function findingRepositoryConflictTarget(owner: SecurityReviewOwner) {
  const ownerColumn = isOrgSecurityOwner(owner)
    ? security_findings.owned_by_organization_id
    : security_findings.owned_by_user_id;
  return sql`(${sql.identifier(ownerColumn.name)}, ${sql.identifier(security_findings.provider_repository_id.name)}, ${sql.identifier(security_findings.source.name)}, ${sql.identifier(security_findings.source_id.name)}) WHERE ${sql.identifier(ownerColumn.name)} IS NOT NULL AND ${sql.identifier(security_findings.provider_repository_id.name)} IS NOT NULL`;
}

type EnabledOwnerConfig = {
  owner: SecurityReviewOwner;
  configId: string;
  configRevision: number;
  selectedRepositoryIds: number[] | undefined;
  platformIntegrationId: string;
  installationId: string;
  repositories: string[];
  repoNameToId: Map<string, number>;
  slaConfig: SecurityAgentConfig;
  notificationPolicy: SecurityNotificationPolicy | null;
  autoAnalysisEnabledAt: string | null;
  authInvalidAt: string | null;
  githubAppType: 'standard' | 'lite';
  /** Number of selected_repository_ids that are no longer accessible via the installation.
   *  Non-zero means the app lost access to a configured repo — freshness must not advance. */
  missingSelectedRepoCount: number;
};

export async function getOwnerConfig(
  db: WorkerDb,
  owner: SecurityReviewOwner
): Promise<
  | EnabledOwnerConfig
  | { unavailable: typeof SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_TOKEN_UNAVAILABLE }
  | null
> {
  // Get agent config
  const configs = await db
    .select({
      id: agent_configs.id,
      config: agent_configs.config,
      revision: agent_configs.config_revision,
    })
    .from(agent_configs)
    .where(
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        eq(agent_configs.is_enabled, true),
        ownerFilter(owner)
      )
    )
    .limit(1);

  if (configs.length === 0) return null;
  const agentConfig = configs[0];

  const integrations = await db
    .select({
      id: platform_integrations.id,
      platform_installation_id: platform_integrations.platform_installation_id,
      permissions: sql<IntegrationPermissions | null>`COALESCE(${github_app_installations.permissions}, ${platform_integrations.permissions})`,
      repositories: sql<
        PlatformRepository[] | null
      >`COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories})`,
      authInvalidAt: platform_integrations.auth_invalid_at,
      githubAppType: platform_integrations.github_app_type,
    })
    .from(platform_integrations)
    .leftJoin(
      github_app_installations,
      eq(platform_integrations.github_installation_id, github_app_installations.id)
    )
    .where(eligibleSecuritySyncIntegration(owner))
    .orderBy(
      desc(organizationWorkflowGitHubPreferenceSql()),
      asc(platform_integrations.created_at),
      asc(platform_integrations.id)
    )
    .limit(1);

  if (integrations.length === 0) {
    return { unavailable: SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_TOKEN_UNAVAILABLE };
  }
  const integration = integrations[0];

  if (!integration.platform_installation_id) {
    return { unavailable: SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_TOKEN_UNAVAILABLE };
  }

  const perms = integration.permissions;
  if (!perms || !hasSecurityReviewPermission(perms)) {
    console.warn(`Integration ${integration.id} missing vulnerability_alerts permission, skipping`);
    return { unavailable: SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_TOKEN_UNAVAILABLE };
  }

  // Filter repositories
  const allRepos = (integration.repositories ?? []).filter(
    (repository): repository is PlatformRepository =>
      typeof repository.id === 'number' &&
      typeof repository.full_name === 'string' &&
      repository.full_name.length > 0
  );
  if (allRepos.length === 0) {
    return { unavailable: SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_TOKEN_UNAVAILABLE };
  }

  const repoNameToId = new Map(allRepos.map(r => [r.full_name, r.id]));

  const parsed = SecurityAgentConfigSchema.partial().safeParse(agentConfig.config);
  if (!parsed.success) {
    console.warn('Invalid security agent config, skipping owner', { error: parsed.error.message });
    return null;
  }
  const securityConfig = parsed.data;
  let selectedRepos: string[];
  let missingSelectedRepoCount = 0;
  if (securityConfig.repository_selection_mode === 'selected') {
    const selectedIds = new Set(securityConfig.selected_repository_ids ?? []);
    if (selectedIds.size > 0) {
      const accessibleIds = new Set(allRepos.map(r => r.id));
      selectedRepos = allRepos.filter(r => selectedIds.has(r.id)).map(r => r.full_name);
      missingSelectedRepoCount = [...selectedIds].filter(id => !accessibleIds.has(id)).length;
    } else {
      // Mode is 'selected' but no repos are configured — don't fall through to 'all'
      selectedRepos = [];
    }
  } else {
    selectedRepos = allRepos.map(r => r.full_name);
  }

  if (selectedRepos.length === 0 && missingSelectedRepoCount === 0) return null;

  if (missingSelectedRepoCount > 0) {
    console.warn(`${missingSelectedRepoCount} selected repo(s) no longer accessible for owner`, {
      owner,
    });
  }

  const parsedNotificationPolicy = SecurityNotificationPolicySchema.safeParse(
    agentConfig.config ?? {}
  );
  const notificationPolicy = parsedNotificationPolicy.success
    ? parsedNotificationPolicy.data
    : null;
  if (!parsedNotificationPolicy.success) {
    console.warn('Invalid security notification policy, skipping owner notification admission', {
      ownerType: isOrgSecurityOwner(owner) ? 'org' : 'user',
      error: parsedNotificationPolicy.error.message,
    });
  }

  const ownerStates = await db
    .select({ autoAnalysisEnabledAt: security_analysis_owner_state.auto_analysis_enabled_at })
    .from(security_analysis_owner_state)
    .where(analysisOwnerStateFilter(owner))
    .limit(1);

  return {
    owner,
    configId: agentConfig.id,
    configRevision: agentConfig.revision,
    selectedRepositoryIds:
      securityConfig.repository_selection_mode === 'selected'
        ? securityConfig.selected_repository_ids
        : undefined,
    platformIntegrationId: integration.id,
    installationId: integration.platform_installation_id,
    repositories: selectedRepos,
    repoNameToId,
    slaConfig: { ...DEFAULT_SECURITY_AGENT_CONFIG, ...securityConfig },
    notificationPolicy,
    autoAnalysisEnabledAt: ownerStates[0]?.autoAnalysisEnabledAt ?? null,
    authInvalidAt: integration.authInvalidAt,
    githubAppType: integration.githubAppType ?? 'standard',
    missingSelectedRepoCount,
  };
}

function isRecentTimestamp(value: string | null | undefined, windowMs: number): boolean {
  if (!value) return false;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) && Date.now() - timestamp < windowMs;
}

/**
 * GitHub answered the installation-token mint with "installation not found" while the stored
 * association is active. GitHub is then the only source that knows the installation is gone:
 * another mint cannot succeed, and the owner has to reconnect the App.
 *
 * Both identifying properties survive the service-binding call because both Workers enable
 * `enhanced_error_serialization`; the class name is checked first so another error that happens
 * to carry a status is never read as this one.
 */
function isGitHubInstallationGoneTokenError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'GitHubTokenGenerationError') return false;
  const failure = error as { status?: unknown; reason?: unknown };
  return failure.status === 404 || failure.reason === 'no_installation_found';
}

/**
 * The reason recorded with `auth_invalid_at`; the web surfaces the marker as a request to
 * reconnect, so this value is diagnostics and never user copy.
 */
type IntegrationAuthInvalidReason = 'github_dependabot_401' | 'github_installation_not_found';

async function markIntegrationAuthInvalid(
  db: WorkerDb,
  platformIntegrationId: string,
  reason: IntegrationAuthInvalidReason
): Promise<void> {
  try {
    const now = new Date().toISOString();
    await db.transaction(async tx => {
      const affected = await tx
        .update(platform_integrations)
        .set({
          auth_invalid_at: now,
          auth_invalid_reason: reason,
          updated_at: now,
        })
        .where(
          and(
            eq(platform_integrations.id, platformIntegrationId),
            sql`(${platform_integrations.auth_invalid_at} IS NULL OR ${platform_integrations.auth_invalid_at} < now() - ${AUTH_INVALID_WRITE_THROTTLE_MS} * interval '1 millisecond')`
          )
        )
        .returning({ id: platform_integrations.id });
      await fenceInstallationWorkGrants(
        tx,
        affected.map(row => row.id)
      );
    });
  } catch (error) {
    console.error('Failed to mark GitHub integration auth invalid', {
      error_code: 'AUTH_INVALID_MARK_FAILED',
      ...errorClass(error),
      platformIntegrationId,
    });
  }
}

async function clearIntegrationAuthInvalid(
  db: WorkerDb,
  platformIntegrationId: string
): Promise<void> {
  try {
    const now = new Date().toISOString();
    await db
      .update(platform_integrations)
      .set({
        auth_invalid_at: null,
        auth_invalid_reason: null,
        updated_at: now,
      })
      .where(
        and(
          eq(platform_integrations.id, platformIntegrationId),
          isNotNull(platform_integrations.auth_invalid_at)
        )
      );
  } catch (error) {
    console.error('Failed to clear GitHub integration auth invalid state', {
      error: error instanceof Error ? error.message : String(error),
      platformIntegrationId,
    });
  }
}

function isRetryableGitHubRateLimit403(response: Response, body: string): boolean {
  const remaining = response.headers.get('x-ratelimit-remaining')?.trim();
  if (remaining && Number(remaining) <= 0) return true;
  const retryAfter = response.headers.get('retry-after')?.trim();
  if (retryAfter) return true;
  return isGitHubRateLimitPhrase(body);
}

export type FetchDependabotAlertsOptions = {
  deadlineAt?: number;
  maxPages?: number;
  maxAlerts?: number;
  startUrl?: string;
  initialPagesFetched?: number;
  initialAlertsCount?: number;
  alreadyProcessedSourceIds?: ReadonlySet<string>;
};

/**
 * Fetch alerts through GitHub's repository-ID route. GitHub resolves the immutable ID
 * (not the mutable name) under the installation token, so every returned alert belongs
 * to `repositoryId`; GitHub's own pagination links use this same route.
 */
export async function fetchAllDependabotAlerts(
  token: string,
  repositoryId: number,
  githubFetch: typeof fetch = fetch,
  options?: FetchDependabotAlertsOptions
): Promise<FetchAlertsResult> {
  const deadlineAt = options?.deadlineAt;
  const maxPages = options?.maxPages ?? MAX_DEPENDABOT_ALERT_PAGES;
  const maxAlerts = options?.maxAlerts ?? MAX_DEPENDABOT_ALERTS_PER_REPO;
  const allAlerts: DependabotAlertRaw[] = [];
  const routePrefix = `https://api.github.com/repositories/${repositoryId}/dependabot/alerts?`;
  if (options?.startUrl !== undefined && !options.startUrl.startsWith(routePrefix)) {
    throw new Error(`GitHub pagination start URL left repository ${repositoryId}`);
  }
  const visitedUrls = new Set<string>();
  let url: string | null = options?.startUrl ?? `${routePrefix}per_page=100`;
  let pagesFetched = options?.initialPagesFetched ?? 0;
  let pagesFetchedThisCall = 0;
  const initialAlertsCount = options?.initialAlertsCount ?? 0;
  const seenAlertIds = new Set<string>(options?.alreadyProcessedSourceIds ?? []);

  while (url) {
    if (pagesFetchedThisCall > 0 && deadlineAt !== undefined && Date.now() >= deadlineAt) {
      return {
        status: 'budget_exhausted',
        alerts: allAlerts,
        nextPageUrl: url,
        pagesFetched,
      };
    }
    if (visitedUrls.has(url)) {
      throw new Error(`GitHub pagination cycle detected for repository ${repositoryId}`);
    }
    if (pagesFetched >= maxPages) {
      return {
        status: 'alert_limit_exceeded',
        fetchedPages: pagesFetched,
        fetchedAlerts: initialAlertsCount + allAlerts.length,
      };
    }
    visitedUrls.add(url);
    pagesFetched += 1;
    pagesFetchedThisCall += 1;

    const response = await githubFetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cloudflare-security-sync',
      },
    });

    if (response.status === 401) {
      return { status: 'auth_invalid' };
    }

    if (response.status === 404) {
      return { status: 'repo_not_found' };
    }

    // 451 "Unavailable for Legal Reasons" — repo is blocked, won't recover.
    if (response.status === 451) {
      return { status: 'access_blocked' };
    }

    if (!response.ok) {
      const body = await response.text();
      const refusal = body.toLowerCase();

      if (
        (response.status === 403 || response.status === 422) &&
        refusal.includes('repository access blocked')
      ) {
        return { status: 'access_blocked' };
      }

      if (
        (response.status === 403 || response.status === 422) &&
        (refusal.includes('dependabot alerts are disabled') ||
          refusal.includes('dependabot alerts are not available') ||
          refusal.includes('archived repositories') ||
          refusal.includes('archived repository'))
      ) {
        return {
          status: 'alerts_disabled',
          httpStatus: response.status,
          reason: classifyAlertsDisabledBody(body),
        };
      }

      if (response.status === 403 && !isRetryableGitHubRateLimit403(response, body)) {
        return { status: 'permission_denied', httpStatus: 403 };
      }

      throw new GitHubApiError(response.status, 'fetch_dependabot_alerts', repositoryId);
    }

    const json: unknown = await response.json();
    const data = z.array(dependabotAlertRawSchema).parse(json);
    for (const alert of data) {
      seenAlertIds.add(String(alert.number));
    }
    const effectiveAlertCount =
      options?.alreadyProcessedSourceIds !== undefined
        ? seenAlertIds.size
        : initialAlertsCount + allAlerts.length + data.length;
    if (effectiveAlertCount > maxAlerts) {
      return {
        status: 'alert_limit_exceeded',
        fetchedPages: pagesFetched,
        fetchedAlerts: effectiveAlertCount,
      };
    }
    allAlerts.push(...data);

    // Follow pagination via Link header
    const linkHeader = response.headers.get('link');
    url = parseLinkNext(linkHeader);
    if (url !== null && !url.startsWith(routePrefix)) {
      throw new Error(`GitHub pagination left repository ${repositoryId}`);
    }
    if (url !== null && pagesFetched >= maxPages) {
      return {
        status: 'alert_limit_exceeded',
        fetchedPages: pagesFetched,
        fetchedAlerts:
          options?.alreadyProcessedSourceIds !== undefined
            ? seenAlertIds.size
            : initialAlertsCount + allAlerts.length,
      };
    }

    // Check rate limit
    const remaining = response.headers.get('x-ratelimit-remaining');
    if (remaining !== null && Number(remaining) < 100) {
      console.warn(
        `GitHub API rate limit low: ${remaining} remaining for repository ${repositoryId}`
      );
    }
  }

  return { status: 'success', alerts: allAlerts };
}

function parseLinkNext(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
  return match ? match[1] : null;
}

function parseDependabotAlert(alert: DependabotAlertRaw): ParsedSecurityFinding {
  const status = mapDependabotAlertStateToFindingStatus(alert.state);

  return {
    source: SecurityFindingSource.DEPENDABOT,
    source_id: alert.number.toString(),
    severity: alert.security_advisory.severity,
    ghsa_id: alert.security_advisory.ghsa_id,
    cve_id: alert.security_advisory.cve_id,
    package_name: alert.dependency.package.name,
    package_ecosystem: alert.dependency.package.ecosystem,
    vulnerable_version_range: alert.security_vulnerability.vulnerable_version_range,
    patched_version: alert.security_vulnerability.first_patched_version?.identifier ?? null,
    manifest_path: alert.dependency.manifest_path,
    title: alert.security_advisory.summary,
    description: alert.security_advisory.description,
    status,
    ignored_reason:
      status === SecurityFindingStatus.IGNORED ? (alert.dismissed_reason ?? null) : null,
    ignored_by:
      status === SecurityFindingStatus.IGNORED ? (alert.dismissed_by?.login ?? null) : null,
    fixed_at: alert.fixed_at,
    dependabot_html_url: alert.html_url,
    first_detected_at: alert.created_at,
    raw_data: alert,
    cwe_ids: alert.security_advisory.cwes?.map(cwe => cwe.cwe_id) ?? null,
    cvss_score: alert.security_advisory.cvss?.score ?? null,
    dependency_scope: alert.dependency.scope ?? null,
  };
}

function calculateSlaDueAt(firstDetectedAt: string, slaDays: number): string {
  const date = new Date(firstDetectedAt);
  date.setDate(date.getDate() + slaDays);
  return date.toISOString();
}

function eligibleRepositoryInputSql(params: {
  owner: SecurityReviewOwner;
  platformIntegrationId: string;
  repoFullName: string;
  providerRepositoryId: string;
}) {
  return sql`
      SELECT 1
      FROM ${platform_integrations}
      LEFT JOIN ${github_app_installations}
        ON ${platform_integrations.github_installation_id} = ${github_app_installations.id}
      WHERE ${platform_integrations.id} = ${params.platformIntegrationId}
        AND ${eligibleSecuritySyncIntegration(params.owner)}
        AND EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories}, '[]'::jsonb)) AS repository
          WHERE lower(repository->>'full_name') = lower(${params.repoFullName})
            AND jsonb_typeof(repository->'id') = 'number'
            AND (repository->>'id') = ${params.providerRepositoryId}
        )`;
}

/**
 * Propagates a repository rename across all non-conflicting findings that already carry the
 * immutable `provider_repository_id`, including closed/withdrawn rows and rows not yet reached
 * before a chunk budget pause. Any row whose target `(owner, repoFullName, source, source_id)` is
 * already occupied by another finding (for example an unadopted legacy row) is left untouched;
 * alerts returned by the current fetch are then reconciled (or reported as conflicts) by
 * `upsertSecurityFinding`, while omitted closed rows stay untouched without fresh GitHub proof.
 */
async function renameFindingsForRepository(
  db: Pick<WorkerDb, 'execute'>,
  params: {
    owner: SecurityReviewOwner;
    platformIntegrationId: string;
    repoFullName: string;
    repositoryId: number;
  }
): Promise<number> {
  const providerRepositoryId = String(params.repositoryId);
  const eligibleInput = eligibleRepositoryInputSql({
    owner: params.owner,
    platformIntegrationId: params.platformIntegrationId,
    repoFullName: params.repoFullName,
    providerRepositoryId,
  });

  const result = await db.execute<{ id: string }>(sql`
    UPDATE ${security_findings}
    SET
      ${sql.identifier(security_findings.repo_full_name.name)} = ${params.repoFullName},
      ${sql.identifier(security_findings.dependabot_html_url.name)} = CASE
        WHEN ${security_findings.dependabot_html_url} IS NOT NULL
        THEN 'https://github.com/' || ${params.repoFullName} || '/security/dependabot/' || ${security_findings.source_id}
        ELSE NULL
      END,
      ${sql.identifier(security_findings.platform_integration_id.name)} = ${params.platformIntegrationId},
      ${sql.identifier(security_findings.updated_at.name)} = now()
    WHERE ${findingOwnerPredicate(params.owner)}
      AND ${security_findings.source} = ${SecurityFindingSource.DEPENDABOT}
      AND ${security_findings.provider_repository_id} = ${providerRepositoryId}
      AND ${security_findings.repo_full_name} <> ${params.repoFullName}
      AND EXISTS (${eligibleInput})
      AND NOT EXISTS (
        SELECT 1
        FROM ${security_findings} AS holder
        WHERE holder.repo_full_name = ${params.repoFullName}
          AND holder.source = ${security_findings.source}
          AND holder.source_id = ${security_findings.source_id}
          AND holder.owned_by_user_id IS NOT DISTINCT FROM ${security_findings.owned_by_user_id}
          AND holder.owned_by_organization_id IS NOT DISTINCT FROM ${security_findings.owned_by_organization_id}
          AND holder.id <> ${security_findings.id}
      )
    RETURNING ${security_findings.id} AS id
  `);

  return result.rows.length;
}

type ProbeDependabotAlertResult =
  | { status: 'withdrawn' }
  | { status: 'present_or_unknown'; httpStatus: number }
  | { status: 'stop'; httpStatus: number | null };

async function probeDependabotAlertStatus(
  token: string,
  repositoryId: number,
  alertNumber: number,
  githubFetch: typeof fetch = fetch
): Promise<ProbeDependabotAlertResult> {
  try {
    const response = await githubFetch(
      `https://api.github.com/repositories/${repositoryId}/dependabot/alerts/${alertNumber}`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'cloudflare-security-sync',
        },
      }
    );

    const status = response.status;
    // Fire-and-forget: awaiting cancel on a streamed body can stall in some runtimes
    // (mirrors discardBody in packages/github-egress-client/src/client.ts).
    void response.body?.cancel().catch(() => undefined);

    if (status === 410) {
      return { status: 'withdrawn' };
    }
    if (status === 401 || status === 403 || status === 429 || status >= 500) {
      return { status: 'stop', httpStatus: status };
    }
    return { status: 'present_or_unknown', httpStatus: status };
  } catch {
    return { status: 'stop', httpStatus: null };
  }
}

/**
 * After a complete, error-free repo sync, checks local open findings that carry this repository's
 * immutable `provider_repository_id` but were omitted from GitHub's full alert listing. Only
 * findings for which GitHub explicitly returns HTTP 410 Gone on the single-alert route are closed
 * locally as withdrawn; findings without a verified `provider_repository_id` are never touched.
 */
async function reconcileWithdrawnDependabotAlerts(
  db: WorkerDb,
  params: {
    token: string;
    owner: SecurityReviewOwner;
    runId: string;
    platformIntegrationId: string;
    repoFullName: string;
    repositoryId: number;
    fetchedSourceIds: ReadonlySet<string>;
    githubFetch?: typeof fetch;
    deadlineAt?: number;
  }
): Promise<number> {
  const providerRepositoryId = String(params.repositoryId);
  const openRowSchema = z.object({
    id: z.string().uuid(),
    source: z.string(),
    source_id: z.string(),
    repo_full_name: z.string(),
    title: z.string(),
    severity: z.string(),
    status: z.string(),
    package_name: z.string().nullable(),
    package_ecosystem: z.string().nullable(),
    manifest_path: z.string().nullable(),
    patched_version: z.string().nullable(),
    ghsa_id: z.string().nullable(),
    cve_id: z.string().nullable(),
    cwe_ids: z.array(z.string()).nullable(),
    cvss_score: z.union([z.string(), z.number()]).nullable(),
    dependabot_html_url: z.string().nullable(),
    first_detected_at: z.union([z.string(), z.date()]),
    fixed_at: z.union([z.string(), z.date()]).nullable(),
    sla_due_at: z.union([z.string(), z.date()]).nullable(),
    session_id: z.string().nullable(),
    owned_by_user_id: z.string().nullable(),
    owned_by_organization_id: z.string().nullable(),
  });
  const openRowsResult = await db.execute<Record<string, unknown>>(sql`
    SELECT
      ${security_findings.id} AS id,
      ${security_findings.source} AS source,
      ${security_findings.source_id} AS source_id,
      ${security_findings.repo_full_name} AS repo_full_name,
      ${security_findings.title} AS title,
      ${security_findings.severity} AS severity,
      ${security_findings.status} AS status,
      ${security_findings.package_name} AS package_name,
      ${security_findings.package_ecosystem} AS package_ecosystem,
      ${security_findings.manifest_path} AS manifest_path,
      ${security_findings.patched_version} AS patched_version,
      ${security_findings.ghsa_id} AS ghsa_id,
      ${security_findings.cve_id} AS cve_id,
      ${security_findings.cwe_ids} AS cwe_ids,
      ${security_findings.cvss_score} AS cvss_score,
      ${security_findings.dependabot_html_url} AS dependabot_html_url,
      ${security_findings.first_detected_at} AS first_detected_at,
      ${security_findings.fixed_at} AS fixed_at,
      ${security_findings.sla_due_at} AS sla_due_at,
      ${security_findings.session_id} AS session_id,
      ${security_findings.owned_by_user_id} AS owned_by_user_id,
      ${security_findings.owned_by_organization_id} AS owned_by_organization_id
    FROM ${security_findings}
    WHERE ${findingOwnerPredicate(params.owner)}
      AND ${security_findings.source} = ${SecurityFindingSource.DEPENDABOT}
      AND ${security_findings.provider_repository_id} = ${providerRepositoryId}
      AND ${security_findings.status} = ${SecurityFindingStatus.OPEN}
    ORDER BY ${security_findings.last_synced_at} DESC NULLS LAST, ${security_findings.id} ASC
  `);

  const openRows = openRowsResult.rows.map(row => openRowSchema.parse(row));
  const missingRows = openRows.filter(row => !params.fetchedSourceIds.has(row.source_id));
  if (missingRows.length === 0) return 0;

  if (missingRows.length > MAX_WITHDRAWN_ALERT_PROBES_PER_REPO) {
    console.info('Withdrawn Dependabot alert reconciliation reached per-repo probe cap', {
      runId: params.runId,
      repo_ref: redactedRepoRef(params.repoFullName),
      probeCap: MAX_WITHDRAWN_ALERT_PROBES_PER_REPO,
      missingCount: missingRows.length,
    });
  }

  const eligibleInput = eligibleRepositoryInputSql({
    owner: params.owner,
    platformIntegrationId: params.platformIntegrationId,
    repoFullName: params.repoFullName,
    providerRepositoryId,
  });
  const auditOwner = toSecurityFindingAuditOwner(params.owner);
  const keyOwnerPart = securityFindingAuditOwnerKeyPart(params.owner);
  let closedCount = 0;

  for (const candidate of missingRows.slice(0, MAX_WITHDRAWN_ALERT_PROBES_PER_REPO)) {
    if (params.deadlineAt !== undefined && Date.now() >= params.deadlineAt) {
      break;
    }
    const alertNumber = Number(candidate.source_id);
    if (!Number.isInteger(alertNumber) || alertNumber <= 0) {
      continue;
    }

    const probe = await probeDependabotAlertStatus(
      params.token,
      params.repositoryId,
      alertNumber,
      params.githubFetch
    );
    if (probe.status === 'stop') {
      console.warn('Stopping withdrawn Dependabot alert reconciliation after GitHub error', {
        runId: params.runId,
        repo_ref: redactedRepoRef(params.repoFullName),
        httpStatus: probe.httpStatus,
      });
      break;
    }
    if (probe.status !== 'withdrawn') {
      continue;
    }

    const occurredAt = new Date().toISOString();
    const closed = await db.transaction(async tx => {
      const updated = await tx.execute<{ id: string }>(sql`
        UPDATE ${security_findings}
        SET
          ${sql.identifier(security_findings.status.name)} = ${SecurityFindingStatus.IGNORED},
          ${sql.identifier(security_findings.ignored_reason.name)} = ${DEPENDABOT_WITHDRAWN_REASON},
          ${sql.identifier(security_findings.ignored_by.name)} = ${DEPENDABOT_WITHDRAWN_IGNORED_BY},
          ${sql.identifier(security_findings.platform_integration_id.name)} = ${params.platformIntegrationId},
          ${sql.identifier(security_findings.last_synced_at.name)} = ${occurredAt},
          ${sql.identifier(security_findings.updated_at.name)} = ${occurredAt}
        WHERE ${security_findings.id} = ${candidate.id}
          AND ${findingOwnerPredicate(params.owner)}
          AND ${security_findings.source} = ${SecurityFindingSource.DEPENDABOT}
          AND ${security_findings.provider_repository_id} = ${providerRepositoryId}
          AND ${security_findings.status} = ${SecurityFindingStatus.OPEN}
          AND EXISTS (${eligibleInput})
        RETURNING ${security_findings.id} AS id
      `);
      if (updated.rows.length === 0) return false;

      await insertSecurityFindingAuditEvent(tx, {
        owner: auditOwner,
        finding: {
          ...candidate,
          repo_full_name: params.repoFullName,
          status: SecurityFindingStatus.IGNORED,
        },
        actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
        action: SecurityAuditLogAction.FindingStatusChange,
        occurredAt,
        eventKey: deriveSecurityFindingAuditEventKey([
          keyOwnerPart,
          candidate.id,
          SecurityAuditLogAction.FindingStatusChange,
          'withdrawn',
          params.runId,
        ]),
        sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
        beforeState: { status: SecurityFindingStatus.OPEN },
        afterState: {
          status: SecurityFindingStatus.IGNORED,
          reason_code: DEPENDABOT_WITHDRAWN_REASON,
        },
        metadata: {
          run_id: params.runId,
          repo_full_name: params.repoFullName,
          source_alert_number: candidate.source_id,
          reason: 'github_alert_withdrawn',
          http_status: 410,
        },
      });

      await tx
        .delete(security_analysis_queue)
        .where(
          and(
            eq(security_analysis_queue.finding_id, candidate.id),
            inArray(security_analysis_queue.queue_status, ['queued', 'pending'])
          )
        );
      await tx
        .update(security_findings)
        .set({ analysis_status: null, updated_at: occurredAt })
        .where(
          and(
            eq(security_findings.id, candidate.id),
            eq(security_findings.analysis_status, 'pending')
          )
        );

      return true;
    });

    if (closed) closedCount++;
  }

  return closedCount;
}

const deletedLegacyFindingSchema = z.object({
  id: z.string(),
  owned_by_user_id: z.string().nullable(),
  owned_by_organization_id: z.string().nullable(),
  source: z.string(),
  source_id: z.string(),
  repo_full_name: z.string(),
  title: z.string(),
  severity: z.string(),
  status: z.string(),
  first_detected_at: z.union([z.string(), z.date()]),
  fixed_at: z.union([z.string(), z.date()]).nullable(),
  sla_due_at: z.union([z.string(), z.date()]).nullable(),
  package_name: z.string().nullable().optional(),
  package_ecosystem: z.string().nullable().optional(),
  manifest_path: z.string().nullable().optional(),
  patched_version: z.string().nullable().optional(),
  ghsa_id: z.string().nullable().optional(),
  cve_id: z.string().nullable().optional(),
  cwe_ids: z.array(z.string()).nullable().optional(),
  cvss_score: z.union([z.string(), z.number()]).nullable().optional(),
  dependabot_html_url: z.string().nullable().optional(),
  session_id: z.string().nullable().optional(),
});

/**
 * Reconciles a proven finding whose repository rename is blocked by an unadopted legacy row
 * holding the target `(owner, repo_full_name, source, source_id)`. The legacy row is merged into
 * the proven row only when its fixed alert fields match the observation and no child FK row would
 * collide; otherwise it is left untouched for the typed rename-conflict path. Runs inside the
 * caller's transaction and locks both rows, so repeated syncs reconcile idempotently.
 */
async function reconcileRenamedLegacyFinding(
  db: Pick<WorkerDb, 'execute'> & SecurityFindingAuditWriterDb,
  params: {
    finding: ParsedSecurityFinding;
    owner: SecurityReviewOwner;
    platformIntegrationId: string;
    repoFullName: string;
    repositoryId: number;
  }
): Promise<void> {
  const { finding, owner, platformIntegrationId, repoFullName, repositoryId } = params;
  const providerRepositoryId = String(repositoryId);
  const observed = sql`${JSON.stringify(finding.raw_data)}::jsonb`;
  const ownerColumnName = isOrgSecurityOwner(owner)
    ? security_findings.owned_by_organization_id.name
    : security_findings.owned_by_user_id.name;
  const ownerId = isOrgSecurityOwner(owner) ? owner.organizationId : owner.userId;

  const conflict = await db.execute<Record<string, unknown>>(sql`
    SELECT
      proven.id AS "provenId",
      legacy.id AS "legacyId",
      COALESCE(
        (legacy.raw_data->>'number') = (${observed}->>'number')
        AND (legacy.raw_data->>'created_at') = (${observed}->>'created_at')
        AND (legacy.raw_data->'security_advisory'->>'ghsa_id') IS NOT DISTINCT FROM (${observed}->'security_advisory'->>'ghsa_id')
        AND (legacy.raw_data->'dependency'->'package'->>'name') IS NOT DISTINCT FROM (${observed}->'dependency'->'package'->>'name')
        AND (legacy.raw_data->'dependency'->>'manifest_path') IS NOT DISTINCT FROM (${observed}->'dependency'->>'manifest_path'),
        false
      ) AS "fieldsMatch",
      legacy.analysis_status AS "legacyAnalysisStatus",
      (
        legacy.analysis IS NOT NULL OR legacy.analysis_status IS NOT NULL
        OR legacy.analysis_started_at IS NOT NULL OR legacy.analysis_completed_at IS NOT NULL
        OR legacy.analysis_error IS NOT NULL OR legacy.session_id IS NOT NULL
        OR legacy.cli_session_id IS NOT NULL
      ) AS "legacyHasAnalysisState",
      (
        proven.analysis IS NOT NULL OR proven.analysis_status IS NOT NULL
        OR proven.analysis_started_at IS NOT NULL OR proven.analysis_completed_at IS NOT NULL
        OR proven.analysis_error IS NOT NULL OR proven.session_id IS NOT NULL
        OR proven.cli_session_id IS NOT NULL
      ) AS "provenHasAnalysisState"
    FROM ${security_findings} AS proven
    JOIN ${security_findings} AS legacy
      ON legacy.id <> proven.id
     AND legacy.repo_full_name = ${repoFullName}
     AND legacy.provider_repository_id IS NULL
     AND legacy.source = ${finding.source}
     AND legacy.source_id = ${finding.source_id}
     AND ${sql.identifier('legacy')}.${sql.identifier(ownerColumnName)} = ${ownerId}
    WHERE proven.provider_repository_id = ${providerRepositoryId}
      AND proven.source = ${finding.source}
      AND proven.source_id = ${finding.source_id}
      AND proven.repo_full_name <> ${repoFullName}
      AND ${sql.identifier('proven')}.${sql.identifier(ownerColumnName)} = ${ownerId}
    FOR UPDATE OF proven, legacy
  `);
  const candidate = conflict.rows[0];
  if (!candidate) return;
  const {
    provenId,
    legacyId,
    fieldsMatch,
    legacyAnalysisStatus,
    legacyHasAnalysisState,
    provenHasAnalysisState,
  } = z
    .object({
      provenId: z.string(),
      legacyId: z.string(),
      fieldsMatch: z.boolean(),
      legacyAnalysisStatus: z.string().nullable().default(null),
      legacyHasAnalysisState: z.boolean().default(false),
      provenHasAnalysisState: z.boolean().default(false),
    })
    .parse(candidate);
  if (!fieldsMatch) return;
  if (legacyAnalysisStatus === 'pending' || legacyAnalysisStatus === 'running') return;
  if (legacyHasAnalysisState && provenHasAnalysisState) return;

  const childConflicts = await db.execute<Record<string, unknown>>(sql`
    SELECT
      EXISTS (
        SELECT 1
        FROM ${security_finding_notifications} AS legacy_notification
        JOIN ${security_finding_notifications} AS proven_notification
          ON proven_notification.finding_id = ${provenId}::uuid
         AND proven_notification.recipient_user_id = legacy_notification.recipient_user_id
         AND proven_notification.kind = legacy_notification.kind
        WHERE legacy_notification.finding_id = ${legacyId}::uuid
      ) AS "notificationConflict",
      EXISTS (
        SELECT 1
        FROM ${security_analysis_queue} AS legacy_queue
        JOIN ${security_analysis_queue} AS proven_queue
          ON proven_queue.finding_id = ${provenId}::uuid
        WHERE legacy_queue.finding_id = ${legacyId}::uuid
      ) AS "queueConflict",
      EXISTS (
        SELECT 1
        FROM ${security_remediations} AS legacy_remediation
        JOIN ${security_remediations} AS proven_remediation
          ON proven_remediation.finding_id = ${provenId}::uuid
        WHERE legacy_remediation.finding_id = ${legacyId}::uuid
      ) AS "remediationConflict",
      EXISTS (
        SELECT 1
        FROM ${security_analysis_queue} AS legacy_queue
        WHERE legacy_queue.finding_id = ${legacyId}::uuid
          AND legacy_queue.queue_status IN ('pending', 'running')
      ) AS "legacyQueueInFlight",
      EXISTS (
        SELECT 1
        FROM ${security_remediation_attempts} AS legacy_attempt
        JOIN ${security_remediation_attempts} AS proven_attempt
          ON proven_attempt.finding_id = ${provenId}::uuid
        WHERE legacy_attempt.finding_id = ${legacyId}::uuid
          AND (
            (
              legacy_attempt.status IN ('queued', 'launching', 'running')
              AND proven_attempt.status IN ('queued', 'launching', 'running')
            )
            OR (
              legacy_attempt.status IN ('queued', 'launching', 'running', 'pr_opened')
              AND proven_attempt.status IN ('queued', 'launching', 'running', 'pr_opened')
              AND legacy_attempt.analysis_fingerprint = proven_attempt.analysis_fingerprint
            )
          )
      ) AS "attemptConflict"
  `);
  const conflicts = z
    .object({
      notificationConflict: z.boolean(),
      queueConflict: z.boolean(),
      remediationConflict: z.boolean(),
      attemptConflict: z.boolean(),
      legacyQueueInFlight: z.boolean().default(false),
    })
    .parse(childConflicts.rows[0]);
  if (
    conflicts.notificationConflict ||
    conflicts.queueConflict ||
    conflicts.remediationConflict ||
    conflicts.attemptConflict ||
    conflicts.legacyQueueInFlight
  ) {
    return;
  }

  await db.execute(sql`
    UPDATE ${security_finding_notifications}
    SET finding_id = ${provenId}::uuid
    WHERE finding_id = ${legacyId}::uuid
  `);
  const copyLegacyAnalysis = legacyHasAnalysisState && !provenHasAnalysisState;
  await db.execute(sql`
    UPDATE ${security_analysis_queue}
    SET finding_id = ${provenId}::uuid
    WHERE finding_id = ${legacyId}::uuid
      AND (${copyLegacyAnalysis} OR queue_status = 'queued')
  `);
  await db.execute(sql`
    UPDATE ${security_remediations}
    SET finding_id = ${provenId}::uuid
    WHERE finding_id = ${legacyId}::uuid
  `);
  await db.execute(sql`
    UPDATE ${security_remediation_attempts}
    SET finding_id = ${provenId}::uuid
    WHERE finding_id = ${legacyId}::uuid
  `);
  await db.execute(sql`
    UPDATE ${security_agent_commands}
    SET finding_id = ${provenId}::uuid
    WHERE finding_id = ${legacyId}::uuid
  `);
  if (legacyHasAnalysisState && !provenHasAnalysisState) {
    await db.execute(sql`
      UPDATE ${security_findings} AS proven
      SET
        ${sql.identifier(security_findings.analysis.name)} = legacy.${sql.identifier(security_findings.analysis.name)},
        ${sql.identifier(security_findings.analysis_status.name)} = legacy.${sql.identifier(security_findings.analysis_status.name)},
        ${sql.identifier(security_findings.analysis_started_at.name)} = legacy.${sql.identifier(security_findings.analysis_started_at.name)},
        ${sql.identifier(security_findings.analysis_completed_at.name)} = legacy.${sql.identifier(security_findings.analysis_completed_at.name)},
        ${sql.identifier(security_findings.analysis_error.name)} = legacy.${sql.identifier(security_findings.analysis_error.name)},
        ${sql.identifier(security_findings.session_id.name)} = legacy.${sql.identifier(security_findings.session_id.name)},
        ${sql.identifier(security_findings.cli_session_id.name)} = legacy.${sql.identifier(security_findings.cli_session_id.name)}
      FROM ${security_findings} AS legacy
      WHERE proven.id = ${provenId}::uuid
        AND legacy.id = ${legacyId}::uuid
    `);
  }
  const removed = await db.execute<Record<string, unknown>>(sql`
    DELETE FROM ${security_findings}
    WHERE id = ${legacyId}::uuid
      AND provider_repository_id IS NULL
    RETURNING *
  `);
  if (removed.rows.length === 0) return;
  const deletedLegacy = deletedLegacyFindingSchema.parse(removed.rows[0]);
  const occurredAt = new Date().toISOString();
  await insertSecurityFindingAuditEvent(db, {
    owner: toSecurityFindingAuditOwner(owner),
    finding: deletedLegacy,
    actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    action: SecurityAuditLogAction.FindingDeleted,
    occurredAt,
    eventKey: deriveSecurityFindingAuditEventKey([
      securityFindingAuditOwnerKeyPart(owner),
      deletedLegacy.id,
      SecurityAuditLogAction.FindingDeleted,
    ]),
    sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
    beforeState: { status: deletedLegacy.status },
    afterState: { deleted: true, merged_into_finding_id: provenId },
    metadata: {
      repo_full_name: repoFullName,
      merged_into_finding_id: provenId,
    },
  });
  await db.execute(sql`
    UPDATE ${security_findings}
    SET
      ${sql.identifier(security_findings.repo_full_name.name)} = ${repoFullName},
      ${sql.identifier(security_findings.dependabot_html_url.name)} = CASE
        WHEN ${security_findings.dependabot_html_url} IS NOT NULL
        THEN 'https://github.com/' || ${repoFullName} || '/security/dependabot/' || ${security_findings.source_id}
        ELSE NULL
      END,
      ${sql.identifier(security_findings.platform_integration_id.name)} = ${platformIntegrationId},
      ${sql.identifier(security_findings.updated_at.name)} = now()
    WHERE id = ${provenId}::uuid
  `);
}

async function upsertSecurityFinding(
  db: Pick<WorkerDb, 'execute'> & SecurityFindingAuditWriterDb,
  params: {
    finding: ParsedSecurityFinding;
    owner: SecurityReviewOwner;
    platformIntegrationId: string;
    repoFullName: string;
    /** Immutable GitHub repository ID the finding was fetched through. */
    repositoryId: number;
    slaDueAt: string;
  }
): Promise<UpsertSecurityFindingResult> {
  const { finding, owner, platformIntegrationId, repoFullName, repositoryId, slaDueAt } = params;
  const providerRepositoryId = String(repositoryId);
  const ownerOrganizationId = isOrgSecurityOwner(owner) ? owner.organizationId : null;
  const ownerUserId = isOrgSecurityOwner(owner) ? null : owner.userId;

  // Avoid WAL/TOAST churn on unchanged alerts. Metadata-only updates must not undo
  // a dismissal applied after the source fetch.
  const sourceDataChangedPredicate = sql`${security_findings.raw_data} IS DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.raw_data.name)}`;
  const materialChangePredicate = sql`(
        ${sourceDataChangedPredicate}
        OR ${security_findings.sla_due_at} IS DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.sla_due_at.name)}
        OR ${security_findings.platform_integration_id} IS DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.platform_integration_id.name)}
      )`;

  const eligibleInput = eligibleRepositoryInputSql({
    owner,
    platformIntegrationId,
    repoFullName,
    providerRepositoryId,
  });

  const proven = sql`${security_findings.provider_repository_id} = ${providerRepositoryId}`;
  const legacy = sql`${security_findings.repo_full_name} = ${repoFullName} AND ${security_findings.provider_repository_id} IS NULL`;
  const sameAlert = sql`${security_findings.source} = ${finding.source}
        AND ${security_findings.source_id} = ${finding.source_id}
        AND ${findingOwnerPredicate(owner)}`;
  // An older row without an ID is adopted by the first ID observation only when the alert's fixed
  // fields match what that row recorded, and only once (WHERE the ID is still NULL), so two syncs
  // cannot race. On any mismatch (a replacement repository reusing the name) the older row is
  // left untouched and this alert is skipped. Every write below is keyed by the immutable ID.
  const observed = sql`${JSON.stringify(finding.raw_data)}::jsonb`;
  const stored = sql`${security_findings.raw_data}`;
  const adoption = await db.execute<Record<string, unknown>>(sql`
    WITH adopted AS (
      UPDATE ${security_findings}
      SET ${sql.identifier(security_findings.provider_repository_id.name)} = ${providerRepositoryId}
      WHERE ${legacy}
        AND ${sameAlert}
        AND EXISTS (${eligibleInput})
        AND NOT EXISTS (SELECT 1 FROM ${security_findings} AS proven_row
          WHERE proven_row.provider_repository_id = ${providerRepositoryId}
            AND proven_row.source = ${finding.source}
            AND proven_row.source_id = ${finding.source_id}
            AND ${isOrgSecurityOwner(owner) ? sql`proven_row.owned_by_organization_id = ${owner.organizationId}` : sql`proven_row.owned_by_user_id = ${owner.userId}`})
        AND (${stored}->>'number') = (${observed}->>'number')
        AND (${stored}->>'created_at') = (${observed}->>'created_at')
        AND (${stored}->'security_advisory'->>'ghsa_id') IS NOT DISTINCT FROM (${observed}->'security_advisory'->>'ghsa_id')
        AND (${stored}->'dependency'->'package'->>'name') IS NOT DISTINCT FROM (${observed}->'dependency'->'package'->>'name')
        AND (${stored}->'dependency'->>'manifest_path') IS NOT DISTINCT FROM (${observed}->'dependency'->>'manifest_path')
      RETURNING ${security_findings.id}
    )
    SELECT
      EXISTS (SELECT 1 FROM adopted) AS "adopted",
      EXISTS (${eligibleInput}) AS "eligible",
      EXISTS (SELECT 1 FROM ${security_findings} WHERE ${legacy} AND ${sameAlert})
      AS "legacyHolder",
      EXISTS (SELECT 1 FROM ${security_findings} WHERE ${legacy} AND ${sameAlert})
      AND NOT EXISTS (SELECT 1 FROM ${security_findings} WHERE ${proven} AND ${sameAlert})
      AS "legacyPresent"
  `);
  const { adopted, eligible, legacyPresent, legacyHolder } = z
    .object({
      adopted: z.boolean(),
      eligible: z.boolean(),
      legacyPresent: z.boolean(),
      legacyHolder: z.boolean().default(false),
    })
    .parse(adoption.rows[0]);
  // A repository lost during the fetch fails like the by-ID path below: no success, no freshness.
  if (!eligible) throw new Error('Repository is no longer eligible for this integration');
  if (legacyPresent && !adopted) {
    // A concurrent sync may have adopted the row first; this statement's snapshot still saw it
    // without an ID. Re-read once: only a row still lacking this ID is a real field mismatch.
    const reread = await db.execute<Record<string, unknown>>(sql`
      SELECT EXISTS (SELECT 1 FROM ${security_findings} WHERE ${proven} AND ${sameAlert}) AS "adopted"
    `);
    if (!z.object({ adopted: z.boolean() }).parse(reread.rows[0]).adopted) {
      throw new LegacyFindingMismatchError();
    }
  }
  if (legacyHolder && !legacyPresent) {
    await reconcileRenamedLegacyFinding(db, {
      finding,
      owner,
      platformIntegrationId,
      repoFullName,
      repositoryId,
    });
  }
  const rowKey = proven;

  // A concurrent first insert of the same ID-keyed row makes this statement's ON CONFLICT
  // update skip (its existing_match snapshot is empty). Rerun once so the newer observation
  // is applied; a second miss is a retryable failure, never a success.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await db.execute<Record<string, unknown>>(sql`
    WITH existing_match AS (
      SELECT ${security_findings.id} AS id,
             ${security_findings.status} AS previous_status,
             ${security_findings.severity} AS previous_severity
      FROM ${security_findings}
      WHERE ${rowKey}
        AND ${sameAlert}
      FOR UPDATE
    ),
    eligible_input AS (${eligibleInput}),
    upserted AS (
      INSERT INTO ${security_findings} (
        ${sql.identifier(security_findings.owned_by_organization_id.name)},
        ${sql.identifier(security_findings.owned_by_user_id.name)},
        ${sql.identifier(security_findings.platform_integration_id.name)},
        ${sql.identifier(security_findings.repo_full_name.name)},
        ${sql.identifier(security_findings.provider_repository_id.name)},
        ${sql.identifier(security_findings.source.name)},
        ${sql.identifier(security_findings.source_id.name)},
        ${sql.identifier(security_findings.severity.name)},
        ${sql.identifier(security_findings.ghsa_id.name)},
        ${sql.identifier(security_findings.cve_id.name)},
        ${sql.identifier(security_findings.package_name.name)},
        ${sql.identifier(security_findings.package_ecosystem.name)},
        ${sql.identifier(security_findings.vulnerable_version_range.name)},
        ${sql.identifier(security_findings.patched_version.name)},
        ${sql.identifier(security_findings.manifest_path.name)},
        ${sql.identifier(security_findings.title.name)},
        ${sql.identifier(security_findings.description.name)},
        ${sql.identifier(security_findings.status.name)},
        ${sql.identifier(security_findings.ignored_reason.name)},
        ${sql.identifier(security_findings.ignored_by.name)},
        ${sql.identifier(security_findings.fixed_at.name)},
        ${sql.identifier(security_findings.sla_due_at.name)},
        ${sql.identifier(security_findings.dependabot_html_url.name)},
        ${sql.identifier(security_findings.raw_data.name)},
        ${sql.identifier(security_findings.first_detected_at.name)},
        ${sql.identifier(security_findings.cwe_ids.name)},
        ${sql.identifier(security_findings.cvss_score.name)},
        ${sql.identifier(security_findings.dependency_scope.name)}
      )
      SELECT
        ${ownerOrganizationId},
        ${ownerUserId},
        ${platformIntegrationId},
        ${repoFullName},
        ${providerRepositoryId},
        ${finding.source},
        ${finding.source_id},
        ${finding.severity},
        ${finding.ghsa_id},
        ${finding.cve_id},
        ${finding.package_name},
        ${finding.package_ecosystem},
        ${finding.vulnerable_version_range},
        ${finding.patched_version},
        ${finding.manifest_path},
        ${finding.title},
        ${finding.description},
        ${finding.status},
        ${finding.ignored_reason},
        ${finding.ignored_by},
        ${finding.fixed_at},
        ${slaDueAt},
        ${finding.dependabot_html_url},
        ${finding.raw_data},
        ${finding.first_detected_at},
        ${sql.param(finding.cwe_ids)}::text[],
        ${finding.cvss_score?.toString() ?? null},
        ${finding.dependency_scope}
      FROM eligible_input
      LEFT JOIN existing_match ON true
      ON CONFLICT ${findingRepositoryConflictTarget(owner)} DO UPDATE
      SET
        -- Follow a rename unless an older row already holds the new name for this alert.
        ${sql.identifier(security_findings.repo_full_name.name)} = CASE
          WHEN EXISTS (
            SELECT 1 FROM ${security_findings} AS holder
            WHERE holder.repo_full_name = EXCLUDED.${sql.identifier(security_findings.repo_full_name.name)}
              AND holder.source = EXCLUDED.${sql.identifier(security_findings.source.name)}
              AND holder.source_id = EXCLUDED.${sql.identifier(security_findings.source_id.name)}
              AND holder.owned_by_user_id IS NOT DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.owned_by_user_id.name)}
              AND holder.owned_by_organization_id IS NOT DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.owned_by_organization_id.name)}
              AND holder.id <> ${security_findings.id}
          ) THEN ${security_findings.repo_full_name}
          ELSE EXCLUDED.${sql.identifier(security_findings.repo_full_name.name)}
        END,
        ${sql.identifier(security_findings.platform_integration_id.name)} = EXCLUDED.${sql.identifier(security_findings.platform_integration_id.name)},
        ${sql.identifier(security_findings.severity.name)} = EXCLUDED.${sql.identifier(security_findings.severity.name)},
        ${sql.identifier(security_findings.ghsa_id.name)} = EXCLUDED.${sql.identifier(security_findings.ghsa_id.name)},
        ${sql.identifier(security_findings.cve_id.name)} = EXCLUDED.${sql.identifier(security_findings.cve_id.name)},
        ${sql.identifier(security_findings.package_name.name)} = EXCLUDED.${sql.identifier(security_findings.package_name.name)},
        ${sql.identifier(security_findings.package_ecosystem.name)} = EXCLUDED.${sql.identifier(security_findings.package_ecosystem.name)},
        ${sql.identifier(security_findings.vulnerable_version_range.name)} = EXCLUDED.${sql.identifier(security_findings.vulnerable_version_range.name)},
        ${sql.identifier(security_findings.patched_version.name)} = EXCLUDED.${sql.identifier(security_findings.patched_version.name)},
        ${sql.identifier(security_findings.manifest_path.name)} = EXCLUDED.${sql.identifier(security_findings.manifest_path.name)},
        ${sql.identifier(security_findings.title.name)} = EXCLUDED.${sql.identifier(security_findings.title.name)},
        ${sql.identifier(security_findings.description.name)} = EXCLUDED.${sql.identifier(security_findings.description.name)},
        ${sql.identifier(security_findings.status.name)} = CASE
          WHEN NOT (${sourceDataChangedPredicate}) THEN ${security_findings.status}
          WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.status}
          ELSE EXCLUDED.${sql.identifier(security_findings.status.name)}
        END,
        ${sql.identifier(security_findings.ignored_reason.name)} = CASE
          WHEN NOT (${sourceDataChangedPredicate}) THEN ${security_findings.ignored_reason}
          WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.ignored_reason}
          ELSE EXCLUDED.${sql.identifier(security_findings.ignored_reason.name)}
        END,
        ${sql.identifier(security_findings.ignored_by.name)} = CASE
          WHEN NOT (${sourceDataChangedPredicate}) THEN ${security_findings.ignored_by}
          WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.ignored_by}
          ELSE EXCLUDED.${sql.identifier(security_findings.ignored_by.name)}
        END,
        ${sql.identifier(security_findings.fixed_at.name)} = CASE
          WHEN NOT (${sourceDataChangedPredicate}) THEN ${security_findings.fixed_at}
          ELSE EXCLUDED.${sql.identifier(security_findings.fixed_at.name)}
        END,
        ${sql.identifier(security_findings.sla_due_at.name)} = EXCLUDED.${sql.identifier(security_findings.sla_due_at.name)},
        ${sql.identifier(security_findings.dependabot_html_url.name)} = EXCLUDED.${sql.identifier(security_findings.dependabot_html_url.name)},
        ${sql.identifier(security_findings.raw_data.name)} = EXCLUDED.${sql.identifier(security_findings.raw_data.name)},
        ${sql.identifier(security_findings.cwe_ids.name)} = EXCLUDED.${sql.identifier(security_findings.cwe_ids.name)},
        ${sql.identifier(security_findings.cvss_score.name)} = EXCLUDED.${sql.identifier(security_findings.cvss_score.name)},
        ${sql.identifier(security_findings.dependency_scope.name)} = EXCLUDED.${sql.identifier(security_findings.dependency_scope.name)},
        ${sql.identifier(security_findings.last_synced_at.name)} = now(),
        ${sql.identifier(security_findings.updated_at.name)} = now()
      WHERE EXISTS (SELECT 1 FROM existing_match)
        AND (
          ${materialChangePredicate}
          OR ${security_findings.repo_full_name} IS DISTINCT FROM EXCLUDED.${sql.identifier(security_findings.repo_full_name.name)}
        )
      RETURNING
        ${security_findings.id} AS id,
        (xmax = 0) AS was_inserted,
        ${security_findings.owned_by_user_id} AS owned_by_user_id,
        ${security_findings.owned_by_organization_id} AS owned_by_organization_id,
        ${security_findings.source} AS source,
        ${security_findings.source_id} AS source_id,
        ${security_findings.repo_full_name} AS repo_full_name,
        ${security_findings.severity} AS effective_severity,
        ${security_findings.status} AS effective_status,
        ${security_findings.package_name} AS package_name,
        ${security_findings.package_ecosystem} AS package_ecosystem,
        ${security_findings.manifest_path} AS manifest_path,
        ${security_findings.patched_version} AS patched_version,
        ${security_findings.ghsa_id} AS ghsa_id,
        ${security_findings.cve_id} AS cve_id,
        ${security_findings.title} AS title,
        ${security_findings.cwe_ids} AS cwe_ids,
        ${security_findings.cvss_score} AS cvss_score,
        ${security_findings.dependabot_html_url} AS dependabot_html_url,
        ${security_findings.first_detected_at} AS first_detected_at,
        ${security_findings.fixed_at} AS fixed_at,
        ${security_findings.sla_due_at} AS sla_due_at,
        ${security_findings.created_at} AS created_at
    )
    SELECT
      (SELECT EXISTS (SELECT 1 FROM eligible_input)) AS "eligible",
      (SELECT EXISTS (SELECT 1 FROM existing_match)) AS "matched",
      result.*
    FROM (SELECT 1) AS one
    LEFT JOIN (
    SELECT
      upserted.id AS "findingId",
      upserted.was_inserted AS "wasInserted",
      CASE
        WHEN upserted.was_inserted THEN NULL::text
        ELSE COALESCE(existing_match.previous_status, upserted.effective_status)
      END AS "previousStatus",
      CASE
        WHEN upserted.was_inserted THEN NULL::text
        ELSE COALESCE(existing_match.previous_severity, upserted.effective_severity)
      END AS "previousSeverity",
      upserted.effective_status AS "effectiveStatus",
      upserted.effective_severity AS "effectiveSeverity",
      upserted.created_at AS "findingCreatedAt",
      upserted.owned_by_user_id AS "ownedByUserId",
      upserted.owned_by_organization_id AS "ownedByOrganizationId",
      upserted.source AS "source",
      upserted.source_id AS "sourceId",
      upserted.repo_full_name AS "repoFullName",
      upserted.title AS "title",
      upserted.package_name AS "packageName",
      upserted.package_ecosystem AS "packageEcosystem",
      upserted.manifest_path AS "manifestPath",
      upserted.patched_version AS "patchedVersion",
      upserted.ghsa_id AS "ghsaId",
      upserted.cve_id AS "cveId",
      upserted.cwe_ids AS "cweIds",
      upserted.cvss_score AS "cvssScore",
      upserted.dependabot_html_url AS "dependabotHtmlUrl",
      upserted.first_detected_at AS "firstDetectedAt",
      upserted.fixed_at AS "fixedAt",
      upserted.sla_due_at AS "slaDueAt"
    FROM upserted
    LEFT JOIN existing_match ON existing_match.id = upserted.id
    LIMIT 1
    ) AS result ON true
  `);

    const { eligible, matched, ...upserted } = z
      .object({ eligible: z.boolean(), matched: z.boolean() })
      .passthrough()
      .parse(result.rows[0]);
    // The integration or its repository list changed before the write: nothing was stored.
    if (!eligible) throw new Error('Repository is no longer eligible for this integration');
    if (upserted.findingId != null) return upsertSecurityFindingResultSchema.parse(upserted);
    if (matched) return readUnchangedFinding();
  }
  throw new Error('Concurrent security finding write; retry the sync');

  // The row existed and the observation changed nothing material.
  async function readUnchangedFinding(): Promise<UpsertSecurityFindingResult> {
    const fallback = await db.execute<Record<string, unknown>>(sql`
    SELECT
      ${security_findings.id} AS "findingId",
      false AS "wasInserted",
      ${security_findings.status} AS "previousStatus",
      ${security_findings.severity} AS "previousSeverity",
      ${security_findings.status} AS "effectiveStatus",
      ${security_findings.severity} AS "effectiveSeverity",
      ${security_findings.created_at} AS "findingCreatedAt",
      ${security_findings.owned_by_user_id} AS "ownedByUserId",
      ${security_findings.owned_by_organization_id} AS "ownedByOrganizationId",
      ${security_findings.source} AS "source",
      ${security_findings.source_id} AS "sourceId",
      ${security_findings.repo_full_name} AS "repoFullName",
      ${security_findings.title} AS "title",
      ${security_findings.package_name} AS "packageName",
      ${security_findings.package_ecosystem} AS "packageEcosystem",
      ${security_findings.manifest_path} AS "manifestPath",
      ${security_findings.patched_version} AS "patchedVersion",
      ${security_findings.ghsa_id} AS "ghsaId",
      ${security_findings.cve_id} AS "cveId",
      ${security_findings.cwe_ids} AS "cweIds",
      ${security_findings.cvss_score} AS "cvssScore",
      ${security_findings.dependabot_html_url} AS "dependabotHtmlUrl",
      ${security_findings.first_detected_at} AS "firstDetectedAt",
      ${security_findings.fixed_at} AS "fixedAt",
      ${security_findings.sla_due_at} AS "slaDueAt"
    FROM ${security_findings}
    WHERE ${rowKey}
      AND ${sameAlert}
    LIMIT 1
  `);
    const recovered = fallback.rows[0];
    if (!recovered) throw new Error('Failed to upsert security finding');
    return upsertSecurityFindingResultSchema.parse(recovered);
  }
}

async function writeSyncFindingAuditEvents(
  db: SecurityFindingAuditWriterDb,
  params: {
    owner: SecurityReviewOwner;
    upserted: UpsertSecurityFindingResult;
    finding: ParsedSecurityFinding;
    runId: string;
    occurredAt: string;
  }
): Promise<void> {
  const { owner, upserted, finding, runId, occurredAt } = params;
  const auditOwner = toSecurityFindingAuditOwner(owner);
  const auditFinding = toAuditEventFinding(upserted);
  const keyBase = [securityFindingAuditOwnerKeyPart(owner), upserted.findingId];
  const commonMetadata = {
    run_id: runId,
    repo_full_name: upserted.repoFullName,
    source_state: finding.raw_data.state,
    source_alert_number: finding.source_id,
  };

  if (upserted.wasInserted) {
    await insertSecurityFindingAuditEvent(db, {
      owner: auditOwner,
      finding: auditFinding,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
      action: SecurityAuditLogAction.FindingCreated,
      occurredAt,
      sourceOccurredAt: finding.first_detected_at,
      eventKey: deriveSecurityFindingAuditEventKey([
        ...keyBase,
        SecurityAuditLogAction.FindingCreated,
        finding.first_detected_at,
      ]),
      sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
      afterState: {
        status: upserted.effectiveStatus,
        severity: upserted.effectiveSeverity,
      },
      metadata: commonMetadata,
    });
    return;
  }

  if (
    upserted.previousSeverity !== null &&
    upserted.previousSeverity !== upserted.effectiveSeverity
  ) {
    await insertSecurityFindingAuditEvent(db, {
      owner: auditOwner,
      finding: auditFinding,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
      action: SecurityAuditLogAction.FindingSeverityChanged,
      occurredAt,
      sourceOccurredAt: finding.raw_data.updated_at,
      eventKey: deriveSecurityFindingAuditEventKey([
        ...keyBase,
        SecurityAuditLogAction.FindingSeverityChanged,
        finding.raw_data.updated_at,
        upserted.previousSeverity,
        upserted.effectiveSeverity,
      ]),
      sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
      beforeState: { severity: upserted.previousSeverity },
      afterState: { severity: upserted.effectiveSeverity },
      metadata: commonMetadata,
    });
  }

  if (upserted.previousStatus !== null && upserted.previousStatus !== upserted.effectiveStatus) {
    const action = getSyncStatusAuditAction(finding.raw_data.state);
    const sourceOccurredAt = getStatusSourceOccurredAt(finding);
    await insertSecurityFindingAuditEvent(db, {
      owner: auditOwner,
      finding: auditFinding,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
      action,
      occurredAt,
      sourceOccurredAt,
      eventKey: deriveSecurityFindingAuditEventKey([
        ...keyBase,
        action,
        sourceOccurredAt,
        upserted.previousStatus,
        upserted.effectiveStatus,
      ]),
      sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
      beforeState: { status: upserted.previousStatus },
      afterState: {
        status: upserted.effectiveStatus,
        ...(finding.ignored_reason ? { reason_code: finding.ignored_reason } : {}),
        ...(finding.fixed_at ? { fixed_at: new Date(finding.fixed_at).toISOString() } : {}),
      },
      metadata: commonMetadata,
    });
  }
}

function getSyncStatusAuditAction(state: DependabotAlertState): SecurityAuditLogAction {
  if (state === 'auto_dismissed') return SecurityAuditLogAction.FindingAutoDismissed;
  if (state === 'dismissed') return SecurityAuditLogAction.FindingDismissed;
  return SecurityAuditLogAction.FindingStatusChange;
}

function getStatusSourceOccurredAt(finding: ParsedSecurityFinding): string {
  if (finding.raw_data.state === 'auto_dismissed') {
    return (
      finding.raw_data.auto_dismissed_at ??
      finding.raw_data.dismissed_at ??
      finding.raw_data.updated_at
    );
  }
  if (finding.raw_data.state === 'dismissed') {
    return finding.raw_data.dismissed_at ?? finding.raw_data.updated_at;
  }
  return finding.fixed_at ?? finding.raw_data.updated_at;
}

async function insertStagedNewFindingNotifications(
  db: Pick<WorkerDb, 'insert'>,
  params: {
    findingId: string;
    recipientUserIds: string[];
  }
): Promise<number> {
  if (params.recipientUserIds.length === 0) return 0;

  const inserted = await db
    .insert(security_finding_notifications)
    .values(
      params.recipientUserIds.map(recipientUserId => ({
        finding_id: params.findingId,
        recipient_user_id: recipientUserId,
        kind: 'new_finding' as const,
        status: 'staged' as const,
      }))
    )
    .onConflictDoNothing()
    .returning({ id: security_finding_notifications.id });

  return inserted.length;
}

async function finalizeStagedNewFindingNotifications(
  db: Pick<WorkerDb, 'execute'>,
  params: { owner: SecurityReviewOwner; repoFullName: string }
): Promise<{ pending: number; cancelled: number }> {
  const result = await db.execute<{ status: 'pending' | 'cancelled'; count: number }>(sql`
    WITH finalized AS (
      UPDATE ${security_finding_notifications}
      SET
        status = CASE
          WHEN ${security_findings.status} = 'open'
            AND COALESCE(${security_findings.ignored_reason}, '') NOT LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN}
          THEN 'pending'
          ELSE 'cancelled'
        END,
        updated_at = now()
      FROM ${security_findings}
      WHERE ${security_finding_notifications.finding_id} = ${security_findings.id}
        AND ${security_finding_notifications.kind} = 'new_finding'
        AND ${security_finding_notifications.status} = 'staged'
        AND ${security_findings.repo_full_name} = ${params.repoFullName}
        AND ${findingOwnerPredicate(params.owner)}
      RETURNING ${security_finding_notifications.status}
    )
    SELECT status, count(*)::int AS count
    FROM finalized
    GROUP BY status
  `);

  let pending = 0;
  let cancelled = 0;
  for (const row of result.rows) {
    if (row.status === 'pending') pending = row.count;
    if (row.status === 'cancelled') cancelled = row.count;
  }
  return { pending, cancelled };
}

type AutoAnalysisQueueSyncResult = {
  enqueueCount: number;
  eligibleCount: number;
  boundarySkipCount: number;
  unknownSeverityCount: number;
};

const AUTO_ANALYSIS_REOPEN_REQUEUE_CAP = 2;
export function isFindingEligibleForAutoAnalysis(params: {
  findingCreatedAt: string;
  findingStatus: string;
  severity: string | null;
  ownerAutoAnalysisEnabledAt: string | null;
  isAgentEnabled: boolean;
  autoAnalysisEnabled: boolean;
  autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
  autoAnalysisIncludeExisting?: boolean;
}): { eligible: boolean; severityRank: number } {
  const decision = decideAutoAnalysisEligibility({
    findingCreatedAt: params.findingCreatedAt,
    findingStatus: params.findingStatus,
    findingSeverity: params.severity,
    autoAnalysisEnabledAt: params.ownerAutoAnalysisEnabledAt,
    isAgentEnabled: params.isAgentEnabled,
    autoAnalysisEnabled: params.autoAnalysisEnabled,
    autoAnalysisMinSeverity: params.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting: params.autoAnalysisIncludeExisting,
  });

  return { eligible: decision.eligible, severityRank: decision.severityRank };
}

export async function syncAutoAnalysisQueueForFinding(
  db: WorkerDb,
  params: {
    owner: SecurityReviewOwner;
    findingId: string;
    findingCreatedAt: string;
    previousStatus: SecurityFindingStatus | null;
    currentStatus: SecurityFindingStatus;
    severity: string | null;
    isAgentEnabled: boolean;
    autoAnalysisEnabled: boolean;
    autoAnalysisMinSeverity: AutoAnalysisMinSeverity;
    ownerAutoAnalysisEnabledAt: string | null;
    autoAnalysisIncludeExisting?: boolean;
  }
): Promise<AutoAnalysisQueueSyncResult> {
  const decision = decideAutoAnalysisEligibility({
    findingCreatedAt: params.findingCreatedAt,
    findingStatus: params.currentStatus,
    findingSeverity: params.severity,
    autoAnalysisEnabledAt: params.ownerAutoAnalysisEnabledAt,
    isAgentEnabled: params.isAgentEnabled,
    autoAnalysisEnabled: params.autoAnalysisEnabled,
    autoAnalysisMinSeverity: params.autoAnalysisMinSeverity,
    autoAnalysisIncludeExisting: params.autoAnalysisIncludeExisting,
  });
  const { eligible, severityRank } = decision;
  const boundarySkip = decision.boundarySkipped;
  const unknownSeverityCount = decision.severityWasUnknown ? 1 : 0;
  let enqueueCount = 0;
  const ownedByOrganizationId = isOrgSecurityOwner(params.owner)
    ? params.owner.organizationId
    : null;
  const ownedByUserId = isOrgSecurityOwner(params.owner) ? null : params.owner.userId;

  await db.transaction(async tx => {
    await tx
      .update(security_analysis_queue)
      .set({ severity_rank: severityRank, updated_at: sql`now()` })
      .where(
        and(
          eq(security_analysis_queue.finding_id, params.findingId),
          eq(security_analysis_queue.queue_status, 'queued')
        )
      );

    if (!eligible) {
      await tx
        .update(security_analysis_queue)
        .set({
          queue_status: 'completed',
          failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
          claim_token: null,
          claimed_at: null,
          claimed_by_job_id: null,
          updated_at: sql`now()`,
        })
        .where(
          and(
            eq(security_analysis_queue.finding_id, params.findingId),
            eq(security_analysis_queue.queue_status, 'queued')
          )
        );
    }

    const reopened =
      (params.previousStatus === SecurityFindingStatus.FIXED ||
        params.previousStatus === SecurityFindingStatus.IGNORED) &&
      params.currentStatus === SecurityFindingStatus.OPEN;
    if (reopened && eligible) {
      await tx
        .update(security_analysis_queue)
        .set({
          queue_status: 'queued',
          queued_at: sql`now()`,
          attempt_count: 0,
          next_retry_at: null,
          failure_code: null,
          last_error_redacted: null,
          claimed_at: null,
          claimed_by_job_id: null,
          claim_token: null,
          reopen_requeue_count: sql`${security_analysis_queue.reopen_requeue_count} + 1`,
          updated_at: sql`now()`,
        })
        .where(
          and(
            eq(security_analysis_queue.finding_id, params.findingId),
            or(
              eq(security_analysis_queue.queue_status, 'completed'),
              eq(security_analysis_queue.queue_status, 'failed')
            ),
            sql`${security_analysis_queue.reopen_requeue_count} < ${AUTO_ANALYSIS_REOPEN_REQUEUE_CAP}`
          )
        );
      await tx
        .update(security_analysis_queue)
        .set({
          queue_status: 'failed',
          failure_code: 'REOPEN_LOOP_GUARD',
          updated_at: sql`now()`,
        })
        .where(
          and(
            eq(security_analysis_queue.finding_id, params.findingId),
            or(
              eq(security_analysis_queue.queue_status, 'completed'),
              eq(security_analysis_queue.queue_status, 'failed')
            ),
            sql`${security_analysis_queue.reopen_requeue_count} >= ${AUTO_ANALYSIS_REOPEN_REQUEUE_CAP}`
          )
        );
    }

    if (eligible) {
      const inserted = await tx
        .insert(security_analysis_queue)
        .values({
          finding_id: params.findingId,
          owned_by_organization_id: ownedByOrganizationId,
          owned_by_user_id: ownedByUserId,
          queue_status: 'queued',
          severity_rank: severityRank,
          queued_at: sql`now()`,
          updated_at: sql`now()`,
        })
        .onConflictDoNothing()
        .returning({ id: security_analysis_queue.id });
      enqueueCount = inserted.length;
    }
  });

  return {
    enqueueCount,
    eligibleCount: eligible ? 1 : 0,
    boundarySkipCount: boundarySkip ? 1 : 0,
    unknownSeverityCount,
  };
}

type SupersedeResult = { count: number; supersededFindingIds: string[] };

async function supersedeDuplicateFindings(
  db: Pick<WorkerDb, 'execute'> & SecurityFindingAuditWriterDb,
  repoFullName: string,
  owner: SecurityReviewOwner
): Promise<SupersedeResult> {
  const superseded = await supersedeDuplicateFindingsInRepositories(db, {
    owner,
    repoFullNames: [repoFullName],
  });
  const supersededFindingIds = superseded.map(r => r.findingId);
  return { count: supersededFindingIds.length, supersededFindingIds };
}

/**
 * Remove superseded findings from the auto-analysis queue so the worker
 * doesn't analyze findings that are no longer open.
 *
 * Clears `analysis_status` for `pending` findings so they no longer count
 * against the owner's concurrency cap. Already-running analyses are left
 * alone — the callback route transitions their queue rows when the job
 * reports back, releasing the concurrency slot at that point.
 */
async function dequeueSupersededFindings(db: WorkerDb, findingIds: string[]): Promise<number> {
  if (findingIds.length === 0) return 0;

  try {
    const result = await db
      .update(security_analysis_queue)
      .set({
        queue_status: 'completed',
        failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
        claim_token: null,
        claimed_at: null,
        claimed_by_job_id: null,
        updated_at: sql`now()`,
      })
      .where(
        and(
          inArray(security_analysis_queue.finding_id, findingIds),
          or(
            eq(security_analysis_queue.queue_status, 'queued'),
            eq(security_analysis_queue.queue_status, 'pending')
          )
        )
      )
      .returning({ id: security_analysis_queue.id });

    // Clear pending analysis_status so countRunningAnalyses no longer counts
    // these superseded findings against the owner's concurrency cap.
    // Running analyses are left alone — the callback route transitions their
    // queue rows when the job completes, releasing the concurrency slot.
    await db
      .update(security_findings)
      .set({
        analysis_status: null,
        updated_at: sql`now()`,
      })
      .where(
        and(
          inArray(security_findings.id, findingIds),
          eq(security_findings.analysis_status, 'pending')
        )
      );

    return result.length;
  } catch (error) {
    console.error('Error dequeuing superseded findings from analysis queue', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

async function writeAuditLog(
  db: WorkerDb,
  params: {
    owner: SecurityReviewOwner;
    actor?: { id: string; email?: string | null; name?: string | null };
    action: typeof SecurityAuditLogAction.SyncCompleted;
    resource_type: string;
    resource_id: string;
    metadata: Record<string, unknown>;
  }
): Promise<void> {
  const { owner, actor, action, resource_type, resource_id, metadata } = params;

  await db.insert(security_audit_log).values({
    owned_by_organization_id: isOrgSecurityOwner(owner) ? owner.organizationId : null,
    owned_by_user_id: isOrgSecurityOwner(owner) ? null : owner.userId,
    actor_id: actor?.id ?? null,
    actor_email: actor?.email ?? null,
    actor_name: actor?.name ?? null,
    action,
    resource_type,
    resource_id,
    metadata,
  });
}

async function pruneSelectedRepos(
  db: WorkerDb,
  config: EnabledOwnerConfig,
  staleRepoNames: string[]
): Promise<void> {
  const selectedIds = config.selectedRepositoryIds;
  if (!selectedIds?.length) return;

  const staleIds = new Set(
    staleRepoNames
      .map(name => config.repoNameToId.get(name))
      .filter((id): id is number => id != null)
  );
  const accessibleIds =
    config.missingSelectedRepoCount > 0 ? new Set(config.repoNameToId.values()) : null;
  const prunedIds = selectedIds.filter(
    id => !staleIds.has(id) && (!accessibleIds || accessibleIds.has(id))
  );
  const removedCount = selectedIds.length - prunedIds.length;
  if (removedCount === 0) return;
  const { rowCount } = await db
    .update(agent_configs)
    .set({
      config: sql`jsonb_set(${agent_configs.config}, '{selected_repository_ids}', ${JSON.stringify(prunedIds)}::jsonb)`,
      config_revision: sql`${agent_configs.config_revision} + 1`,
      updated_at: sql`now()`,
    })
    .where(
      and(
        eq(agent_configs.id, config.configId),
        eq(agent_configs.config_revision, config.configRevision),
        eq(agent_configs.is_enabled, true)
      )
    );
  if (rowCount) console.warn(`Pruned ${removedCount} inaccessible repo ID(s) from config`);
}

export function selectRepositoriesForSync(
  config: Pick<EnabledOwnerConfig, 'repositories' | 'repoNameToId'>,
  repoFullName?: string
): string[] {
  if (!repoFullName) return config.repositories;
  return config.repoNameToId.has(repoFullName) ? [repoFullName] : [];
}

function selectedRepositoryId(
  config: Pick<EnabledOwnerConfig, 'repoNameToId'>,
  repoFullName: string
): number {
  const repositoryId = config.repoNameToId.get(repoFullName);
  if (repositoryId === undefined) {
    // This error can surface as an invocation exception, which the runtime logs.
    throw new Error(`Repository ${redactedRepoRef(repoFullName)} is not in the installation`);
  }
  return repositoryId;
}

type TokenCacheInvalidation = {
  invalidateToken?: (
    installationId: string,
    appType?: 'standard' | 'lite',
    expectedIntegrationId?: string,
    allowAuthenticationRecovery?: boolean
  ) => void;
};

export async function syncOwner(params: {
  db: WorkerDb;
  gitTokenService: GitTokenService & TokenCacheInvalidation;
  owner: SecurityReviewOwner;
  runId: string;
  trigger?: 'scheduled' | 'manual';
  actor?: { id: string; email?: string | null; name?: string | null };
  repoFullName?: string;
  budgetMs?: number;
  chunkIndex?: number;
  /**
   * Resolves the job's installation-token GitHub route. Called only in a repository sync, at the
   * first GitHub read, so a disabled or stale no-op never needs egress configuration.
   */
  githubEgress?: () => Promise<GitHubEgressFetch | null>;
}): Promise<SyncResult> {
  const { db: database, gitTokenService, owner, runId, actor, repoFullName } = params;
  const trigger = params.trigger ?? 'scheduled';
  const chunkIndex = params.chunkIndex ?? 0;
  const startTime = Date.now();
  const ownerId =
    'organizationId' in owner ? (owner.organizationId ?? 'unknown') : (owner.userId ?? 'unknown');
  const ownerType = isOrgSecurityOwner(owner) ? 'org' : 'user';
  const ownerScoped = repoFullName === undefined;

  let claimRuntimeState: Record<string, unknown> | null = null;
  let previousProgress: SyncRunProgress | null = null;
  let leaseHeld = false;

  if (ownerScoped) {
    let claimed = await claimOwnerSyncLease(database, owner, runId, chunkIndex);
    if (!claimed) {
      const denyState = await selectOwnerRuntimeState(database, owner);
      if (denyState) {
        const outcome = classifySyncLeaseRead(denyState, runId, chunkIndex);
        if (outcome.kind === 'completed') {
          console.info('Security sync run already completed; delivery acknowledged', {
            runId,
            ownerId,
            ownerType,
            chunkIndex,
          });
          return createEmptySyncResult();
        }
        if (outcome.kind === 'stale_chunk' && outcome.holderRunId === null) {
          // Only the vanish race reaches here: the holder released between the failed
          // claim and this read, so no lease is visible and nothing else will
          // terminalize or retry the command. A genuine same-run-stale classification
          // always reports a non-null holder. Re-claim once and continue; if the retry
          // misses too, throw so the bounded queue retry re-claims.
          console.info('Security sync run claim denied', {
            runId,
            ownerId,
            ownerType,
            chunkIndex,
            holderRunId: outcome.holderRunId,
            holderChunkIndex: outcome.holderChunkIndex,
            reason: 'stale_chunk',
          });
          claimed = await claimOwnerSyncLease(database, owner, runId, chunkIndex);
          if (!claimed) {
            throw new Error(
              `Security sync run ${runId} lost its lease holder and could not re-claim`
            );
          }
        } else if (outcome.kind === 'stale_chunk') {
          console.info('Security sync run claim denied', {
            runId,
            ownerId,
            ownerType,
            chunkIndex,
            holderRunId: outcome.holderRunId,
            holderChunkIndex: outcome.holderChunkIndex,
            reason: 'stale_chunk',
          });
          return {
            ...createEmptySyncResult(),
            staleChunk: true,
            exhaustedBudget: false,
            holderRunId: outcome.holderRunId,
          };
        } else {
          console.info('Security sync run claim denied', {
            runId,
            ownerId,
            ownerType,
            chunkIndex,
            holderRunId: outcome.holderRunId,
            holderChunkIndex: outcome.holderChunkIndex,
            reason: 'held_by_other',
          });
          return {
            ...createEmptySyncResult(),
            claimDenied: true,
            exhaustedBudget: false,
            holderRunId: outcome.holderRunId,
            commandResultCode: 'SYNC_ALREADY_RUNNING',
          };
        }
      }
      // No config row exists; fall through so getOwnerConfig returns CONFIG_DISABLED.
    }

    if (claimed) {
      leaseHeld = true;
      claimRuntimeState = claimed.runtimeState;
      if (readLastCompletedRunId(claimRuntimeState) === runId) {
        await clearSyncRunProgress(database, owner, runId, chunkIndex);
        await releaseOwnerSyncLeaseLogged(database, owner, runId, chunkIndex, 'completed');
        console.info('Security sync run completed redelivery', { runId, ownerId, chunkIndex });
        return createEmptySyncResult();
      }
      const parsedProgress = readSyncRunProgress(claimRuntimeState, runId);
      const resumed =
        parsedProgress !== null &&
        (parsedProgress.completedRepos.length > 0 ||
          parsedProgress.chunkIndex !== undefined ||
          parsedProgress.noProgressChunks > 0 ||
          parsedProgress.partialRepo !== undefined);
      previousProgress = resumed ? parsedProgress : null;
      console.info('Security sync run claim acquired', {
        runId,
        ownerId,
        ownerType,
        chunkIndex,
        resumed,
      });
      if (previousProgress) {
        console.info('Resuming security sync owner run', {
          runId,
          storedRunId: previousProgress.runId,
          chunkIndex,
          ownerId,
        });
      } else {
        console.info('Security sync resume miss', {
          runId,
          chunkIndex,
          reason: parsedProgress === null ? 'schema_invalid' : 'no_checkpoint',
        });
      }
    }
  }

  const config = await getOwnerConfig(database, owner);
  if (!config || 'unavailable' in config) {
    const resultCode = config?.unavailable ?? 'CONFIG_DISABLED';
    console.info('Skipping security sync before fetching', { runId, owner, resultCode });
    if (leaseHeld) {
      const teardown = await teardownOwnerLease(database, owner, runId, chunkIndex, 'abandoned');
      if (teardown) return teardown;
    }
    return { ...createEmptySyncResult(), commandResultCode: resultCode };
  }

  const repositories = selectRepositoriesForSync(config, repoFullName);
  if (repoFullName && repositories.length === 0) {
    console.warn('Manual sync repository is not accessible for owner, skipping', {
      runId,
      owner,
      repo_ref: redactedRepoRef(repoFullName),
    });
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: toSecurityAgentCommandOwner(owner),
      repoFullName,
      failureCode: 'REPOSITORY_UNAVAILABLE',
    });
    return {
      ...createEmptySyncResult(),
      commandResultCode: SECURITY_COMMAND_FAILURE_RESULT_CODE.REPOSITORY_UNAVAILABLE,
    };
  }

  if (isRecentTimestamp(config.authInvalidAt, AUTH_INVALID_SHORT_CIRCUIT_MS)) {
    console.warn('Skipping security sync because GitHub installation needs reauthorization', {
      runId,
      owner,
      repositoryCount: repositories.length,
      authInvalidAt: config.authInvalidAt,
    });
    if (leaseHeld) {
      const teardown = await teardownOwnerLease(database, owner, runId, chunkIndex, 'abandoned');
      if (teardown) return teardown;
    }
    return createAuthInvalidSyncResult(repositories);
  }

  const completedRepos = new Set(previousProgress?.completedRepos ?? []);
  const incompleteRepositories = repositories.filter(name => !completedRepos.has(name));
  const partialRepoFullName = previousProgress?.partialRepo?.repoFullName;
  const remainingRepositories =
    partialRepoFullName && incompleteRepositories.includes(partialRepoFullName)
      ? [
          partialRepoFullName,
          ...incompleteRepositories.filter(name => name !== partialRepoFullName),
        ]
      : incompleteRepositories;
  const totalResult = createEmptySyncResult();
  if (previousProgress) {
    applySyncRunProgress(totalResult, previousProgress);
  }
  const deadlineAt = params.budgetMs === undefined ? undefined : startTime + params.budgetMs;
  let partialRepo: PartialRepoSyncProgress | null =
    previousProgress?.partialRepo &&
    remainingRepositories.includes(previousProgress.partialRepo.repoFullName)
      ? previousProgress.partialRepo
      : null;
  let partiallyProcessedThisPass = 0;
  let cursorAdvancedThisPass = false;
  let firstError: Error | null = null;
  let successfulRepos = 0;
  let processedThisPass = 0;
  let incompleteFailures = 0;
  let exhaustedBudget = false;
  let nextRepo: string | null = null;
  const notificationPolicy = config.notificationPolicy;
  const notificationRecipientUserIds = notificationPolicy?.new_finding_notifications_enabled
    ? await resolveNotificationRecipientUserIds(database, owner)
    : [];

  for (const selectedRepoFullName of remainingRepositories) {
    if (processedThisPass > 0 && deadlineAt !== undefined && Date.now() >= deadlineAt) {
      exhaustedBudget = true;
      nextRepo = selectedRepoFullName;
      break;
    }

    const remainingBudgetMs =
      deadlineAt === undefined ? null : Math.max(0, deadlineAt - Date.now());
    const repoStartedAt = Date.now();
    const repoRef = redactedRepoRef(selectedRepoFullName);
    let outcome: 'synced' | 'skipped' | 'auth_invalid' | 'stale' | 'error' | 'budget' = 'synced';
    const resumedPartialRepo =
      partialRepo?.repoFullName === selectedRepoFullName ? partialRepo : null;
    console.info('Security sync repo started', {
      runId,
      repo_ref: repoRef,
      remainingBudgetMs,
      chunkIndex,
    });

    try {
      const repoResult = await syncRepo({
        db: database,
        gitTokenService,
        installationId: config.installationId,
        githubAppType: config.githubAppType,
        owner,
        runId,
        platformIntegrationId: config.platformIntegrationId,
        repoFullName: selectedRepoFullName,
        repositoryId: selectedRepositoryId(config, selectedRepoFullName),
        slaConfig: config.slaConfig,
        notificationPolicy,
        notificationRecipientUserIds,
        autoAnalysisEnabledAt: config.autoAnalysisEnabledAt,
        githubEgress: params.githubEgress,
        deadlineAt,
        alreadyProcessedSourceIds: resumedPartialRepo
          ? new Set(resumedPartialRepo.processedSourceIds)
          : undefined,
        priorPartialErrors: resumedPartialRepo?.errors ?? 0,
        resumeNextPageUrl: resumedPartialRepo?.nextPageUrl,
        priorPagesFetched: resumedPartialRepo?.pagesFetched ?? 0,
      });
      totalResult.synced += repoResult.synced;
      totalResult.errors += repoResult.errors;
      totalResult.skipped += repoResult.skipped;
      totalResult.authInvalid += repoResult.authInvalid;
      totalResult.authInvalidRepos.push(...repoResult.authInvalidRepos);
      totalResult.reauthRequired = totalResult.reauthRequired || repoResult.reauthRequired;
      totalResult.staleRepos.push(...repoResult.staleRepos);

      if (repoResult.partial) {
        partialRepo = {
          repoFullName: selectedRepoFullName,
          processedSourceIds: repoResult.processedSourceIds ?? [],
          errors: (resumedPartialRepo?.errors ?? 0) + repoResult.errors,
          ...(repoResult.nextPageUrl ? { nextPageUrl: repoResult.nextPageUrl } : {}),
          ...(repoResult.pagesFetched !== undefined
            ? { pagesFetched: repoResult.pagesFetched }
            : {}),
        };
        partiallyProcessedThisPass += repoResult.newlyProcessedCount ?? 0;
        if (
          (repoResult.nextPageUrl !== undefined &&
            repoResult.nextPageUrl !== resumedPartialRepo?.nextPageUrl) ||
          (repoResult.pagesFetched !== undefined &&
            repoResult.pagesFetched > (resumedPartialRepo?.pagesFetched ?? 0))
        ) {
          cursorAdvancedThisPass = true;
        }
        exhaustedBudget = true;
        nextRepo = selectedRepoFullName;
        outcome = 'budget';
        break;
      }

      if (partialRepo?.repoFullName === selectedRepoFullName) {
        partialRepo = null;
      }
      successfulRepos++;
      completedRepos.add(selectedRepoFullName);
      processedThisPass++;

      if (repoResult.authInvalid > 0 || repoResult.authInvalidRepos.length > 0) {
        outcome = 'auth_invalid';
      } else if (repoResult.staleRepos.length > 0) {
        outcome = 'stale';
      } else if (repoResult.skipped > 0) {
        outcome = 'skipped';
      }

      if (repoResult.reauthRequired) {
        if (repoResult.commandResultCode !== undefined) {
          totalResult.commandResultCode = repoResult.commandResultCode;
        }
        break;
      }
      if (repoResult.commandResultCode !== undefined) {
        outcome = 'error';
        totalResult.commandResultCode = repoResult.commandResultCode;
        break;
      }
    } catch (error) {
      outcome = 'error';
      incompleteFailures++;
      await recordSecurityAgentRepositorySyncFailure(database, {
        owner: toSecurityAgentCommandOwner(owner),
        repoFullName: selectedRepoFullName,
        failureCode: 'SYNC_FAILED',
      });
      console.error(`Failed to sync repo ${repoRef}`, {
        repo_ref: repoRef,
        ...errorClass(error),
      });
      if (!firstError && error instanceof Error) {
        firstError = error;
      }
      if (resumedPartialRepo) {
        partialRepo = null;
      }
      processedThisPass++;
    } finally {
      console.info('Security sync repo finished', {
        runId,
        repo_ref: repoRef,
        durationMs: Date.now() - repoStartedAt,
        outcome,
        remainingBudgetMs,
        chunkIndex,
      });
    }
  }

  const remainingRepoCount = repositories.filter(name => !completedRepos.has(name)).length;
  if (exhaustedBudget && remainingRepoCount > 0 && !totalResult.reauthRequired) {
    const admission = previousProgress?.noProgressChunks ?? 0;
    const madeProgress =
      successfulRepos > 0 || partiallyProcessedThisPass > 0 || cursorAdvancedThisPass;
    const noProgressChunks = madeProgress ? 0 : admission + 1;
    const stoppedForNoProgress = noProgressChunks >= SECURITY_SYNC_NO_PROGRESS_CHUNK_LIMIT;

    const lastCompletedRepo = [...completedRepos].at(-1) ?? null;
    if (!stoppedForNoProgress) {
      console.info('Security sync owner budget exhausted; continuation required', {
        runId,
        completedRepoCount: completedRepos.size,
        remainingRepoCount,
        durationMs: Date.now() - startTime,
        budgetMs: params.budgetMs ?? null,
        remainingBudgetMs: deadlineAt === undefined ? null : Math.max(0, deadlineAt - Date.now()),
        lastCompletedRepoRef:
          lastCompletedRepo === null ? null : redactedRepoRef(lastCompletedRepo),
        nextRepoRef: nextRepo === null ? null : redactedRepoRef(nextRepo),
        chunkIndex,
        noProgressChunks,
        stoppedForNoProgress,
      });
    }

    if (stoppedForNoProgress) {
      const cleared = await clearSyncRunProgress(database, owner, runId, chunkIndex);
      if (cleared.cleared) {
        await releaseOwnerSyncLeaseLogged(database, owner, runId, chunkIndex, 'no_progress');
        console.info('Security sync no progress; run stopped', {
          runId,
          chunkIndex,
          noProgressChunks,
          completedRepoCount: completedRepos.size,
          stoppedForNoProgress,
        });
        return {
          ...totalResult,
          noProgress: true,
          exhaustedBudget: false,
          commandResultCode: 'SYNC_NO_PROGRESS',
          remainingRepoCount,
        };
      }
      const miss = await classifyOwnerMutationMiss(database, owner, runId, chunkIndex);
      if (miss?.kind === 'stale_chunk') {
        console.info('Security sync checkpoint clear rejected', {
          runId,
          chunkIndex,
          reason: 'stale_chunk',
        });
      } else if (miss?.kind !== 'completed') {
        console.info('Security sync checkpoint clear rejected', {
          runId,
          chunkIndex,
          reason: 'superseded',
        });
      }
      const reaction = reactToOwnerMutationMiss(
        miss,
        { ...totalResult, remainingRepoCount },
        { releaseOnSuperseded: false }
      );
      if (reaction.release) {
        await releaseOwnerSyncLeaseLogged(database, owner, runId, chunkIndex, 'completed');
      }
      return reaction.result;
    }

    const written = await writeSyncRunProgress(
      database,
      owner,
      toSyncRunProgress(
        runId,
        totalResult,
        [...completedRepos],
        chunkIndex,
        noProgressChunks,
        partialRepo ?? undefined
      )
    );
    if (!written.written) {
      const miss = await classifyOwnerMutationMiss(database, owner, runId, chunkIndex);
      if (miss?.kind === 'stale_chunk') {
        console.info('Security sync checkpoint write rejected', {
          runId,
          chunkIndex,
          completedRepoCount: completedRepos.size,
          reason: 'stale_chunk',
        });
      } else if (miss?.kind !== 'completed') {
        console.info('Security sync checkpoint write rejected', {
          runId,
          chunkIndex,
          completedRepoCount: completedRepos.size,
          reason: 'superseded',
        });
      }
      const reaction = reactToOwnerMutationMiss(
        miss,
        { ...totalResult, remainingRepoCount },
        { releaseOnSuperseded: false }
      );
      if (reaction.release) {
        await releaseOwnerSyncLeaseLogged(database, owner, runId, chunkIndex, 'completed');
      }
      return reaction.result;
    }
    console.info('Security sync checkpoint write accepted', {
      runId,
      chunkIndex,
      completedRepoCount: completedRepos.size,
      remainingRepoCount,
      noProgressChunks,
    });
    return { ...totalResult, exhaustedBudget: true, remainingRepoCount };
  }

  totalResult.errors += incompleteFailures;

  if (successfulRepos === 0 && firstError && !previousProgress) {
    throw firstError;
  }

  // Prune stale configured repositories regardless of trigger so manual and scheduled
  // sync do not disagree about owner configuration after GitHub reports permanent loss.
  // A denied token mint, and a mint GitHub rejected as a gone installation, never reached a
  // repository access check, so a saved selection that is missing from the installation snapshot
  // cannot be classified as inaccessible by this run.
  if (
    totalResult.commandResultCode !== 'GITHUB_TOKEN_DENIED' &&
    totalResult.commandResultCode !== SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_AUTH_INVALID &&
    (totalResult.staleRepos.length > 0 || config.missingSelectedRepoCount > 0)
  ) {
    try {
      await pruneSelectedRepos(database, config, totalResult.staleRepos);
    } catch (error) {
      console.error('Failed to prune stale repos from config', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Write audit log
  try {
    await writeAuditLog(database, {
      owner,
      actor,
      action: SecurityAuditLogAction.SyncCompleted,
      resource_type: 'agent_config',
      resource_id: ownerId,
      metadata: {
        source: trigger === 'manual' ? 'user' : 'system',
        trigger,
        runId,
        repoFullName,
        synced: totalResult.synced,
        errors: totalResult.errors,
        authInvalidRepos: totalResult.authInvalidRepos,
        reauthRequired: totalResult.reauthRequired,
        repoCount: repositories.length,
      },
    });
  } catch (error) {
    console.error('Security sync audit write failed', {
      runId,
      repository_count: repositories.length,
      ...errorClass(error),
    });
  }

  // Only advance owner-level freshness when every repo was actually synced.
  // Stale repos (deleted/transferred/access-blocked) block the update because
  // they were selected for sync but never refreshed.  Skipped repos
  // (Dependabot permanently disabled) do NOT block — that's a permanent
  // repo-level setting, and blocking here would leave the timestamp stuck.
  // Missing selected repos (installation lost access) also block — the repo
  // was configured but silently dropped from the accessible list.
  const shouldAdvanceFreshness =
    ownerScoped &&
    totalResult.errors === 0 &&
    totalResult.authInvalid === 0 &&
    totalResult.staleRepos.length === 0 &&
    config.missingSelectedRepoCount === 0;
  if (shouldAdvanceFreshness) {
    const advanced = await advanceOwnerSyncFreshness(database, owner, runId, chunkIndex);
    if (advanced.advanced) {
      await releaseOwnerSyncLeaseLogged(database, owner, runId, chunkIndex, 'completed');
    } else {
      const miss = await classifyOwnerMutationMiss(database, owner, runId, chunkIndex);
      if (miss?.kind === 'stale_chunk') {
        console.info('Security sync freshness update rejected', {
          runId,
          chunkIndex,
          completedRepoCount: completedRepos.size,
          reason: 'stale_chunk',
        });
      } else if (miss?.kind !== 'completed') {
        console.info('Security sync freshness update rejected', {
          runId,
          chunkIndex,
          completedRepoCount: completedRepos.size,
          reason: 'superseded',
        });
      }
      const reaction = reactToOwnerMutationMiss(
        miss,
        { ...totalResult, remainingRepoCount: 0 },
        { releaseOnSuperseded: true }
      );
      if (reaction.release) {
        await releaseOwnerSyncLeaseLogged(
          database,
          owner,
          runId,
          chunkIndex,
          miss?.kind === 'completed' ? 'completed' : 'abandoned'
        );
      }
      return reaction.result;
    }
  } else if (leaseHeld) {
    const teardown = await teardownOwnerLease(database, owner, runId, chunkIndex, 'incomplete');
    if (teardown) return teardown;
  }

  const syncSummary = {
    runId,
    ownerId,
    reposScanned: repositories.length,
    findingsSynced: totalResult.synced,
    errors: totalResult.errors,
    skippedRepos: totalResult.skipped,
    authInvalidRepos: totalResult.authInvalidRepos.map(redactedRepoRef),
    reauthRequired: totalResult.reauthRequired,
    staleRepos: totalResult.staleRepos.map(redactedRepoRef),
    missingSelectedRepos: config.missingSelectedRepoCount,
    durationMs: Date.now() - startTime,
  };

  if (
    totalResult.synced === 0 &&
    totalResult.errors === 0 &&
    totalResult.skipped === 0 &&
    totalResult.authInvalid === 0
  ) {
    console.warn('Sync completed with zero findings processed across all repos', syncSummary);
  } else {
    console.info('Sync cycle summary', syncSummary);
  }

  return { ...totalResult, remainingRepoCount: 0 };
}

type RepoSyncResult = SyncResult & {
  /** The invocation deadline stopped finding processing before the repo finished. */
  partial?: boolean;
  /** All source IDs attempted for this repo, including previous partial chunks. */
  processedSourceIds?: string[];
  /** Source IDs attempted in this pass. */
  newlyProcessedCount?: number;
  /** Next GitHub Dependabot pagination URL when budget paused during alert pagination. */
  nextPageUrl?: string;
  /** Total Dependabot pages fetched so far across chunks for this repository. */
  pagesFetched?: number;
};

async function syncRepo(params: {
  db: WorkerDb;
  gitTokenService: GitTokenService & TokenCacheInvalidation;
  installationId: string;
  githubAppType: 'standard' | 'lite';
  owner: SecurityReviewOwner;
  runId: string;
  platformIntegrationId: string;
  repoFullName: string;
  repositoryId: number;
  slaConfig: SecurityAgentConfig;
  notificationPolicy: SecurityNotificationPolicy | null;
  notificationRecipientUserIds: string[];
  autoAnalysisEnabledAt: string | null;
  /** Resolves this repository's installation-token GitHub route at the first read. */
  githubEgress?: () => Promise<GitHubEgressFetch | null>;
  /** Stops finding processing cleanly at this epoch millisecond. */
  deadlineAt?: number;
  /** Alerts already handled by an earlier partial pass of this repo. */
  alreadyProcessedSourceIds?: ReadonlySet<string>;
  /** Finding errors already counted by earlier partial passes of this repo. */
  priorPartialErrors?: number;
  /** Resumed Dependabot pagination URL from an earlier partial chunk. */
  resumeNextPageUrl?: string;
  /** Dependabot pages already fetched in earlier partial chunks of this repo. */
  priorPagesFetched?: number;
}): Promise<RepoSyncResult> {
  const {
    db: database,
    gitTokenService,
    installationId,
    githubAppType,
    owner,
    runId,
    platformIntegrationId,
    repoFullName,
    repositoryId,
    slaConfig,
    notificationPolicy,
    notificationRecipientUserIds,
  } = params;
  const commandOwner = toSecurityAgentCommandOwner(owner);
  await recordSecurityAgentRepositorySyncAttempt(database, { owner: commandOwner, repoFullName });
  let token: string;
  try {
    token = await gitTokenService.getToken(
      installationId,
      githubAppType,
      platformIntegrationId,
      true
    );
  } catch (error) {
    // The stored association is active, but GitHub answered the mint with "installation not
    // found". Only GitHub knows the installation is gone: another mint cannot succeed, so record
    // the repository and the integration, stop the run and let the queue message finish. Failing
    // it would retry a permanent answer until the attempts run out, and the owner would never be
    // asked to reconnect.
    if (isGitHubInstallationGoneTokenError(error)) {
      console.warn('GitHub App installation no longer exists; skipping repo sync', {
        error_code: 'GITHUB_AUTH_INVALID',
        platformIntegrationId,
        repo_ref: redactedRepoRef(repoFullName),
      });
      await recordSecurityAgentRepositorySyncFailure(database, {
        owner: commandOwner,
        repoFullName,
        failureCode: 'GITHUB_AUTH_INVALID',
      });
      await markIntegrationAuthInvalid(
        database,
        platformIntegrationId,
        'github_installation_not_found'
      );
      return {
        ...createAuthInvalidSyncResult([repoFullName]),
        commandResultCode: SECURITY_COMMAND_FAILURE_RESULT_CODE.GITHUB_AUTH_INVALID,
      };
    }
    // The token service has no usable association for this installation. Minting again for the
    // other repositories would only repeat the denial, so record it once and stop the run.
    if (!(error instanceof Error && error.name === 'GitHubInstallationAccessDeniedError')) {
      throw error;
    }
    console.warn('GitHub token mint was denied for this installation; skipping repo sync', {
      error_code: 'GITHUB_TOKEN_DENIED',
      platformIntegrationId,
      repo_ref: redactedRepoRef(repoFullName),
    });
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'GITHUB_TOKEN_DENIED',
    });
    return {
      ...createEmptySyncResult(),
      errors: 1,
      commandResultCode: 'GITHUB_TOKEN_DENIED',
    };
  }
  const result = createEmptySyncResult();

  const githubEgress = (await params.githubEgress?.()) ?? null;
  let paginationDeadlineAt = params.deadlineAt;
  if (params.deadlineAt !== undefined) {
    const remainingMs = params.deadlineAt - Date.now();
    if (remainingMs > 30_000) {
      paginationDeadlineAt = params.deadlineAt - Math.min(120_000, Math.floor(remainingMs / 4));
    }
  }
  const fetchResult = await fetchAllDependabotAlerts(
    token,
    repositoryId,
    githubEgress ?? undefined,
    {
      deadlineAt: paginationDeadlineAt,
      startUrl: params.resumeNextPageUrl,
      initialPagesFetched: params.priorPagesFetched,
      alreadyProcessedSourceIds: params.alreadyProcessedSourceIds,
    }
  );

  if (fetchResult.status === 'auth_invalid') {
    console.warn('GitHub installation needs reauthorization; skipping repo sync', {
      platformIntegrationId,
      installationId,
      repo_ref: redactedRepoRef(repoFullName),
    });
    gitTokenService.invalidateToken?.(installationId, githubAppType, platformIntegrationId, true);
    await markIntegrationAuthInvalid(database, platformIntegrationId, 'github_dependabot_401');
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'GITHUB_AUTH_INVALID',
    });
    return createAuthInvalidSyncResult([repoFullName]);
  }

  if (fetchResult.status === 'repo_not_found') {
    console.warn(`Repository ${redactedRepoRef(repoFullName)} no longer exists, marking as stale`);
    result.staleRepos.push(repoFullName);
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'REPOSITORY_UNAVAILABLE',
    });
    return result;
  }

  if (fetchResult.status === 'alerts_disabled') {
    console.info(`Dependabot alerts disabled for ${redactedRepoRef(repoFullName)}, skipping`, {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
      httpStatus: fetchResult.httpStatus,
      reason: fetchResult.reason,
    });
    result.skipped = 1;
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'DEPENDABOT_ALERTS_DISABLED',
    });
    return result;
  }

  if (fetchResult.status === 'access_blocked') {
    console.warn(`Repository ${redactedRepoRef(repoFullName)} access blocked, marking as stale`);
    result.staleRepos.push(repoFullName);
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'REPOSITORY_UNAVAILABLE',
    });
    return result;
  }

  if (fetchResult.status === 'permission_denied') {
    console.warn(`GitHub denied Dependabot alerts access for ${redactedRepoRef(repoFullName)}`, {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
      httpStatus: fetchResult.httpStatus,
      error_code: 'GITHUB_PERMISSION_DENIED',
    });
    result.errors = 1;
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'GITHUB_PERMISSION_DENIED',
    });
    return result;
  }

  if (fetchResult.status === 'budget_exhausted' && fetchResult.alerts.length === 0) {
    console.info('Security sync repo paused for owner budget during alert pagination', {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
    });
    const nextPageUrl = fetchResult.nextPageUrl ?? params.resumeNextPageUrl;
    const pagesFetched = fetchResult.pagesFetched ?? params.priorPagesFetched;
    return {
      ...result,
      partial: true,
      processedSourceIds: [...(params.alreadyProcessedSourceIds ?? [])],
      newlyProcessedCount: 0,
      ...(nextPageUrl ? { nextPageUrl } : {}),
      ...(pagesFetched !== undefined && pagesFetched > 0 ? { pagesFetched } : {}),
    };
  }

  if (fetchResult.status === 'alert_limit_exceeded') {
    console.error('Dependabot alert pagination limit exceeded; failing repo sync', {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
      fetchedPages: fetchResult.fetchedPages,
      fetchedAlerts: fetchResult.fetchedAlerts,
    });
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'ALERT_LIMIT_EXCEEDED',
    });
    result.errors = 1;
    return result;
  }

  await clearIntegrationAuthInvalid(database, platformIntegrationId);

  const renamedCount = await renameFindingsForRepository(database, {
    owner,
    platformIntegrationId,
    repoFullName,
    repositoryId,
  });
  if (renamedCount > 0) {
    console.info(`Propagated repository rename to ${renamedCount} finding(s)`, {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
    });
  }

  const findings = fetchResult.alerts.map(alert => parseDependabotAlert(alert));
  const paginationBudgetExhausted = fetchResult.status === 'budget_exhausted';
  const paginationNextPageUrl = paginationBudgetExhausted ? fetchResult.nextPageUrl : undefined;
  const paginationPagesFetched = paginationBudgetExhausted ? fetchResult.pagesFetched : undefined;
  const findingLoopDeadlineAt =
    params.deadlineAt !== undefined
      ? paginationBudgetExhausted
        ? Math.max(params.deadlineAt, Date.now() + 30_000)
        : params.deadlineAt
      : undefined;
  console.info(`Fetched ${fetchResult.alerts.length} alerts, parsed ${findings.length} findings`, {
    repo_ref: redactedRepoRef(repoFullName),
  });

  const processedSourceIds = new Set(params.alreadyProcessedSourceIds ?? []);
  let newlyProcessedCount = 0;
  let stoppedEarly = paginationBudgetExhausted;
  let stoppedMidFindings = false;

  for (const finding of findings) {
    if (params.alreadyProcessedSourceIds?.has(finding.source_id)) continue;
    if (findingLoopDeadlineAt !== undefined && Date.now() >= findingLoopDeadlineAt) {
      stoppedEarly = true;
      stoppedMidFindings = true;
      break;
    }
    try {
      const slaDays = getSlaForSeverity(slaConfig, finding.severity);
      const slaDueAt = calculateSlaDueAt(finding.first_detected_at, slaDays);

      let upserted: UpsertSecurityFindingResult | undefined;
      await database.transaction(async tx => {
        upserted = await upsertSecurityFinding(tx, {
          finding,
          owner,
          platformIntegrationId,
          repoFullName,
          repositoryId,
          slaDueAt,
        });

        await writeSyncFindingAuditEvents(tx, {
          owner,
          upserted,
          finding,
          runId,
          occurredAt: new Date().toISOString(),
        });

        if (
          notificationPolicy &&
          isOpenFindingEligibleForNewFindingNotification({
            wasInserted: upserted.wasInserted,
            effectiveStatus: upserted.effectiveStatus,
            isAgentEnabled: true,
            newFindingNotificationsEnabled: notificationPolicy.new_finding_notifications_enabled,
            severity: finding.severity,
            minimumSeverity: notificationPolicy.new_finding_notification_min_severity,
          })
        ) {
          await insertStagedNewFindingNotifications(tx, {
            findingId: upserted.findingId,
            recipientUserIds: notificationRecipientUserIds,
          });
        }

        if (upserted.repoFullName !== repoFullName) {
          // The rename could not follow: an older row without an ID holds the new name for this
          // alert. The state is stored under the previous name, which may now point at another
          // repository, so drop any unclaimed analysis job in this same transaction; a later
          // sync re-queues it normally once the conflict clears.
          await tx
            .delete(security_analysis_queue)
            .where(
              and(
                eq(security_analysis_queue.finding_id, upserted.findingId),
                inArray(security_analysis_queue.queue_status, ['queued', 'pending'])
              )
            );
          await tx
            .update(security_findings)
            .set({ analysis_status: null, updated_at: sql`now()` })
            .where(
              and(
                eq(security_findings.id, upserted.findingId),
                eq(security_findings.analysis_status, 'pending')
              )
            );
        }
      });
      if (!upserted) throw new Error('Failed to upsert security finding');

      if (upserted.repoFullName !== repoFullName) {
        // The owner needs attention: never report the blocked rename as a successful sync.
        throw new FindingRenameConflictError();
      }
      await syncAutoAnalysisQueueForFinding(database, {
        owner,
        findingId: upserted.findingId,
        findingCreatedAt: upserted.findingCreatedAt,
        previousStatus: upserted.previousStatus,
        currentStatus: upserted.effectiveStatus,
        severity: finding.severity,
        isAgentEnabled: true,
        autoAnalysisEnabled: slaConfig.auto_analysis_enabled,
        autoAnalysisMinSeverity: slaConfig.auto_analysis_min_severity,
        ownerAutoAnalysisEnabledAt: params.autoAnalysisEnabledAt,
        autoAnalysisIncludeExisting: slaConfig.auto_analysis_include_existing,
      });
      result.synced++;
      processedSourceIds.add(finding.source_id);
      newlyProcessedCount++;
    } catch (error) {
      if (error instanceof LegacyFindingMismatchError) {
        // Fail closed: the older row keeps its history and this alert is not stored.
        result.skipped++;
        processedSourceIds.add(finding.source_id);
        newlyProcessedCount++;
        console.warn(
          `Skipped an alert that does not match the older finding for ${redactedRepoRef(repoFullName)}`,
          {
            alertNumber: finding.source_id,
            reason: 'legacy_finding_mismatch',
          }
        );
        continue;
      }
      if (error instanceof FindingRenameConflictError) {
        // A non-retryable legacy conflict must not stall the whole repository on every chunk.
        processedSourceIds.add(finding.source_id);
        newlyProcessedCount++;
      }
      result.errors++;
      console.error('Security finding upsert failed', {
        repo_ref: redactedRepoRef(repoFullName),
        alertNumber: finding.source_id,
        ...errorClass(error),
      });
    }
  }

  if (stoppedEarly) {
    console.info('Security sync repo paused for owner budget', {
      runId,
      repo_ref: redactedRepoRef(repoFullName),
      processedCount: processedSourceIds.size,
      totalAlertCount: findings.length,
      errors: result.errors,
    });
  }

  let supersedeResult: SupersedeResult = { count: 0, supersededFindingIds: [] };
  let finalizedNewFindingNotifications = { pending: 0, cancelled: 0 };
  await database.transaction(async tx => {
    supersedeResult = await supersedeDuplicateFindings(tx, repoFullName, owner);
    finalizedNewFindingNotifications = await finalizeStagedNewFindingNotifications(tx, {
      owner,
      repoFullName,
    });
  });
  const { count: supersededCount, supersededFindingIds } = supersedeResult;
  if (supersededCount > 0) {
    console.info(
      `Superseded ${supersededCount} duplicate finding(s) for ${redactedRepoRef(repoFullName)}`
    );
    const dequeued = await dequeueSupersededFindings(database, supersededFindingIds);
    if (dequeued > 0) {
      console.info(`Dequeued ${dequeued} superseded finding(s) from auto-analysis queue`);
    }
  }
  if (
    finalizedNewFindingNotifications.pending > 0 ||
    finalizedNewFindingNotifications.cancelled > 0
  ) {
    console.info('Finalized staged Security Agent Notifications', {
      repo_ref: redactedRepoRef(repoFullName),
      pending: finalizedNewFindingNotifications.pending,
      cancelled: finalizedNewFindingNotifications.cancelled,
    });
  }

  if (stoppedEarly) {
    // Never advance the pagination cursor past unprocessed findings in this batch:
    // if finding processing stopped mid-batch, keep the pre-batch cursor so resume
    // re-reads the batch (skipping already-processed source IDs) without dropping alerts.
    const resumeNextPageUrl = stoppedMidFindings ? params.resumeNextPageUrl : paginationNextPageUrl;
    const resumePagesFetched = stoppedMidFindings
      ? params.priorPagesFetched && params.priorPagesFetched > 0
        ? params.priorPagesFetched
        : undefined
      : paginationPagesFetched;
    return {
      ...result,
      partial: true,
      processedSourceIds: [...processedSourceIds],
      newlyProcessedCount,
      ...(resumeNextPageUrl ? { nextPageUrl: resumeNextPageUrl } : {}),
      ...(resumePagesFetched !== undefined ? { pagesFetched: resumePagesFetched } : {}),
    };
  }

  if (result.errors > 0 || (params.priorPartialErrors ?? 0) > 0) {
    await recordSecurityAgentRepositorySyncFailure(database, {
      owner: commandOwner,
      repoFullName,
      failureCode: 'SYNC_PARTIAL_FAILURE',
    });
  } else {
    const withdrawnCount = await reconcileWithdrawnDependabotAlerts(database, {
      token,
      owner,
      runId,
      platformIntegrationId,
      repoFullName,
      repositoryId,
      fetchedSourceIds: new Set([
        ...processedSourceIds,
        ...findings.map(finding => finding.source_id),
      ]),
      githubFetch: githubEgress ?? undefined,
      deadlineAt: params.deadlineAt,
    });
    if (withdrawnCount > 0) {
      console.info(`Closed ${withdrawnCount} withdrawn Dependabot finding(s)`, {
        runId,
        repo_ref: redactedRepoRef(repoFullName),
      });
    }
    await recordSecurityAgentRepositorySyncSuccess(database, { owner: commandOwner, repoFullName });
  }
  return result;
}
