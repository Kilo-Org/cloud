import { z } from 'zod';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import { security_findings } from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  SECURITY_FINDING_DB_STATUSES,
  SECURITY_FINDING_SUPERSEDED_REASON_PREFIX,
  SecuritySeveritySchema,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvents,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditBatchWriterDb,
  type SecurityFindingAuditEventFinding,
  type SecurityFindingAuditEventInput,
} from '@kilocode/worker-utils/security-finding-audit';
import {
  isOrgSecurityOwner,
  type SecurityReviewOwner,
} from '@kilocode/worker-utils/security-auto-analysis-policy';

export type SecurityFindingSupersessionOwner = SecurityReviewOwner;

export const SUPERSEDED_AUDIT_EVENT_BATCH_SIZE = 500;

const securityFindingStatusSchema = z.enum(SECURITY_FINDING_DB_STATUSES);
export const securitySeveritySchema = SecuritySeveritySchema;

export const dbTimestampSchema = z
  .union([z.string(), z.date()])
  .transform(value =>
    value instanceof Date ? value.toISOString() : new Date(value).toISOString()
  );
const nullableDbTimestampSchema = dbTimestampSchema.nullable();

export const upsertSecurityFindingResultSchema = z.object({
  findingId: z.string().uuid(),
  wasInserted: z.boolean(),
  previousStatus: securityFindingStatusSchema.nullable(),
  previousSeverity: securitySeveritySchema.nullable(),
  effectiveStatus: securityFindingStatusSchema,
  effectiveSeverity: securitySeveritySchema,
  findingCreatedAt: dbTimestampSchema,
  ownedByUserId: z.string().nullable(),
  ownedByOrganizationId: z.string().uuid().nullable(),
  source: z.string(),
  sourceId: z.string(),
  repoFullName: z.string(),
  title: z.string(),
  packageName: z.string(),
  packageEcosystem: z.string(),
  manifestPath: z.string().nullable(),
  patchedVersion: z.string().nullable(),
  ghsaId: z.string().nullable(),
  cveId: z.string().nullable(),
  cweIds: z.array(z.string()).nullable(),
  cvssScore: z.union([z.string(), z.number()]).nullable(),
  dependabotHtmlUrl: z.string().nullable(),
  firstDetectedAt: dbTimestampSchema,
  fixedAt: nullableDbTimestampSchema,
  slaDueAt: nullableDbTimestampSchema,
});
export type UpsertSecurityFindingResult = z.infer<typeof upsertSecurityFindingResultSchema>;

export const supersededSecurityFindingResultSchema = upsertSecurityFindingResultSchema.extend({
  canonicalFindingId: z.string().uuid(),
});
export type SupersededSecurityFindingResult = z.infer<typeof supersededSecurityFindingResultSchema>;

export function findingOwnerPredicate(owner: SecurityFindingSupersessionOwner) {
  if (isOrgSecurityOwner(owner)) {
    return eq(security_findings.owned_by_organization_id, owner.organizationId);
  }
  return eq(security_findings.owned_by_user_id, owner.userId);
}

export function findingOwnerPartitionColumn(owner: SecurityFindingSupersessionOwner) {
  return isOrgSecurityOwner(owner)
    ? security_findings.owned_by_organization_id
    : security_findings.owned_by_user_id;
}

export function toAuditEventFinding(
  upserted: UpsertSecurityFindingResult
): SecurityFindingAuditEventFinding {
  return {
    id: upserted.findingId,
    owned_by_user_id: upserted.ownedByUserId,
    owned_by_organization_id: upserted.ownedByOrganizationId,
    source: upserted.source,
    source_id: upserted.sourceId,
    repo_full_name: upserted.repoFullName,
    title: upserted.title,
    severity: upserted.effectiveSeverity,
    status: upserted.effectiveStatus,
    package_name: upserted.packageName,
    package_ecosystem: upserted.packageEcosystem,
    manifest_path: upserted.manifestPath,
    patched_version: upserted.patchedVersion,
    ghsa_id: upserted.ghsaId,
    cve_id: upserted.cveId,
    cwe_ids: upserted.cweIds,
    cvss_score: upserted.cvssScore,
    dependabot_html_url: upserted.dependabotHtmlUrl,
    first_detected_at: upserted.firstDetectedAt,
    fixed_at: upserted.fixedAt,
    sla_due_at: upserted.slaDueAt,
  };
}

export function buildSupersedeDuplicateFindingsQuery(
  repoFullNames: string[],
  owner: SecurityFindingSupersessionOwner
): SQL {
  const ownerPartitionColumn = findingOwnerPartitionColumn(owner);
  return sql`
      WITH ranked AS (
        SELECT
          ${security_findings.id} AS id,
          ${security_findings.status} AS previous_status,
          ${security_findings.severity} AS previous_severity,
          ROW_NUMBER() OVER (
            PARTITION BY ${ownerPartitionColumn},
                         ${security_findings.repo_full_name},
                         ${security_findings.provider_repository_id},
                         ${security_findings.source},
                         ${security_findings.ghsa_id},
                         ${security_findings.package_name},
                         ${security_findings.manifest_path}
            ORDER BY CASE
              WHEN ${security_findings.source_id} ~ '^[0-9]+$' THEN ${security_findings.source_id}::int
              ELSE 0
            END DESC
          ) AS rn,
          FIRST_VALUE(${security_findings.id}) OVER (
            PARTITION BY ${ownerPartitionColumn},
                         ${security_findings.repo_full_name},
                         ${security_findings.provider_repository_id},
                         ${security_findings.source},
                         ${security_findings.ghsa_id},
                         ${security_findings.package_name},
                         ${security_findings.manifest_path}
            ORDER BY CASE
              WHEN ${security_findings.source_id} ~ '^[0-9]+$' THEN ${security_findings.source_id}::int
              ELSE 0
            END DESC
          ) AS canonical_id
        FROM ${security_findings}
        WHERE ${inArray(security_findings.repo_full_name, repoFullNames)}
          AND ${findingOwnerPredicate(owner)}
          AND ${security_findings.source} = 'dependabot'
          AND ${security_findings.ghsa_id} IS NOT NULL
          AND ${security_findings.status} = 'open'
      ),
      superseded AS (
        UPDATE ${security_findings}
        SET
          ${sql.identifier(security_findings.status.name)} = 'ignored',
          ${sql.identifier(security_findings.ignored_reason.name)} = ${SECURITY_FINDING_SUPERSEDED_REASON_PREFIX}::text || ranked.canonical_id,
          ${sql.identifier(security_findings.ignored_by.name)} = 'system',
          ${sql.identifier(security_findings.updated_at.name)} = now()
        FROM ranked
        WHERE ${security_findings.id} = ranked.id
          AND ranked.rn > 1
        RETURNING
          ${security_findings.id} AS "findingId",
          false AS "wasInserted",
          ranked.previous_status AS "previousStatus",
          ranked.previous_severity AS "previousSeverity",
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
          ${security_findings.sla_due_at} AS "slaDueAt",
          ranked.canonical_id AS "canonicalFindingId"
      )
      SELECT * FROM superseded
    `;
}

export function buildSupersededFindingAuditEvent(params: {
  owner: SecurityFindingSupersessionOwner;
  finding: SupersededSecurityFindingResult;
  occurredAt: string;
}): SecurityFindingAuditEventInput {
  const { owner, finding, occurredAt } = params;
  return {
    owner: toSecurityFindingAuditOwner(owner),
    finding: toAuditEventFinding(finding),
    actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    action: SecurityAuditLogAction.FindingSuperseded,
    occurredAt,
    eventKey: deriveSecurityFindingAuditEventKey([
      securityFindingAuditOwnerKeyPart(owner),
      finding.findingId,
      SecurityAuditLogAction.FindingSuperseded,
      finding.canonicalFindingId,
    ]),
    sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
    snapshotExtras: { canonical_finding_id: finding.canonicalFindingId },
    beforeState: { status: finding.previousStatus ?? 'open' },
    afterState: {
      status: finding.effectiveStatus,
      reason_code: 'superseded',
      canonical_finding_id: finding.canonicalFindingId,
    },
    metadata: {
      repo_full_name: finding.repoFullName,
      source_alert_number: finding.sourceId,
    },
  };
}

export async function supersedeDuplicateFindingsInRepositories(
  db: Pick<WorkerDb, 'execute'> & SecurityFindingAuditBatchWriterDb,
  params: {
    owner: SecurityFindingSupersessionOwner;
    repoFullNames: string[];
  }
): Promise<SupersededSecurityFindingResult[]> {
  const result = await db.execute<Record<string, unknown>>(
    buildSupersedeDuplicateFindingsQuery(params.repoFullNames, params.owner)
  );
  const superseded = result.rows.map(row => supersededSecurityFindingResultSchema.parse(row));
  if (superseded.length === 0) return superseded;
  const occurredAt = new Date().toISOString();
  for (let index = 0; index < superseded.length; index += SUPERSEDED_AUDIT_EVENT_BATCH_SIZE) {
    const batch = superseded.slice(index, index + SUPERSEDED_AUDIT_EVENT_BATCH_SIZE);
    await insertSecurityFindingAuditEvents(
      db,
      batch.map(finding =>
        buildSupersededFindingAuditEvent({ owner: params.owner, finding, occurredAt })
      )
    );
  }
  return superseded;
}
