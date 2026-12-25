import { db } from '@kilocode/web-shared/lib/drizzle';
import { getSecurityAgentRepositorySyncState } from '@kilocode/db';
import {
  security_findings,
  security_remediation_attempts,
  security_remediations,
  agent_configs,
} from '@kilocode/db/schema';
import { eq, and, desc, count, sql, max, inArray, getTableColumns, type SQL } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import type { SecurityFinding } from '@kilocode/db/schema';
import type {
  SecurityFindingQuery,
  SecurityFindingSortBy,
  SecurityOutcomeFilter,
} from '@kilocode/app-shared/security-agent';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import { getSecuritySeverityRankSql } from '@kilocode/worker-utils/security-severity-sql';
import {
  SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvents,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditHumanActor,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  SecurityFindingStatus,
  SecurityFindingAnalysisStatus,
  type DependabotAlertRaw,
  type SecurityReviewOwner,
  SecuritySeverity,
  type ParsedSecurityFinding,
} from '../core/types';
import type { Owner } from '@/lib/owner';

type SecurityFindingStatusFilter = NonNullable<SecurityFindingQuery['status']>;

function toOwner(owner: SecurityReviewOwner): Owner {
  if ('organizationId' in owner && owner.organizationId) {
    return { type: 'org', id: owner.organizationId };
  }
  if ('userId' in owner && owner.userId) {
    return { type: 'user', id: owner.userId };
  }
  throw new Error('Invalid owner: must have either organizationId or userId');
}

function ownerFindingPredicate(owner: Owner): SQL {
  return owner.type === 'org'
    ? eq(security_findings.owned_by_organization_id, owner.id)
    : eq(security_findings.owned_by_user_id, owner.id);
}

function findingStatusPredicate(status: SecurityFindingStatusFilter): SQL {
  switch (status) {
    case SecurityFindingStatus.OPEN:
    case SecurityFindingStatus.FIXED:
    case SecurityFindingStatus.IGNORED:
      return eq(security_findings.status, status);
    case 'closed':
      return sql`${security_findings.status} IN (${SecurityFindingStatus.FIXED}, ${SecurityFindingStatus.IGNORED})`;
    default: {
      const exhaustive: never = status;
      throw new Error(`Unknown security finding status filter: ${String(exhaustive)}`);
    }
  }
}

type SecurityFindingOutcomeFilter = Exclude<SecurityOutcomeFilter, 'all'>;

function outcomeFilterPredicates(outcomeFilter: SecurityFindingOutcomeFilter): SQL[] {
  switch (outcomeFilter) {
    case 'not_analyzed':
      return [sql`${security_findings.analysis_status} IS NULL`];
    case 'analyzing':
      return [
        inArray(security_findings.analysis_status, [
          SecurityFindingAnalysisStatus.PENDING,
          SecurityFindingAnalysisStatus.RUNNING,
        ]),
      ];
    case 'failed':
      return [eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.FAILED)];
    case 'exploitable':
      return [
        eq(security_findings.status, SecurityFindingStatus.OPEN),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.COMPLETED),
        sql`(${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'true'`,
      ];
    case 'not_exploitable':
      return [
        eq(security_findings.status, SecurityFindingStatus.OPEN),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.COMPLETED),
        sql`(${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'false'`,
      ];
    case 'safe_to_dismiss':
      return [
        eq(security_findings.status, SecurityFindingStatus.OPEN),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.COMPLETED),
        sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'dismiss'`,
        // Exclude findings where sandbox has a definitive result, since
        // getOutcome() gives sandbox priority over triage. Without this a
        // finding triaged as "dismiss" but sandbox-confirmed as exploitable
        // would appear under "Safe to Dismiss" yet display as "Exploitable".
        sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`,
      ];
    case 'needs_review':
      return [
        eq(security_findings.status, SecurityFindingStatus.OPEN),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.COMPLETED),
        sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'manual_review'`,
        // Same as safe_to_dismiss: exclude findings where sandbox overrides triage.
        sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`,
      ];
    case 'triage_complete':
      return [
        eq(security_findings.status, SecurityFindingStatus.OPEN),
        eq(security_findings.analysis_status, SecurityFindingAnalysisStatus.COMPLETED),
        sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`,
        sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'analyze_codebase'`,
      ];
    case 'fixed':
      return [eq(security_findings.status, SecurityFindingStatus.FIXED)];
    case 'dismissed':
      return [eq(security_findings.status, SecurityFindingStatus.IGNORED)];
    default: {
      const exhaustive: never = outcomeFilter;
      throw new Error(`Unknown security finding outcome filter: ${String(exhaustive)}`);
    }
  }
}

function ownerConflictTarget(owner: Owner): SQL {
  return owner.type === 'org'
    ? sql`(${sql.identifier(security_findings.owned_by_organization_id.name)}, ${sql.identifier(security_findings.repo_full_name.name)}, ${sql.identifier(security_findings.source.name)}, ${sql.identifier(security_findings.source_id.name)}) WHERE ${sql.identifier(security_findings.owned_by_organization_id.name)} IS NOT NULL`
    : sql`(${sql.identifier(security_findings.owned_by_user_id.name)}, ${sql.identifier(security_findings.repo_full_name.name)}, ${sql.identifier(security_findings.source.name)}, ${sql.identifier(security_findings.source_id.name)}) WHERE ${sql.identifier(security_findings.owned_by_user_id.name)} IS NOT NULL`;
}

type CreateFindingParams = ParsedSecurityFinding & {
  owner: SecurityReviewOwner;
  platformIntegrationId?: string;
  repoFullName: string;
  slaDueAt?: Date;
};

export type UpsertSecurityFindingResult = {
  findingId: string;
  wasInserted: boolean;
  previousStatus: SecurityFindingStatus | null;
  /** The status actually persisted — may differ from the input when a superseded row is preserved. */
  effectiveStatus: SecurityFindingStatus;
  findingCreatedAt: string;
};

/** Upsert using owner + repo_full_name + source + source_id as the unique key. */
export async function upsertSecurityFinding(
  params: CreateFindingParams
): Promise<UpsertSecurityFindingResult> {
  try {
    const owner = toOwner(params.owner);

    const { rows } = await db.execute<{
      findingId: string;
      wasInserted: boolean;
      previousStatus: SecurityFindingStatus | null;
      effectiveStatus: SecurityFindingStatus;
      findingCreatedAt: string;
    }>(sql`
      WITH existing_match AS (
        SELECT ${security_findings.id} AS id,
               ${security_findings.status} AS previous_status
        FROM ${security_findings}
        WHERE ${security_findings.repo_full_name} = ${params.repoFullName}
          AND ${security_findings.source} = ${params.source}
          AND ${security_findings.source_id} = ${params.source_id}
          AND ${ownerFindingPredicate(owner)}
        FOR UPDATE
      ),
      upserted AS (
        INSERT INTO ${security_findings} (
          ${sql.identifier(security_findings.owned_by_organization_id.name)},
          ${sql.identifier(security_findings.owned_by_user_id.name)},
          ${sql.identifier(security_findings.platform_integration_id.name)},
          ${sql.identifier(security_findings.repo_full_name.name)},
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
          ${owner.type === 'org' ? owner.id : null},
          ${owner.type === 'user' ? owner.id : null},
          ${params.platformIntegrationId || null},
          ${params.repoFullName},
          ${params.source},
          ${params.source_id},
          ${params.severity},
          ${params.ghsa_id},
          ${params.cve_id},
          ${params.package_name},
          ${params.package_ecosystem},
          ${params.vulnerable_version_range},
          ${params.patched_version},
          ${params.manifest_path},
          ${params.title},
          ${params.description},
          ${params.status},
          ${params.ignored_reason},
          ${params.ignored_by},
          ${params.fixed_at},
          ${params.slaDueAt?.toISOString() || null},
          ${params.dependabot_html_url},
          ${params.raw_data},
          ${params.first_detected_at},
          ${sql.param(params.cwe_ids)}::text[],
          ${params.cvss_score?.toString() || null},
          ${params.dependency_scope}
        FROM (SELECT 1) AS input
        LEFT JOIN existing_match ON true
        ON CONFLICT ${ownerConflictTarget(owner)} DO UPDATE
        SET
          ${sql.identifier(security_findings.platform_integration_id.name)} = COALESCE(EXCLUDED.${sql.identifier(security_findings.platform_integration_id.name)}, ${security_findings.platform_integration_id}),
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
            WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.status}
            ELSE EXCLUDED.${sql.identifier(security_findings.status.name)}
          END,
          ${sql.identifier(security_findings.ignored_reason.name)} = CASE
            WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.ignored_reason}
            ELSE EXCLUDED.${sql.identifier(security_findings.ignored_reason.name)}
          END,
          ${sql.identifier(security_findings.ignored_by.name)} = CASE
            WHEN ${security_findings.ignored_reason} LIKE ${SECURITY_FINDING_SUPERSEDED_REASON_LIKE_PATTERN} THEN ${security_findings.ignored_by}
            ELSE EXCLUDED.${sql.identifier(security_findings.ignored_by.name)}
          END,
          ${sql.identifier(security_findings.fixed_at.name)} = EXCLUDED.${sql.identifier(security_findings.fixed_at.name)},
          ${sql.identifier(security_findings.sla_due_at.name)} = EXCLUDED.${sql.identifier(security_findings.sla_due_at.name)},
          ${sql.identifier(security_findings.dependabot_html_url.name)} = EXCLUDED.${sql.identifier(security_findings.dependabot_html_url.name)},
          ${sql.identifier(security_findings.raw_data.name)} = EXCLUDED.${sql.identifier(security_findings.raw_data.name)},
          ${sql.identifier(security_findings.cwe_ids.name)} = EXCLUDED.${sql.identifier(security_findings.cwe_ids.name)},
          ${sql.identifier(security_findings.cvss_score.name)} = EXCLUDED.${sql.identifier(security_findings.cvss_score.name)},
          ${sql.identifier(security_findings.dependency_scope.name)} = EXCLUDED.${sql.identifier(security_findings.dependency_scope.name)},
          ${sql.identifier(security_findings.last_synced_at.name)} = now(),
          ${sql.identifier(security_findings.updated_at.name)} = now()
        -- Avoid stale first-insert racers rewriting the concurrent winner.
        WHERE EXISTS (SELECT 1 FROM existing_match)
        RETURNING
          ${security_findings.id} AS id,
          (xmax = 0) AS was_inserted,
          ${security_findings.status} AS effective_status,
          ${security_findings.created_at} AS created_at
      )
      SELECT
        upserted.id AS "findingId",
        upserted.was_inserted AS "wasInserted",
        -- If the conflict row was inserted after this statement snapshot, existing_match
        -- is empty. Use the persisted status so duplicate initial syncs do not look like
        -- a fresh transition; the concurrent inserter reports the actual insert.
        CASE
          WHEN upserted.was_inserted THEN NULL::text
          ELSE COALESCE(existing_match.previous_status, upserted.effective_status)
        END AS "previousStatus",
        upserted.effective_status AS "effectiveStatus",
        upserted.created_at AS "findingCreatedAt"
      FROM upserted
      LEFT JOIN existing_match ON existing_match.id = upserted.id
      LIMIT 1
    `);

    let finding = rows[0];
    if (!finding) {
      const fallback = await db.execute<{
        findingId: string;
        wasInserted: boolean;
        previousStatus: SecurityFindingStatus;
        effectiveStatus: SecurityFindingStatus;
        findingCreatedAt: string;
      }>(sql`
        SELECT
          ${security_findings.id} AS "findingId",
          false AS "wasInserted",
          ${security_findings.status} AS "previousStatus",
          ${security_findings.status} AS "effectiveStatus",
          ${security_findings.created_at} AS "findingCreatedAt"
        FROM ${security_findings}
        WHERE ${security_findings.repo_full_name} = ${params.repoFullName}
          AND ${security_findings.source} = ${params.source}
          AND ${security_findings.source_id} = ${params.source_id}
          AND ${ownerFindingPredicate(owner)}
        LIMIT 1
      `);
      finding = fallback.rows[0];
    }

    if (!finding) {
      throw new Error('Failed to upsert security finding');
    }

    return finding;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'upsertSecurityFinding' },
      extra: { params },
    });
    throw error;
  }
}

export type SecurityFindingStatusSnapshot = {
  id: string;
  status: SecurityFinding['status'];
  analysisStatus: SecurityFinding['analysis_status'];
  remediationStatus: string | null;
};

/**
 * Lightweight owner-scoped status projection for a bounded set of visible
 * finding ids. Joins only by primary/unique keys and returns no finding bodies.
 */
export async function getSecurityFindingStatuses(params: {
  owner: SecurityReviewOwner;
  findingIds: string[];
}): Promise<SecurityFindingStatusSnapshot[]> {
  if (params.findingIds.length === 0) return [];

  try {
    const ownerConverted = toOwner(params.owner);
    return await db
      .select({
        id: security_findings.id,
        status: security_findings.status,
        analysisStatus: security_findings.analysis_status,
        remediationStatus: sql<
          string | null
        >`COALESCE(${security_remediation_attempts.status}, ${security_remediations.status})`,
      })
      .from(security_findings)
      .leftJoin(security_remediations, eq(security_remediations.finding_id, security_findings.id))
      .leftJoin(
        security_remediation_attempts,
        eq(security_remediation_attempts.id, security_remediations.latest_attempt_id)
      )
      .where(
        and(ownerFindingPredicate(ownerConverted), inArray(security_findings.id, params.findingIds))
      );
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getSecurityFindingStatuses' },
      extra: { findingIds: params.findingIds },
    });
    throw error;
  }
}

export async function getSecurityFindingById(findingId: string): Promise<SecurityFinding | null> {
  try {
    const [finding] = await db
      .select()
      .from(security_findings)
      .where(eq(security_findings.id, findingId))
      .limit(1);

    return finding || null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getSecurityFindingById' },
      extra: { findingId },
    });
    throw error;
  }
}

type ListFindingsParams = {
  owner: SecurityReviewOwner;
  limit?: number;
  offset?: number;
  status?: SecurityFindingStatusFilter;
  severity?: SecuritySeverity;
  repoFullName?: string;
  packageName?: string;
  outcomeFilter?: SecurityOutcomeFilter;
  overdue?: boolean;
  sortBy?: SecurityFindingSortBy;
};

export type SecurityFindingListRow = Omit<SecurityFinding, 'raw_data'> & {
  raw_data: Pick<DependabotAlertRaw, 'updated_at'> | null;
};

export async function listSecurityFindings(
  params: ListFindingsParams
): Promise<{ findings: SecurityFindingListRow[]; totalCount: number }> {
  try {
    const {
      owner,
      limit = 50,
      offset = 0,
      status,
      severity,
      repoFullName,
      packageName,
      outcomeFilter,
      overdue,
      sortBy,
    } = params;
    const ownerConverted = toOwner(owner);

    const conditions: Array<SQL | undefined> = [ownerFindingPredicate(ownerConverted)];

    if (status) {
      conditions.push(findingStatusPredicate(status));
    }
    if (severity) {
      conditions.push(eq(security_findings.severity, severity));
    }
    if (repoFullName) {
      conditions.push(eq(security_findings.repo_full_name, repoFullName));
    }
    if (packageName) {
      conditions.push(eq(security_findings.package_name, packageName));
    }
    if (overdue) {
      conditions.push(
        sql`${security_findings.sla_due_at} IS NOT NULL AND ${security_findings.sla_due_at} < now()`
      );
    }
    if (outcomeFilter && outcomeFilter !== 'all') {
      conditions.push(...outcomeFilterPredicates(outcomeFilter));
    }

    const whereClause = and(...conditions);

    const severityOrder = getSecuritySeverityRankSql(security_findings.severity);
    const severityOrderReversed = getSecuritySeverityRankSql(security_findings.severity, {
      reversed: true,
      fallbackRank: 0,
    });

    let orderByClause: SQL[];
    if (sortBy === 'sla_due_at_asc') {
      orderByClause = [
        sql`${security_findings.sla_due_at} ASC NULLS LAST`,
        severityOrder,
        desc(security_findings.created_at),
      ];
    } else if (sortBy === 'severity_asc') {
      orderByClause = [severityOrderReversed, desc(security_findings.created_at)];
    } else {
      orderByClause = [severityOrder, desc(security_findings.created_at)];
    }

    // The list response nulls `raw_data`, but remediation freshness checks read
    // `raw_data.updated_at`. Project only that field instead of transferring and
    // parsing the full raw Dependabot alert JSONB for every page row.
    const { raw_data: _rawData, ...findingColumns } = getTableColumns(security_findings);
    const findingsWithRawUpdatedAt = {
      ...findingColumns,
      raw_data: sql<SecurityFindingListRow['raw_data']>`CASE
        WHEN ${security_findings.raw_data} IS NULL THEN NULL
        ELSE jsonb_build_object('updated_at', ${security_findings.raw_data}->'updated_at')
      END`,
    };

    // Evaluate the filter predicates (including JSONB analysis paths) once in a
    // materialized CTE, then derive both the exact total and the requested page
    // from it before joining back for the page rows' full columns.
    const filtered = db.$with('filtered').as(
      db
        .select({
          id: security_findings.id,
          severity: security_findings.severity,
          sla_due_at: security_findings.sla_due_at,
          created_at: security_findings.created_at,
        })
        .from(security_findings)
        .where(whereClause)
    );

    const filteredSeverityOrder = getSecuritySeverityRankSql(filtered.severity);
    const filteredSeverityOrderReversed = getSecuritySeverityRankSql(filtered.severity, {
      reversed: true,
      fallbackRank: 0,
    });

    let filteredOrderByClause: SQL[];
    if (sortBy === 'sla_due_at_asc') {
      filteredOrderByClause = [
        sql`${filtered.sla_due_at} ASC NULLS LAST`,
        filteredSeverityOrder,
        desc(filtered.created_at),
      ];
    } else if (sortBy === 'severity_asc') {
      filteredOrderByClause = [filteredSeverityOrderReversed, desc(filtered.created_at)];
    } else {
      filteredOrderByClause = [filteredSeverityOrder, desc(filtered.created_at)];
    }

    const paged = db.$with('paged').as(
      db
        .select({ id: filtered.id })
        .from(filtered)
        .orderBy(...filteredOrderByClause)
        .limit(limit)
        .offset(offset)
    );

    const total = db
      .$with('total')
      .as(db.select({ totalCount: count().as('totalCount') }).from(filtered));

    const rows = await db
      .with(filtered, paged, total)
      .select({
        ...findingsWithRawUpdatedAt,
        totalCount: total.totalCount,
      })
      .from(total)
      .leftJoin(paged, sql`true`)
      .leftJoin(security_findings, eq(security_findings.id, paged.id))
      .orderBy(...orderByClause);

    const totalCount = Number(rows[0]?.totalCount ?? 0);
    const findings: SecurityFindingListRow[] = [];
    for (const row of rows) {
      if (!row.id) continue;
      const { totalCount: _totalCount, ...finding } = row;
      // The LEFT JOIN sentinel row (empty page) has no id and was skipped above;
      // for real page rows every security_findings column is present.
      findings.push(finding as SecurityFindingListRow);
    }

    return { findings, totalCount };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'listSecurityFindings' },
      extra: { params },
    });
    throw error;
  }
}

export async function getSecurityFindingsSummary(params: {
  owner: SecurityReviewOwner;
  repoFullName?: string;
  status?: SecurityFindingStatusFilter;
}): Promise<{
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  open: number;
  fixed: number;
  ignored: number;
}> {
  try {
    const { owner, repoFullName, status } = params;
    const ownerConverted = toOwner(owner);

    const baseConditions: SQL[] = [ownerFindingPredicate(ownerConverted)];

    if (repoFullName) {
      baseConditions.push(eq(security_findings.repo_full_name, repoFullName));
    }

    if (status) {
      baseConditions.push(findingStatusPredicate(status));
    }

    const [counts] = await db
      .select({
        critical:
          sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = ${SecuritySeverity.CRITICAL})`.mapWith(
            Number
          ),
        high: sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = ${SecuritySeverity.HIGH})`.mapWith(
          Number
        ),
        medium:
          sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = ${SecuritySeverity.MEDIUM})`.mapWith(
            Number
          ),
        low: sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = ${SecuritySeverity.LOW})`.mapWith(
          Number
        ),
        open: sql<number>`count(*) FILTER (WHERE ${security_findings.status} = ${SecurityFindingStatus.OPEN})`.mapWith(
          Number
        ),
        fixed:
          sql<number>`count(*) FILTER (WHERE ${security_findings.status} = ${SecurityFindingStatus.FIXED})`.mapWith(
            Number
          ),
        ignored:
          sql<number>`count(*) FILTER (WHERE ${security_findings.status} = ${SecurityFindingStatus.IGNORED})`.mapWith(
            Number
          ),
      })
      .from(security_findings)
      .where(and(...baseConditions));

    const critical = counts?.critical ?? 0;
    const high = counts?.high ?? 0;
    const medium = counts?.medium ?? 0;
    const low = counts?.low ?? 0;

    return {
      total: critical + high + medium + low,
      critical,
      high,
      medium,
      low,
      open: counts?.open ?? 0,
      fixed: counts?.fixed ?? 0,
      ignored: counts?.ignored ?? 0,
    };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getSecurityFindingsSummary' },
      extra: { params },
    });
    throw error;
  }
}

/** Read owner-level last_synced_at from agent_configs.runtime_state. */
async function getOwnerLastSyncedAt(ownerConverted: Owner): Promise<string | null> {
  const ownerCondition =
    ownerConverted.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, ownerConverted.id)
      : eq(agent_configs.owned_by_user_id, ownerConverted.id);

  const configResult = await db
    .select({
      lastSyncedAt: sql<string | null>`${agent_configs.runtime_state}->>'last_synced_at'`,
    })
    .from(agent_configs)
    .where(
      and(
        ownerCondition,
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github')
      )
    )
    .limit(1);

  return configResult[0]?.lastSyncedAt ?? null;
}

export async function getLastSyncTime(params: {
  owner: SecurityReviewOwner;
  repoFullName?: string;
}): Promise<string | null> {
  try {
    const { owner, repoFullName } = params;
    const ownerConverted = toOwner(owner);

    // Owner-level: read from agent_configs.runtime_state (set by sync jobs).
    // Return null (not MAX(findings)) when runtime_state is missing — falling back to
    // findings would overstate freshness after partial sync failures.
    if (!repoFullName) {
      return await getOwnerLastSyncedAt(ownerConverted);
    }

    // Repo-specific: prefer explicit sync runtime state so clean repositories can
    // show freshness without requiring a finding row. Fall back to finding timestamps
    // while older deployments populate runtime state.
    const syncState = await getSecurityAgentRepositorySyncState(db, ownerConverted, repoFullName);
    if (syncState?.last_succeeded_at) return syncState.last_succeeded_at;

    const findingConditions: SQL[] = [
      ownerFindingPredicate(ownerConverted),
      eq(security_findings.repo_full_name, repoFullName),
    ];

    const result = await db
      .select({ lastSyncedAt: max(security_findings.last_synced_at) })
      .from(security_findings)
      .where(and(...findingConditions));

    return result[0]?.lastSyncedAt ?? null;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getLastSyncTime' },
      extra: { params },
    });
    throw error;
  }
}

export async function getOrphanedRepositoriesWithFindingCounts(params: {
  owner: SecurityReviewOwner;
  accessibleRepoFullNames: string[];
}): Promise<{ repoFullName: string; findingCount: number }[]> {
  try {
    const { owner, accessibleRepoFullNames } = params;
    const ownerConverted = toOwner(owner);

    const reposWithFindings = await db
      .select({
        repoFullName: security_findings.repo_full_name,
        findingCount: count(),
      })
      .from(security_findings)
      .where(ownerFindingPredicate(ownerConverted))
      .groupBy(security_findings.repo_full_name);

    const orphanedRepos = reposWithFindings.filter(
      repo => !accessibleRepoFullNames.includes(repo.repoFullName)
    );

    return orphanedRepos;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getOrphanedRepositoriesWithFindingCounts' },
      extra: { params },
    });
    throw error;
  }
}

/** Findings selected, audited, and deleted per round trip. Keeps memory bounded and
 * keeps each audit insert inside PostgreSQL's bind-parameter limit. */
export const DELETE_FINDINGS_CHUNK_SIZE = 500;

export async function deleteFindingsByRepository(params: {
  owner: SecurityReviewOwner;
  repoFullName: string;
  actor: SecurityFindingAuditHumanActor;
}): Promise<{ deletedCount: number }> {
  try {
    const { owner, repoFullName } = params;
    const ownerConverted = toOwner(owner);

    const conditions = and(
      ownerFindingPredicate(ownerConverted),
      eq(security_findings.repo_full_name, repoFullName)
    );
    if (!conditions) {
      throw new Error('Failed to build finding delete predicate');
    }

    const ownerForAudit = toSecurityFindingAuditOwner(
      ownerConverted.type === 'org'
        ? { organizationId: ownerConverted.id }
        : { userId: ownerConverted.id }
    );
    const ownerKeyPart = securityFindingAuditOwnerKeyPart(ownerForAudit);

    // One transaction for the whole delete: either every finding of the repository
    // is removed with its audit event, or none is. Findings are processed in chunks
    // so memory stays bounded and the audit trail costs one insert per chunk instead
    // of one awaited insert per finding.
    const deletedCount = await db.transaction(async tx => {
      const occurredAt = new Date().toISOString();
      let deleted = 0;

      for (;;) {
        const deletedRows = await tx
          .delete(security_findings)
          .where(
            and(
              conditions,
              inArray(
                security_findings.id,
                tx
                  .select({ id: security_findings.id })
                  .from(security_findings)
                  .where(conditions)
                  .limit(DELETE_FINDINGS_CHUNK_SIZE)
              )
            )
          )
          .returning();

        if (deletedRows.length === 0) break;

        await insertSecurityFindingAuditEvents(
          tx,
          deletedRows.map(finding => ({
            owner: ownerForAudit,
            finding,
            actor: params.actor,
            action: SecurityAuditLogAction.FindingDeleted,
            occurredAt,
            eventKey: deriveSecurityFindingAuditEventKey([
              ownerKeyPart,
              finding.id,
              SecurityAuditLogAction.FindingDeleted,
            ]),
            sourceContext: SecurityFindingAuditSourceContext.Web,
            beforeState: { status: finding.status },
            afterState: { deleted: true },
            metadata: { repo_full_name: repoFullName },
          }))
        );

        deleted += deletedRows.length;

        if (deletedRows.length < DELETE_FINDINGS_CHUNK_SIZE) break;
      }

      return deleted;
    });

    return { deletedCount };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'deleteFindingsByRepository' },
      extra: { params },
    });
    throw error;
  }
}
