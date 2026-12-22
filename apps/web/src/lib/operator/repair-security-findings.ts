import 'server-only';

import { and, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  security_analysis_queue,
  security_findings,
  type SecurityFinding,
} from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
} from '@kilocode/worker-utils/security-finding-audit';
import { type OperatorBatchContext, type OperatorBatchResult } from '@/lib/operator/operator-route';

const REPO_FULL_NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

const FindingRenameItemSchema = z
  .strictObject({
    findingId: z.string().uuid(),
    expectedRepoFullName: z.string().regex(REPO_FULL_NAME_RE).max(256),
    targetRepoFullName: z.string().regex(REPO_FULL_NAME_RE).max(256),
    targetProviderRepositoryId: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .max(32),
  })
  .refine(
    item => item.expectedRepoFullName !== item.targetRepoFullName,
    'targetRepoFullName must differ from expectedRepoFullName'
  );

export const RepairSecurityFindingsArgsSchema = z
  .strictObject({
    ownerUserId: z.string().min(1).max(256).optional(),
    ownerOrganizationId: z.string().uuid().optional(),
    closeWithdrawnFindingIds: z.array(z.string().uuid()).max(100).default([]),
    renames: z.array(FindingRenameItemSchema).max(100).default([]),
  })
  .superRefine((args, ctx) => {
    const hasUser = args.ownerUserId !== undefined;
    const hasOrg = args.ownerOrganizationId !== undefined;
    if (hasUser === hasOrg) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Specify exactly one of ownerUserId or ownerOrganizationId',
      });
    }
    if (args.closeWithdrawnFindingIds.length === 0 && args.renames.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Specify at least one finding to close or rename',
      });
    }
    const renameIds = new Set<string>();
    for (const item of args.renames) {
      if (renameIds.has(item.findingId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Duplicate findingId in renames',
        });
        break;
      }
      renameIds.add(item.findingId);
    }
  });

export type RepairSecurityFindingsArgs = z.infer<typeof RepairSecurityFindingsArgsSchema>;

type RepairOwner =
  | { type: 'user'; userId: string }
  | { type: 'organization'; organizationId: string };

function resolveOwner(args: RepairSecurityFindingsArgs): RepairOwner {
  if (args.ownerOrganizationId !== undefined) {
    return { type: 'organization', organizationId: args.ownerOrganizationId };
  }
  return { type: 'user', userId: args.ownerUserId ?? '' };
}

function ownerCondition(owner: RepairOwner) {
  return owner.type === 'organization'
    ? eq(security_findings.owned_by_organization_id, owner.organizationId)
    : eq(security_findings.owned_by_user_id, owner.userId);
}

/**
 * Bounded, owner-scoped repair for Dependabot security findings that were stuck open after
 * upstream advisory withdrawal (HTTP 410) or retained stale repository names after a rename.
 *
 * - `dry-run` performs read-only queries and returns exact eligible/skipped counts.
 * - `apply` runs inside one database transaction, preserving repository-ID provenance
 *   (refusing to overwrite a conflicting non-null `provider_repository_id` or collide with an
 *   existing finding at the target repository) and recording `security_audit_log` entries.
 */
export async function runRepairSecurityFindingsBatch(
  context: OperatorBatchContext<RepairSecurityFindingsArgs>
): Promise<OperatorBatchResult> {
  const owner = resolveOwner(context.args);
  const closeIds = [...new Set(context.args.closeWithdrawnFindingIds)];
  const renames = context.args.renames;
  const allIds = [...new Set([...closeIds, ...renames.map(item => item.findingId)])];

  const counts = {
    close_requested: closeIds.length,
    close_eligible: 0,
    close_updated: 0,
    close_skipped_not_found: 0,
    close_skipped_not_open: 0,
    close_skipped_concurrent_change: 0,
    rename_requested: renames.length,
    rename_eligible: 0,
    rename_updated: 0,
    rename_skipped_not_found: 0,
    rename_skipped_repo_mismatch: 0,
    rename_skipped_provider_id_mismatch: 0,
    rename_skipped_conflict: 0,
    rename_skipped_concurrent_change: 0,
  };

  if (allIds.length === 0) {
    return { nextCursor: null, counts };
  }

  const execute = async (tx: DrizzleConnection) => {
    const rows = await tx
      .select()
      .from(security_findings)
      .where(
        and(
          ownerCondition(owner),
          eq(security_findings.source, 'dependabot'),
          inArray(security_findings.id, allIds)
        )
      );
    const byId = new Map<string, SecurityFinding>(rows.map(row => [row.id, row]));

    if (context.mode === 'apply') {
      const openCloseIds = closeIds.filter(id => byId.get(id)?.status === 'open');
      if (openCloseIds.length > 0) {
        // Transition queued/pending analysis rows before locking any security_findings row
        // (including combined rename+close findings) to match the analysis lifecycle's lock order
        // (queue row first, then finding row) and preserve reopen_requeue_count.
        await tx
          .update(security_analysis_queue)
          .set({
            queue_status: 'completed',
            failure_code: 'SKIPPED_NO_LONGER_ELIGIBLE',
            claim_token: null,
            claimed_at: null,
            claimed_by_job_id: null,
            updated_at: new Date().toISOString(),
          })
          .where(
            and(
              inArray(security_analysis_queue.finding_id, openCloseIds),
              inArray(security_analysis_queue.queue_status, ['queued', 'pending'])
            )
          );
      }
    }

    // Evaluate and apply renames before closes so any finding that is both renamed and closed
    // records its updated repository coordinates in the close audit snapshot.
    const plannedRepoTargets = new Set<string>();
    const plannedProviderTargets = new Set<string>();
    const vacatedFindingIds = new Set<string>();
    for (const item of renames) {
      const existing = byId.get(item.findingId);
      if (!existing) {
        counts.rename_skipped_not_found += 1;
        continue;
      }
      if (existing.repo_full_name !== item.expectedRepoFullName) {
        counts.rename_skipped_repo_mismatch += 1;
        continue;
      }
      if (
        existing.provider_repository_id !== null &&
        existing.provider_repository_id !== item.targetProviderRepositoryId
      ) {
        counts.rename_skipped_provider_id_mismatch += 1;
        continue;
      }

      const repoTargetKey = `${item.targetRepoFullName}\0${existing.source}\0${existing.source_id}`;
      const providerTargetKey = `${item.targetProviderRepositoryId}\0${existing.source}\0${existing.source_id}`;
      if (plannedRepoTargets.has(repoTargetKey) || plannedProviderTargets.has(providerTargetKey)) {
        counts.rename_skipped_conflict += 1;
        continue;
      }

      const [conflict] = await tx
        .select({ id: security_findings.id })
        .from(security_findings)
        .where(
          and(
            ownerCondition(owner),
            or(
              eq(security_findings.repo_full_name, item.targetRepoFullName),
              eq(security_findings.provider_repository_id, item.targetProviderRepositoryId)
            ),
            eq(security_findings.source, existing.source),
            eq(security_findings.source_id, existing.source_id),
            sql`${security_findings.id} <> ${existing.id}`,
            ...(vacatedFindingIds.size > 0
              ? [notInArray(security_findings.id, [...vacatedFindingIds])]
              : [])
          )
        )
        .limit(1);
      if (conflict) {
        counts.rename_skipped_conflict += 1;
        continue;
      }

      if (context.mode !== 'apply') {
        vacatedFindingIds.add(existing.id);
        plannedRepoTargets.add(repoTargetKey);
        plannedProviderTargets.add(providerTargetKey);
        counts.rename_eligible += 1;
        continue;
      }

      const nextHtmlUrl =
        existing.dependabot_html_url !== null
          ? `https://github.com/${item.targetRepoFullName}/security/dependabot/${existing.source_id}`
          : null;
      const updated = await tx.execute<{ id: string }>(sql`
        UPDATE ${security_findings}
        SET
          ${sql.identifier(security_findings.repo_full_name.name)} = ${item.targetRepoFullName},
          ${sql.identifier(security_findings.provider_repository_id.name)} = ${item.targetProviderRepositoryId},
          ${sql.identifier(security_findings.dependabot_html_url.name)} = ${nextHtmlUrl},
          ${sql.identifier(security_findings.updated_at.name)} = now()
        WHERE ${security_findings.id} = ${existing.id}
          AND ${ownerCondition(owner)}
          AND ${security_findings.source} = 'dependabot'
          AND ${security_findings.repo_full_name} = ${item.expectedRepoFullName}
          AND (${security_findings.provider_repository_id} IS NULL OR ${security_findings.provider_repository_id} = ${item.targetProviderRepositoryId})
          AND NOT EXISTS (
            SELECT 1
            FROM ${security_findings} AS holder
            WHERE (
                holder.repo_full_name = ${item.targetRepoFullName}
                OR holder.provider_repository_id = ${item.targetProviderRepositoryId}
              )
              AND holder.source = ${security_findings.source}
              AND holder.source_id = ${security_findings.source_id}
              AND holder.owned_by_user_id IS NOT DISTINCT FROM ${security_findings.owned_by_user_id}
              AND holder.owned_by_organization_id IS NOT DISTINCT FROM ${security_findings.owned_by_organization_id}
              AND holder.id <> ${security_findings.id}
          )
        RETURNING ${security_findings.id} AS id
      `);
      if (updated.rows.length === 1) {
        plannedRepoTargets.add(repoTargetKey);
        plannedProviderTargets.add(providerTargetKey);
        counts.rename_eligible += 1;
        counts.rename_updated += 1;
        byId.set(existing.id, {
          ...existing,
          repo_full_name: item.targetRepoFullName,
          provider_repository_id: item.targetProviderRepositoryId,
          dependabot_html_url: nextHtmlUrl,
        });
      } else {
        counts.rename_skipped_concurrent_change += 1;
      }
    }

    const auditOwner = toSecurityFindingAuditOwner(
      owner.type === 'organization'
        ? { organizationId: owner.organizationId }
        : { userId: owner.userId }
    );
    const keyOwnerPart = securityFindingAuditOwnerKeyPart(auditOwner);

    for (const findingId of closeIds) {
      const existing = byId.get(findingId);
      if (!existing) {
        counts.close_skipped_not_found += 1;
        continue;
      }
      if (existing.status !== 'open') {
        counts.close_skipped_not_open += 1;
        continue;
      }

      if (context.mode !== 'apply') {
        counts.close_eligible += 1;
        continue;
      }

      const occurredAt = new Date().toISOString();
      const updated = await tx
        .update(security_findings)
        .set({
          status: 'ignored',
          ignored_reason: 'withdrawn',
          ignored_by: 'dependabot:withdrawn',
          analysis_status: sql`CASE WHEN ${security_findings.analysis_status} = 'pending' THEN NULL ELSE ${security_findings.analysis_status} END`,
          updated_at: occurredAt,
        })
        .where(
          and(
            eq(security_findings.id, existing.id),
            ownerCondition(owner),
            eq(security_findings.source, 'dependabot'),
            eq(security_findings.status, 'open')
          )
        )
        .returning({ id: security_findings.id });

      if (updated.length !== 1) {
        counts.close_skipped_concurrent_change += 1;
        continue;
      }
      counts.close_eligible += 1;

      await insertSecurityFindingAuditEvent(tx, {
        owner: auditOwner,
        finding: { ...existing, status: 'ignored' },
        actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
        action: SecurityAuditLogAction.FindingStatusChange,
        occurredAt,
        eventKey: deriveSecurityFindingAuditEventKey([
          keyOwnerPart,
          existing.id,
          SecurityAuditLogAction.FindingStatusChange,
          'operator_withdrawn_cleanup',
          occurredAt,
        ]),
        sourceContext: SecurityFindingAuditSourceContext.Web,
        beforeState: { status: 'open' },
        afterState: { status: 'ignored', reason_code: 'withdrawn' },
        metadata: {
          source: 'dependabot',
          repo_full_name: existing.repo_full_name,
          source_alert_number: existing.source_id,
          reason: 'github_alert_withdrawn',
        },
      });

      counts.close_updated += 1;
    }
  };

  if (context.mode === 'apply') {
    await db.transaction(async tx => {
      await execute(tx);
    });
  } else {
    await execute(db);
  }

  return { nextCursor: null, counts };
}
