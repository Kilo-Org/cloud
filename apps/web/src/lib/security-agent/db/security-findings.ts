import { db } from '@kilocode/web-shared/lib/drizzle';
import { getSecurityAgentRepositorySyncState } from '@kilocode/db';
import { security_findings, agent_configs } from '@kilocode/db/schema';
import {
  eq,
  and,
  desc,
  count,
  sql,
  max,
  or,
  inArray,
  getTableColumns,
  type SQL,
} from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import type { SecurityFinding } from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvents,
  type SecurityFindingAuditHumanActor,
  type SecurityFindingAuditOwner,
} from '@kilocode/worker-utils/security-finding-audit';
import type {
  DependabotAlertRaw,
  SecurityReviewOwner,
  SecurityFindingStatus,
  SecuritySeverity,
  ParsedSecurityFinding,
} from '../core/types';

type SecurityFindingStatusFilter = SecurityFindingStatus | 'closed';

type Owner = { type: 'org'; id: string } | { type: 'user'; id: string };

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

function ownerConflictTarget(owner: Owner): SQL {
  return owner.type === 'org'
    ? sql`(${sql.identifier(security_findings.owned_by_organization_id.name)}, ${sql.identifier(security_findings.repo_full_name.name)}, ${sql.identifier(security_findings.source.name)}, ${sql.identifier(security_findings.source_id.name)}) WHERE ${sql.identifier(security_findings.owned_by_organization_id.name)} IS NOT NULL`
    : sql`(${sql.identifier(security_findings.owned_by_user_id.name)}, ${sql.identifier(security_findings.repo_full_name.name)}, ${sql.identifier(security_findings.source.name)}, ${sql.identifier(security_findings.source_id.name)}) WHERE ${sql.identifier(security_findings.owned_by_user_id.name)} IS NOT NULL`;
}

function toSecurityFindingAuditOwner(owner: Owner): SecurityFindingAuditOwner {
  return owner.type === 'org'
    ? { type: 'organization', organizationId: owner.id }
    : { type: 'user', userId: owner.id };
}

function ownerAuditKeyPart(owner: Owner): string {
  return owner.type === 'org' ? `organization:${owner.id}` : `user:${owner.id}`;
}

type CreateFindingParams = ParsedSecurityFinding & {
  owner: SecurityReviewOwner;
  platformIntegrationId?: string;
  repoFullName: string;
  slaDueAt?: Date;
};

export async function createSecurityFinding(params: CreateFindingParams): Promise<string> {
  try {
    const owner = toOwner(params.owner);

    const [finding] = await db
      .insert(security_findings)
      .values({
        owned_by_organization_id: owner.type === 'org' ? owner.id : null,
        owned_by_user_id: owner.type === 'user' ? owner.id : null,
        platform_integration_id: params.platformIntegrationId || null,
        repo_full_name: params.repoFullName,
        source: params.source,
        source_id: params.source_id,
        severity: params.severity,
        ghsa_id: params.ghsa_id,
        cve_id: params.cve_id,
        package_name: params.package_name,
        package_ecosystem: params.package_ecosystem,
        vulnerable_version_range: params.vulnerable_version_range,
        patched_version: params.patched_version,
        manifest_path: params.manifest_path,
        title: params.title,
        description: params.description,
        status: params.status,
        ignored_reason: params.ignored_reason,
        ignored_by: params.ignored_by,
        fixed_at: params.fixed_at,
        sla_due_at: params.slaDueAt?.toISOString() || null,
        dependabot_html_url: params.dependabot_html_url,
        raw_data: params.raw_data,
        first_detected_at: params.first_detected_at,
        cwe_ids: params.cwe_ids,
        cvss_score: params.cvss_score?.toString() || null,
        dependency_scope: params.dependency_scope,
      })
      .returning({ id: security_findings.id });

    return finding.id;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'createSecurityFinding' },
      extra: { params },
    });
    throw error;
  }
}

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
            WHEN ${security_findings.ignored_reason} LIKE 'superseded:%' THEN ${security_findings.status}
            ELSE EXCLUDED.${sql.identifier(security_findings.status.name)}
          END,
          ${sql.identifier(security_findings.ignored_reason.name)} = CASE
            WHEN ${security_findings.ignored_reason} LIKE 'superseded:%' THEN ${security_findings.ignored_reason}
            ELSE EXCLUDED.${sql.identifier(security_findings.ignored_reason.name)}
          END,
          ${sql.identifier(security_findings.ignored_by.name)} = CASE
            WHEN ${security_findings.ignored_reason} LIKE 'superseded:%' THEN ${security_findings.ignored_by}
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

/**
 * GitHub sometimes creates a new Dependabot alert (new alert number) for the
 * same GHSA/package/manifest when an advisory is updated. Keep the newest
 * alert open and mark older duplicates as ignored with a superseded reference.
 */
export type SupersedeResult = { count: number; supersededFindingIds: string[] };

export async function supersedeDuplicateFindings(
  repoFullName: string,
  securityOwner: SecurityReviewOwner
): Promise<SupersedeResult> {
  try {
    const owner = toOwner(securityOwner);
    const ownerPartitionColumn =
      owner.type === 'org'
        ? security_findings.owned_by_organization_id
        : security_findings.owned_by_user_id;
    const { rows } = await db.execute<{ id: string }>(sql`
    WITH ranked AS (
      SELECT
        ${security_findings.id} AS id,
        ROW_NUMBER() OVER (
          PARTITION BY ${ownerPartitionColumn},
                       ${security_findings.repo_full_name},
                       ${security_findings.source},
                       ${security_findings.ghsa_id},
                       ${security_findings.package_name},
                       ${security_findings.manifest_path}
          ORDER BY CASE WHEN ${security_findings.source_id} ~ '^[0-9]+$' THEN ${security_findings.source_id}::int ELSE 0 END DESC
        ) AS rn,
        FIRST_VALUE(${security_findings.id}) OVER (
          PARTITION BY ${ownerPartitionColumn},
                       ${security_findings.repo_full_name},
                       ${security_findings.source},
                       ${security_findings.ghsa_id},
                       ${security_findings.package_name},
                       ${security_findings.manifest_path}
          ORDER BY CASE WHEN ${security_findings.source_id} ~ '^[0-9]+$' THEN ${security_findings.source_id}::int ELSE 0 END DESC
        ) AS canonical_id
      FROM ${security_findings}
      WHERE ${security_findings.repo_full_name} = ${repoFullName}
        AND ${ownerFindingPredicate(owner)}
        AND ${security_findings.source} = 'dependabot'
        AND ${security_findings.ghsa_id} IS NOT NULL
        AND ${security_findings.status} = 'open'
    ),
    superseded AS (
      UPDATE ${security_findings}
      SET
        ${sql.identifier(security_findings.status.name)} = 'ignored',
        ${sql.identifier(security_findings.ignored_reason.name)} = 'superseded:' || ranked.canonical_id,
        ${sql.identifier(security_findings.ignored_by.name)} = 'system',
        ${sql.identifier(security_findings.updated_at.name)} = now()
      FROM ranked
      WHERE ${security_findings.id} = ranked.id
        AND ranked.rn > 1
      RETURNING ${security_findings.id}
    )
    SELECT id FROM superseded
  `);

    const supersededFindingIds = rows.map(r => r.id);
    return { count: supersededFindingIds.length, supersededFindingIds };
  } catch (error) {
    captureException(error, {
      tags: { operation: 'supersedeDuplicateFindings' },
      extra: { repoFullName, securityOwner },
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

type OutcomeFilter =
  | 'all'
  | 'not_analyzed'
  | 'analyzing'
  | 'failed'
  | 'exploitable'
  | 'not_exploitable'
  | 'safe_to_dismiss'
  | 'needs_review'
  | 'triage_complete'
  | 'fixed'
  | 'dismissed';

type ListFindingsParams = {
  owner: SecurityReviewOwner;
  limit?: number;
  offset?: number;
  status?: SecurityFindingStatusFilter;
  severity?: SecuritySeverity;
  repoFullName?: string;
  packageName?: string;
  outcomeFilter?: OutcomeFilter;
  overdue?: boolean;
  sortBy?: 'severity_desc' | 'severity_asc' | 'sla_due_at_asc';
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

    const conditions: Array<SQL | undefined> = [];

    if (ownerConverted.type === 'org') {
      conditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      conditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }

    if (status) {
      if (status === 'closed') {
        conditions.push(
          or(eq(security_findings.status, 'fixed'), eq(security_findings.status, 'ignored'))
        );
      } else {
        conditions.push(eq(security_findings.status, status));
      }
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
      switch (outcomeFilter) {
        case 'not_analyzed':
          conditions.push(sql`${security_findings.analysis_status} IS NULL`);
          break;
        case 'analyzing':
          conditions.push(
            or(
              eq(security_findings.analysis_status, 'pending'),
              eq(security_findings.analysis_status, 'running')
            )
          );
          break;
        case 'failed':
          conditions.push(eq(security_findings.analysis_status, 'failed'));
          break;
        case 'exploitable':
          conditions.push(eq(security_findings.status, 'open'));
          conditions.push(eq(security_findings.analysis_status, 'completed'));
          conditions.push(
            sql`(${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'true'`
          );
          break;
        case 'not_exploitable':
          conditions.push(eq(security_findings.status, 'open'));
          conditions.push(eq(security_findings.analysis_status, 'completed'));
          conditions.push(
            sql`(${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'false'`
          );
          break;
        case 'safe_to_dismiss':
          conditions.push(eq(security_findings.status, 'open'));
          conditions.push(eq(security_findings.analysis_status, 'completed'));
          conditions.push(
            sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'dismiss'`
          );
          // Exclude findings where sandbox has a definitive result, since
          // getOutcome() gives sandbox priority over triage. Without this a
          // finding triaged as "dismiss" but sandbox-confirmed as exploitable
          // would appear under "Safe to Dismiss" yet display as "Exploitable".
          conditions.push(
            sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`
          );
          break;
        case 'needs_review':
          conditions.push(eq(security_findings.status, 'open'));
          conditions.push(eq(security_findings.analysis_status, 'completed'));
          conditions.push(
            sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'manual_review'`
          );
          // Same as safe_to_dismiss: exclude findings where sandbox overrides triage.
          conditions.push(
            sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`
          );
          break;
        case 'triage_complete':
          // Triage done but no sandbox analysis yet; matches TriageSuggestedActionSchema = 'analyze_codebase'.
          // Coupled with OutcomeFilterSchema and getOutcome() in SecurityFindingRow.tsx.
          conditions.push(eq(security_findings.status, 'open'));
          conditions.push(eq(security_findings.analysis_status, 'completed'));
          conditions.push(
            sql`((${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') IS NULL OR (${security_findings.analysis}->'sandboxAnalysis'->>'isExploitable') = 'unknown')`
          );
          conditions.push(
            sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'analyze_codebase'`
          );
          break;
        case 'fixed':
          conditions.push(eq(security_findings.status, 'fixed'));
          break;
        case 'dismissed':
          conditions.push(eq(security_findings.status, 'ignored'));
          break;
      }
    }

    const whereClause = and(...conditions);

    const severityOrder = sql`CASE ${security_findings.severity}
      WHEN 'critical' THEN 1
      WHEN 'high' THEN 2
      WHEN 'medium' THEN 3
      WHEN 'low' THEN 4
      ELSE 5
    END`;

    const severityOrderReversed = sql`CASE ${security_findings.severity}
      WHEN 'low' THEN 1
      WHEN 'medium' THEN 2
      WHEN 'high' THEN 3
      WHEN 'critical' THEN 4
      ELSE 0
    END`;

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

    const filteredSeverityOrder = sql`CASE ${filtered.severity}
      WHEN 'critical' THEN 1
      WHEN 'high' THEN 2
      WHEN 'medium' THEN 3
      WHEN 'low' THEN 4
      ELSE 5
    END`;

    const filteredSeverityOrderReversed = sql`CASE ${filtered.severity}
      WHEN 'low' THEN 1
      WHEN 'medium' THEN 2
      WHEN 'high' THEN 3
      WHEN 'critical' THEN 4
      ELSE 0
    END`;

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

export async function countSecurityFindings(params: {
  owner: SecurityReviewOwner;
  status?: SecurityFindingStatusFilter;
  severity?: SecuritySeverity;
  repoFullName?: string;
}): Promise<number> {
  try {
    const { owner, status, severity, repoFullName } = params;
    const ownerConverted = toOwner(owner);

    const conditions: Array<SQL | undefined> = [];

    if (ownerConverted.type === 'org') {
      conditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      conditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }

    if (status) {
      if (status === 'closed') {
        conditions.push(
          or(eq(security_findings.status, 'fixed'), eq(security_findings.status, 'ignored'))
        );
      } else {
        conditions.push(eq(security_findings.status, status));
      }
    }
    if (severity) {
      conditions.push(eq(security_findings.severity, severity));
    }
    if (repoFullName) {
      conditions.push(eq(security_findings.repo_full_name, repoFullName));
    }

    const result = await db
      .select({ count: count() })
      .from(security_findings)
      .where(and(...conditions));

    return result[0]?.count || 0;
  } catch (error) {
    captureException(error, {
      tags: { operation: 'countSecurityFindings' },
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

    const baseConditions = [];

    if (ownerConverted.type === 'org') {
      baseConditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      baseConditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }

    if (repoFullName) {
      baseConditions.push(eq(security_findings.repo_full_name, repoFullName));
    }

    if (status) {
      if (status === 'closed') {
        baseConditions.push(
          or(eq(security_findings.status, 'fixed'), eq(security_findings.status, 'ignored'))
        );
      } else {
        baseConditions.push(eq(security_findings.status, status));
      }
    }

    const [counts] = await db
      .select({
        critical:
          sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = 'critical')`.mapWith(
            Number
          ),
        high: sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = 'high')`.mapWith(
          Number
        ),
        medium:
          sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = 'medium')`.mapWith(
            Number
          ),
        low: sql<number>`count(*) FILTER (WHERE ${security_findings.severity} = 'low')`.mapWith(
          Number
        ),
        open: sql<number>`count(*) FILTER (WHERE ${security_findings.status} = 'open')`.mapWith(
          Number
        ),
        fixed: sql<number>`count(*) FILTER (WHERE ${security_findings.status} = 'fixed')`.mapWith(
          Number
        ),
        ignored:
          sql<number>`count(*) FILTER (WHERE ${security_findings.status} = 'ignored')`.mapWith(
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

export async function getRepositoriesWithFindings(owner: SecurityReviewOwner): Promise<string[]> {
  try {
    const ownerConverted = toOwner(owner);

    const condition =
      ownerConverted.type === 'org'
        ? eq(security_findings.owned_by_organization_id, ownerConverted.id)
        : eq(security_findings.owned_by_user_id, ownerConverted.id);

    const repos = await db
      .selectDistinct({ repo_full_name: security_findings.repo_full_name })
      .from(security_findings)
      .where(condition);

    return repos.map(r => r.repo_full_name);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'getRepositoriesWithFindings' },
      extra: { owner },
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

    const findingConditions: SQL[] = [];
    if (ownerConverted.type === 'org') {
      findingConditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      findingConditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }
    findingConditions.push(eq(security_findings.repo_full_name, repoFullName));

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

    const conditions: SQL[] = [];

    if (ownerConverted.type === 'org') {
      conditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      conditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }

    const reposWithFindings = await db
      .select({
        repoFullName: security_findings.repo_full_name,
        findingCount: count(),
      })
      .from(security_findings)
      .where(and(...conditions))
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

    const conditions: SQL[] = [];

    if (ownerConverted.type === 'org') {
      conditions.push(eq(security_findings.owned_by_organization_id, ownerConverted.id));
    } else {
      conditions.push(eq(security_findings.owned_by_user_id, ownerConverted.id));
    }

    conditions.push(eq(security_findings.repo_full_name, repoFullName));

    const ownerForAudit = toSecurityFindingAuditOwner(ownerConverted);
    const ownerKeyPart = ownerAuditKeyPart(ownerConverted);

    // One transaction for the whole delete: either every finding of the repository
    // is removed with its audit event, or none is. Findings are processed in chunks
    // so memory stays bounded and the audit trail costs one insert per chunk instead
    // of one awaited insert per finding.
    const deletedCount = await db.transaction(async tx => {
      const occurredAt = new Date().toISOString();
      let deleted = 0;

      for (;;) {
        const findings = await tx
          .select()
          .from(security_findings)
          .where(and(...conditions))
          .limit(DELETE_FINDINGS_CHUNK_SIZE);

        if (findings.length === 0) break;

        await insertSecurityFindingAuditEvents(
          tx,
          findings.map(finding => ({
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

        const deletedRows = await tx
          .delete(security_findings)
          .where(
            and(
              ...conditions,
              inArray(
                security_findings.id,
                findings.map(finding => finding.id)
              )
            )
          )
          .returning({ id: security_findings.id });

        deleted += deletedRows.length;

        if (findings.length < DELETE_FINDINGS_CHUNK_SIZE) break;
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
