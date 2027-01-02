/**
 * Auto-Dismiss Service
 *
 * Handles automatic dismissal of security findings based on analysis results.
 * Auto-dismiss is OFF by default and must be explicitly enabled per-organization.
 *
 * Unified auto-dismiss logic:
 * - After Tier 1 triage: dismiss only when no sandbox is needed and confidence meets policy
 * - After Tier 2 sandbox: dismiss only when analysis says not exploitable and recommends dismissal
 */

import 'server-only';
import pLimit from 'p-limit';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { security_findings, type SecurityFinding } from '@kilocode/db/schema';
import { and, asc, count, eq, gt, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { trackSecurityAgentAutoDismiss } from '../posthog-tracking';
import { getSecurityAgentConfig } from '../db/security-config';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import {
  dismissDependabotAlert,
  dismissDependabotAlertByRepositoryId,
} from '../github/dependabot-api';
import type { Owner } from '@/lib/code-reviews/core';
import type {
  SecurityAgentConfig,
  SecurityFindingAnalysis,
  SecurityReviewOwner,
} from '../core/types';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  insertSecurityFindingAuditEvents,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditActor,
  type SecurityFindingAuditHumanActor,
} from '@kilocode/worker-utils/security-finding-audit';
import { parseDependabotDismissalTarget } from '@kilocode/worker-utils/dependabot-dismissal-target';
import { canAutoDismissExtraction } from '@kilocode/worker-utils/security-auto-analysis-policy';

const log = sentryLogger('security-agent:auto-dismiss', 'info');
const logError = sentryLogger('security-agent:auto-dismiss', 'error');
const TRIAGE_CONFIDENCES = ['high', 'medium', 'low'] as const;

const AUTO_DISMISS_CONCURRENCY = 5;
// Bound in-flight + queued provider writebacks so DB paging cannot outrun the
// writeback queue and retain an unbounded backlog in memory.
const AUTO_DISMISS_MAX_PENDING_WRITEBACKS = AUTO_DISMISS_CONCURRENCY * 4;
const AUTO_DISMISS_BATCH_SIZE = 100;

type TriageConfidence = (typeof TRIAGE_CONFIDENCES)[number];

function isTriageConfidence(value: unknown): value is TriageConfidence {
  return TRIAGE_CONFIDENCES.includes(value as TriageConfidence);
}

/**
 * Whether a triage confidence level meets the configured auto-dismiss threshold.
 * 'low' accepts every confidence, 'medium' rejects 'low', 'high' accepts only 'high'.
 * An unknown threshold never meets the threshold.
 */
function meetsAutoDismissConfidenceThreshold(
  threshold: SecurityAgentConfig['auto_dismiss_confidence_threshold'],
  confidence: TriageConfidence
): boolean {
  switch (threshold) {
    case 'low':
      return true;
    case 'medium':
      return confidence !== 'low';
    case 'high':
      return confidence === 'high';
    default:
      return false;
  }
}

/**
 * Narrow a SecurityReviewOwner into a discriminated owner identity.
 * Every owner-shaped derivation (config owner, audit owner, audit event key,
 * finding predicate, analytics organization id) derives from this result.
 */
function ownerIdentity(
  owner: SecurityReviewOwner
): { type: 'organization'; id: string } | { type: 'user'; id: string } {
  if ('organizationId' in owner && owner.organizationId) {
    return { type: 'organization', id: owner.organizationId };
  }
  if ('userId' in owner && owner.userId) {
    return { type: 'user', id: owner.userId };
  }
  throw new Error('Invalid owner: must have either organizationId or userId');
}

/**
 * Convert SecurityReviewOwner + userId to Owner format for config lookups.
 * The userId represents the user performing the action (needed for audit/permissions).
 */
function toOwner(securityOwner: SecurityReviewOwner, userId: string): Owner {
  const identity = ownerIdentity(securityOwner);
  return identity.type === 'organization'
    ? { type: 'org', id: identity.id, userId }
    : { type: 'user', id: identity.id, userId: identity.id };
}

function ownerFindingCondition(owner: SecurityReviewOwner) {
  const identity = ownerIdentity(owner);
  return identity.type === 'organization'
    ? eq(security_findings.owned_by_organization_id, identity.id)
    : eq(security_findings.owned_by_user_id, identity.id);
}

/** Organization id for analytics events, or undefined for user-owned owners. */
function ownerOrganizationId(owner: Owner): string | undefined {
  return owner.type === 'org' ? owner.id : undefined;
}

function autoDismissCandidateCondition(owner: Owner) {
  return and(
    owner.type === 'org'
      ? eq(security_findings.owned_by_organization_id, owner.id)
      : eq(security_findings.owned_by_user_id, owner.id),
    eq(security_findings.status, 'open'),
    eq(security_findings.analysis_status, 'completed'),
    sql`(${security_findings.analysis}->'triage'->>'suggestedAction') = 'dismiss'`
  );
}

// Match the JS guard's trim().toLowerCase() normalization. btrim's default
// character set only removes spaces, so list every character removed by
// ECMAScript String.prototype.trim().
function normalizedGuardrailValue(column: SQLWrapper) {
  return sql`lower(btrim(coalesce(${column}, ''), E' \\t\\n\\r\\f\\x0b\\u00a0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff'))`;
}

function autoDismissGuardrailCondition() {
  const severity = normalizedGuardrailValue(security_findings.severity);
  const dependencyScope = normalizedGuardrailValue(security_findings.dependency_scope);
  return sql`(${severity} = 'low' OR (${severity} = 'medium' AND ${dependencyScope} = 'development'))`;
}

function canonicalAuditFinding(finding: SecurityFinding): SecurityFinding {
  // Audit snapshots validate severity against the canonical enum, while the
  // trimmed guardrail accepts values with surrounding whitespace or casing.
  return {
    ...finding,
    severity: finding.severity.trim().toLowerCase(),
    dependency_scope: finding.dependency_scope?.trim().toLowerCase() ?? finding.dependency_scope,
  };
}

async function dismissFindingWithAuditEvent(
  findingId: string,
  params: {
    owner: SecurityReviewOwner;
    reason: string;
    comment: string;
    dismissedBy: string;
    dismissSource: AutoDismissSource | 'bulk';
    confidence?: string | null;
    correlationId?: string;
    actor: SecurityFindingAuditActor;
  }
): Promise<SecurityFinding | null> {
  const occurredAt = new Date().toISOString();
  return db.transaction(async tx => {
    const [finding] = await tx
      .select()
      .from(security_findings)
      .where(and(eq(security_findings.id, findingId), ownerFindingCondition(params.owner)))
      .for('update')
      .limit(1);

    if (!finding) {
      throw new Error('Security finding not found for owner');
    }

    if (finding.status !== 'open') {
      return null;
    }

    if (!canAutoDismissExtraction(finding)) {
      return null;
    }

    const ignoredBy = params.dismissedBy || `auto-dismiss: ${params.comment}`;
    const [updatedFinding] = await tx
      .update(security_findings)
      .set({
        status: 'ignored',
        ignored_reason: params.reason,
        ignored_by: ignoredBy,
        updated_at: occurredAt,
      })
      .where(
        and(
          eq(security_findings.id, findingId),
          ownerFindingCondition(params.owner),
          eq(security_findings.status, 'open')
        )
      )
      .returning();

    if (!updatedFinding) {
      throw new Error('Security finding status update failed');
    }

    await insertSecurityFindingAuditEvent(tx, {
      owner: toSecurityFindingAuditOwner(params.owner),
      finding: canonicalAuditFinding(updatedFinding),
      actor: params.actor,
      action: SecurityAuditLogAction.FindingAutoDismissed,
      occurredAt,
      eventKey: deriveSecurityFindingAuditEventKey([
        securityFindingAuditOwnerKeyPart(params.owner),
        findingId,
        SecurityAuditLogAction.FindingAutoDismissed,
        params.dismissSource,
        params.correlationId || 'none',
      ]),
      sourceContext: SecurityFindingAuditSourceContext.Web,
      beforeState: { status: finding.status },
      afterState: { status: 'ignored', reason_code: params.reason },
      metadata: {
        trigger: 'auto_dismiss_policy',
        dismiss_source: params.dismissSource,
        ...(params.confidence ? { confidence: params.confidence } : {}),
        ...(params.correlationId ? { correlation_id: params.correlationId } : {}),
      },
    });

    return updatedFinding;
  });
}

type DependabotWritebackFinding = Pick<
  SecurityFinding,
  'id' | 'source' | 'source_id' | 'repo_full_name' | 'provider_repository_id'
>;

/**
 * Write a finding's dismissal to Dependabot using the supplied installation.
 */
export async function writebackDependabotDismissal(
  finding: DependabotWritebackFinding,
  installationId: string | null,
  dismissedComment: string
): Promise<void> {
  if (finding.source !== 'dependabot') {
    return;
  }

  const target = parseDependabotDismissalTarget({
    sourceId: finding.source_id,
    repoFullName: finding.repo_full_name,
  });
  if (!target) {
    return;
  }

  if (!installationId) {
    log('Skipping Dependabot writeback — no GitHub installation ID', { findingId: finding.id });
    return;
  }

  // A finding with an immutable repository ID is written back by that ID with a token restricted
  // to it, never by its stored name, which may now belong to another repository. Older rows
  // without an ID keep the name.
  const comment = `[Kilo Code auto-dismiss] ${dismissedComment}`;
  if (finding.provider_repository_id) {
    await dismissDependabotAlertByRepositoryId(
      installationId,
      Number(finding.provider_repository_id),
      target.alertNumber,
      'not_used',
      comment
    );
  } else {
    await dismissDependabotAlert(
      installationId,
      target.repoOwner,
      target.repoName,
      target.alertNumber,
      'not_used',
      comment
    );
  }

  log('Wrote back Dependabot dismissal', {
    findingId: finding.id,
    alertNumber: target.alertNumber,
  });
}

/**
 * Report provider status and message while preserving local dismissal results.
 */
async function safeWritebackDependabotDismissal(
  finding: DependabotWritebackFinding,
  installationId: string | null,
  dismissedComment: string
): Promise<void> {
  try {
    await writebackDependabotDismissal(finding, installationId, dismissedComment);
  } catch (error) {
    const apiError = error as { status?: number; message?: string };
    logError('Dependabot writeback failed', {
      findingId: finding.id,
      status: apiError.status,
      message: apiError.message,
    });
    captureException(new Error(`Dependabot writeback error: ${apiError.status ?? 'unknown'}`), {
      tags: { operation: 'writebackDependabotDismissal' },
      extra: { findingId: finding.id, status: apiError.status, message: apiError.message },
    });
  }
}

async function resolveGitHubInstallationId(owner: Owner): Promise<string | null> {
  const integration = await getIntegrationForOwner(owner, 'github', 'active');
  return integration?.platform_installation_id ?? null;
}

async function writebackDependabotForFinding(
  finding: SecurityFinding,
  owner: Owner,
  dismissedComment: string
): Promise<void> {
  if (finding.source !== 'dependabot') {
    return;
  }

  await safeWritebackDependabotDismissal(
    finding,
    await resolveGitHubInstallationId(owner),
    dismissedComment
  );
}

/**
 * Auto-dismiss source - indicates which analysis triggered the dismissal
 */
type AutoDismissSource = 'triage' | 'sandbox';

/**
 * Unified auto-dismiss function that handles both triage and sandbox analysis.
 * Only runs if auto-dismiss is enabled in config.
 *
 * Priority:
 * 1. Treat any sandbox analysis as authoritative and dismiss only a coherent not-exploitable result
 * 2. Without sandbox analysis, dismiss a triage result only when no sandbox is needed
 *
 * @param options.findingId - The ID of the finding to potentially dismiss
 * @param options.analysis - The full analysis result (triage + optional sandbox)
 * @param options.owner - The security review owner (org or user)
 * @param options.userId - The user performing the action (for audit/permissions)
 * @param options.correlationId - Correlation ID for tracing across the analysis pipeline
 * @returns Object with dismissed status and source
 */
export async function maybeAutoDismissAnalysis(options: {
  findingId: string;
  analysis: SecurityFindingAnalysis;
  owner: SecurityReviewOwner;
  userId: string;
  correlationId?: string;
}): Promise<{ dismissed: boolean; source?: AutoDismissSource }> {
  const { findingId, analysis, owner, userId, correlationId = '' } = options;
  const ownerConverted = toOwner(owner, userId);
  const config = await getSecurityAgentConfig(ownerConverted);

  if (!config.auto_dismiss_enabled) {
    return { dismissed: false };
  }

  const sandbox = analysis.sandboxAnalysis;
  if (sandbox) {
    if (sandbox.isExploitable !== false || sandbox.suggestedAction !== 'dismiss') {
      return { dismissed: false };
    }

    const dismissedFinding = await dismissFindingWithAuditEvent(findingId, {
      owner,
      reason: 'not_used',
      comment: sandbox.exploitabilityReasoning,
      dismissedBy: 'auto-sandbox',
      dismissSource: 'sandbox',
      correlationId,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
    });
    if (!dismissedFinding) return { dismissed: false };

    await writebackDependabotForFinding(
      dismissedFinding,
      ownerConverted,
      sandbox.exploitabilityReasoning
    );

    log('Auto-dismissed finding (sandbox)', {
      correlationId,
      findingId,
      reasoning: sandbox.exploitabilityReasoning.slice(0, 100),
    });

    trackSecurityAgentAutoDismiss({
      distinctId: userId,
      userId,
      organizationId: ownerOrganizationId(ownerConverted),
      findingId,
      source: 'sandbox',
    });

    return { dismissed: true, source: 'sandbox' };
  }

  const triage = analysis.triage;
  if (triage?.needsSandboxAnalysis === false && triage.suggestedAction === 'dismiss') {
    const threshold = config.auto_dismiss_confidence_threshold ?? 'high';

    if (meetsAutoDismissConfidenceThreshold(threshold, triage.confidence)) {
      const dismissedFinding = await dismissFindingWithAuditEvent(findingId, {
        owner,
        reason: 'not_used',
        comment: triage.needsSandboxReasoning,
        dismissedBy: 'auto-triage',
        dismissSource: 'triage',
        confidence: triage.confidence,
        correlationId,
        actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
      });
      if (!dismissedFinding) return { dismissed: false };

      await writebackDependabotForFinding(
        dismissedFinding,
        ownerConverted,
        triage.needsSandboxReasoning
      );

      log('Auto-dismissed finding (triage)', {
        correlationId,
        findingId,
        confidence: triage.confidence,
        reasoning: triage.needsSandboxReasoning.slice(0, 100),
      });

      trackSecurityAgentAutoDismiss({
        distinctId: userId,
        userId,
        organizationId: ownerOrganizationId(ownerConverted),
        findingId,
        source: 'triage',
        confidence: triage.confidence,
      });

      return { dismissed: true, source: 'triage' };
    }
  }

  return { dismissed: false };
}

/**
 * Result of bulk auto-dismiss operation
 */
export type AutoDismissResult = {
  dismissed: number;
  skipped: number;
  errors: number;
};

/**
 * Bulk auto-dismiss all findings that meet criteria.
 * Respects config settings.
 *
 * This is useful for processing findings that were triaged before auto-dismiss was enabled.
 *
 * @param owner - The security review owner (org or user)
 * @param actor - The user performing the bulk action
 */
export async function autoDismissEligibleFindings(
  owner: SecurityReviewOwner,
  actor: SecurityFindingAuditHumanActor
): Promise<AutoDismissResult> {
  const userId = actor.id;
  const ownerConverted = toOwner(owner, userId);
  const operationId = crypto.randomUUID();
  const config = await getSecurityAgentConfig(ownerConverted);

  if (!config.auto_dismiss_enabled) {
    return { dismissed: 0, skipped: 0, errors: 0 };
  }

  const threshold = config.auto_dismiss_confidence_threshold ?? 'high';
  const installationId = await resolveGitHubInstallationId(ownerConverted);

  // External provider writebacks run on their own bounded queue so slow GitHub
  // calls are decoupled from reading the database pages.
  const writebackLimit = pLimit(AUTO_DISMISS_CONCURRENCY);
  // Track pending writebacks: each task removes itself on settlement and the
  // enqueue path applies backpressure at a fixed cap, so neither this set nor
  // the p-limit queue can grow without bound across a large backlog.
  const pendingWritebacks = new Set<Promise<void>>();

  const enqueueDependabotWriteback = async (
    finding: SecurityFinding,
    dismissedComment: string
  ): Promise<void> => {
    if (finding.source !== 'dependabot') return;

    // Apply backpressure before queueing another writeback: wait until an
    // in-flight writeback settles so the p-limit queue itself stays bounded.
    while (pendingWritebacks.size >= AUTO_DISMISS_MAX_PENDING_WRITEBACKS) {
      await Promise.race(pendingWritebacks);
    }

    // Retain only the fields needed for provider writeback plus the comment.
    const writebackFinding: DependabotWritebackFinding = {
      id: finding.id,
      source: finding.source,
      source_id: finding.source_id,
      repo_full_name: finding.repo_full_name,
      provider_repository_id: finding.provider_repository_id,
    };

    const task = writebackLimit(async () => {
      try {
        await safeWritebackDependabotDismissal(writebackFinding, installationId, dismissedComment);
      } catch (error) {
        logError('Dependabot writeback failed', { findingId: writebackFinding.id, error });
        captureException(error, {
          tags: { operation: 'autoDismissEligibleFindings' },
          extra: { findingId: writebackFinding.id },
        });
      }
    });
    pendingWritebacks.add(task);
    const removeTask = () => {
      pendingWritebacks.delete(task);
    };
    void task.then(removeTask, removeTask);
  };

  let dismissed = 0;
  let skipped = 0;
  let errors = 0;
  let lastSeenId: string | undefined;

  // Read one page at a time so only the current batch is in memory.
  while (true) {
    const pageCondition = lastSeenId
      ? and(autoDismissCandidateCondition(ownerConverted), gt(security_findings.id, lastSeenId))
      : autoDismissCandidateCondition(ownerConverted);

    const findings = await db
      .select({
        id: security_findings.id,
        analysis: security_findings.analysis,
        severity: security_findings.severity,
        dependency_scope: security_findings.dependency_scope,
      })
      .from(security_findings)
      .where(pageCondition)
      .orderBy(asc(security_findings.id))
      .limit(AUTO_DISMISS_BATCH_SIZE);

    const eligible: Array<{
      id: string;
      reasoning: string;
      confidence: TriageConfidence;
    }> = [];

    for (const finding of findings) {
      const analysis = finding.analysis;
      const triage = analysis?.triage;

      if (
        !canAutoDismissExtraction(finding) ||
        !triage ||
        analysis?.sandboxAnalysis !== undefined ||
        triage.needsSandboxAnalysis !== false ||
        triage.suggestedAction !== 'dismiss' ||
        !isTriageConfidence(triage.confidence) ||
        !meetsAutoDismissConfidenceThreshold(threshold, triage.confidence)
      ) {
        skipped++;
        continue;
      }

      eligible.push({
        id: finding.id,
        reasoning: triage.needsSandboxReasoning,
        confidence: triage.confidence,
      });
    }

    if (eligible.length > 0) {
      const occurredAt = new Date().toISOString();
      const eligibleById = new Map(eligible.map(item => [item.id, item]));
      try {
        const updatedFindings = await db.transaction(async tx => {
          const updated = await tx
            .update(security_findings)
            .set({
              status: 'ignored',
              ignored_reason: 'not_used',
              ignored_by: 'auto-triage-bulk',
              updated_at: occurredAt,
            })
            .where(
              and(
                inArray(
                  security_findings.id,
                  eligible.map(item => item.id)
                ),
                ownerFindingCondition(owner),
                eq(security_findings.status, 'open'),
                autoDismissGuardrailCondition()
              )
            )
            .returning();

          if (updated.length > 0) {
            await insertSecurityFindingAuditEvents(
              tx,
              updated.map(updatedFinding => {
                const candidate = eligibleById.get(updatedFinding.id);
                return {
                  owner: toSecurityFindingAuditOwner(owner),
                  finding: canonicalAuditFinding(updatedFinding),
                  actor,
                  action: SecurityAuditLogAction.FindingAutoDismissed,
                  occurredAt,
                  eventKey: deriveSecurityFindingAuditEventKey([
                    securityFindingAuditOwnerKeyPart(owner),
                    updatedFinding.id,
                    SecurityAuditLogAction.FindingAutoDismissed,
                    'bulk',
                    operationId,
                  ]),
                  sourceContext: SecurityFindingAuditSourceContext.Web,
                  beforeState: { status: 'open' },
                  afterState: { status: 'ignored', reason_code: 'not_used' },
                  metadata: {
                    trigger: 'auto_dismiss_policy',
                    dismiss_source: 'bulk',
                    ...(candidate?.confidence ? { confidence: candidate.confidence } : {}),
                    correlation_id: operationId,
                  },
                };
              })
            );
          }

          return updated;
        });

        const updatedIds = new Set(updatedFindings.map(finding => finding.id));
        for (const item of eligible) {
          if (!updatedIds.has(item.id)) skipped++;
        }

        dismissed += updatedFindings.length;

        for (const updatedFinding of updatedFindings) {
          const candidate = eligibleById.get(updatedFinding.id);
          if (!candidate) continue;
          await enqueueDependabotWriteback(updatedFinding, candidate.reasoning);
        }
      } catch (error) {
        logError('Error dismissing findings', {
          findingIds: eligible.map(item => item.id),
          error,
        });
        captureException(error, {
          tags: { operation: 'autoDismissEligibleFindings' },
          extra: { findingIds: eligible.map(item => item.id) },
        });
        errors += eligible.length;
      }
    }

    if (findings.length < AUTO_DISMISS_BATCH_SIZE) break;
    const nextCursor = findings[findings.length - 1].id;
    // A real ordered page advances the cursor past every id just read.
    if (lastSeenId !== undefined && nextCursor <= lastSeenId) break;
    lastSeenId = nextCursor;
  }

  await Promise.all(pendingWritebacks);

  log('Bulk auto-dismiss complete', { dismissed, skipped, errors });

  trackSecurityAgentAutoDismiss({
    distinctId: userId,
    userId,
    organizationId: ownerOrganizationId(ownerConverted),
    source: 'bulk',
    dismissed,
    skipped,
    errors,
  });

  return { dismissed, skipped, errors };
}

/**
 * Get count of findings eligible for auto-dismiss.
 * Useful for showing in UI before running bulk dismiss.
 *
 * The count is independent of the configured confidence threshold: it reports every finding the
 * triage policy accepts, broken down by confidence, so the caller can apply its own threshold
 * (autoDismissEligibleFindings skips findings below `auto_dismiss_confidence_threshold`) or show
 * the breakdown before deciding.
 *
 * @param owner - The security review owner (org or user)
 * @param userId - The user performing the action (for audit/permissions)
 */
export async function countEligibleForAutoDismiss(
  owner: SecurityReviewOwner,
  userId: string
): Promise<{
  eligible: number;
  byConfidence: { high: number; medium: number; low: number };
}> {
  const ownerConverted = toOwner(owner, userId);

  const confidence = sql<string>`${security_findings.analysis}->'triage'->>'confidence'`;

  const rows = await db
    .select({
      confidence,
      count: count(),
    })
    .from(security_findings)
    .where(
      and(
        autoDismissCandidateCondition(ownerConverted),
        autoDismissGuardrailCondition(),
        sql`jsonb_typeof(${security_findings.analysis}->'triage') = 'object'`,
        sql`jsonb_typeof(${security_findings.analysis}->'sandboxAnalysis') IS NULL`,
        sql`jsonb_typeof(${security_findings.analysis}->'triage'->'needsSandboxAnalysis') = 'boolean'`,
        sql`(${security_findings.analysis}->'triage'->>'needsSandboxAnalysis') = 'false'`,
        sql`${confidence} IN ('high', 'medium', 'low')`
      )
    )
    .groupBy(confidence);

  const byConfidence = { high: 0, medium: 0, low: 0 };
  let eligible = 0;

  for (const row of rows) {
    if (!isTriageConfidence(row.confidence)) continue;

    eligible += row.count;
    byConfidence[row.confidence] += row.count;
  }

  return {
    eligible,
    byConfidence,
  };
}
