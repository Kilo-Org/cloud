import type { WorkerDb } from '@kilocode/db/client';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  platform_integrations,
  security_findings,
  type SecurityFinding,
} from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import { parseDependabotDismissalTarget } from '@kilocode/worker-utils/dependabot-dismissal-target';
import { canAutoDismissExtraction } from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditOwner,
} from '@kilocode/worker-utils/security-finding-audit';
import { and, eq, isNull } from 'drizzle-orm';
import { getSecurityAgentConfigForOwner, type SecurityFindingRecord } from './db/queries.js';
import { gitHubEgressFetchForOrganization } from './github-egress';
import { gitTokenReadAuth } from './git-token-rpc-auth';
import { logger } from './logger.js';
import type { QueueOwner, SecurityFindingAnalysis } from './types.js';

function findingOwner(
  finding: Pick<SecurityFindingRecord, 'owned_by_organization_id' | 'owned_by_user_id'>
): QueueOwner | null {
  if (finding.owned_by_organization_id) {
    return { type: 'org', id: finding.owned_by_organization_id };
  }
  if (finding.owned_by_user_id) {
    return { type: 'user', id: finding.owned_by_user_id };
  }
  return null;
}

function toAuditOwner(owner: QueueOwner): SecurityFindingAuditOwner {
  return toSecurityFindingAuditOwner(
    owner.type === 'org' ? { organizationId: owner.id } : { userId: owner.id }
  );
}

function ownerFindingCondition(owner: QueueOwner) {
  return owner.type === 'org'
    ? eq(security_findings.owned_by_organization_id, owner.id)
    : eq(security_findings.owned_by_user_id, owner.id);
}

function meetsAutoDismissConfidenceThreshold(
  threshold: 'high' | 'medium' | 'low',
  confidence: 'high' | 'medium' | 'low'
): boolean {
  return (
    threshold === 'low' ||
    (threshold === 'medium' && confidence !== 'low') ||
    (threshold === 'high' && confidence === 'high')
  );
}

async function writeBackDependabotDismissal(params: {
  db: WorkerDb;
  env: CloudflareEnv;
  finding: SecurityFindingRecord;
  comment: string;
  ctx: ExecutionContext | undefined;
}): Promise<void> {
  if (params.finding.source !== 'dependabot' || !params.finding.platform_integration_id) {
    return;
  }

  try {
    const target = parseDependabotDismissalTarget({
      sourceId: params.finding.source_id,
      repoFullName: params.finding.repo_full_name,
    });
    if (!target) return;
    const owner = findingOwner(params.finding);
    if (!owner) return;

    const rows = await params.db
      .select({
        installationId: platform_integrations.platform_installation_id,
        githubAppType: platform_integrations.github_app_type,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.id, params.finding.platform_integration_id),
          eq(platform_integrations.platform, 'github'),
          owner.type === 'org'
            ? organizationWorkflowGitHubConnectionSql()
            : eq(platform_integrations.github_connection_role, 'workflow'),
          eq(platform_integrations.integration_type, 'app'),
          eq(platform_integrations.integration_status, 'active'),
          isNull(platform_integrations.github_disconnected_at),
          owner.type === 'org'
            ? eq(platform_integrations.owned_by_organization_id, owner.id)
            : eq(platform_integrations.owned_by_user_id, owner.id)
        )
      )
      .limit(1);
    const installationId = rows[0]?.installationId;
    if (!installationId) return;

    // A finding with an immutable repository ID is written back by that ID with a token
    // restricted to it, never by its stored name, which may now belong to another repository.
    // Older rows without an ID keep the name and the installation token.
    const appType = rows[0]?.githubAppType ?? 'standard';
    const repositoryId = params.finding.provider_repository_id;
    const integrationId = params.finding.platform_integration_id;
    const tokens = params.env.GIT_TOKEN_SERVICE;
    const auth = await gitTokenReadAuth(params.env, params.ctx);
    // `auth` is the trailing argument, after `getToken`'s optional recovery flag.
    const token = repositoryId
      ? await (auth === undefined
          ? tokens.getRepositoryToken(installationId, appType, integrationId, Number(repositoryId))
          : tokens.getRepositoryToken(
              installationId,
              appType,
              integrationId,
              Number(repositoryId),
              auth
            ))
      : await (auth === undefined
          ? tokens.getToken(installationId, appType, integrationId)
          : tokens.getToken(installationId, appType, integrationId, false, auth));
    const alertPath = repositoryId
      ? `repositories/${repositoryId}`
      : `repos/${target.repoOwner}/${target.repoName}`;
    const githubFetch = await gitHubEgressFetchForOrganization(
      params.env,
      params.db,
      owner.type === 'org' ? owner.id : null
    );
    const response = await (githubFetch ?? fetch)(
      `https://api.github.com/${alertPath}/dependabot/alerts/${target.alertNumber}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'cloudflare-security-auto-analysis',
        },
        redirect: 'manual',
        body: JSON.stringify({
          state: 'dismissed',
          dismissed_reason: 'not_used',
          dismissed_comment: `[Kilo Code auto-dismiss] ${params.comment}`,
        }),
      }
    );
    if (!response.ok) {
      logger.warn('Dependabot auto-dismiss writeback failed', {
        finding_id: params.finding.id,
        status: response.status,
      });
    }
  } catch (error) {
    logger.warn('Dependabot auto-dismiss writeback threw', {
      finding_id: params.finding.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runDependabotDismissalWriteback(params: {
  db: WorkerDb;
  env: CloudflareEnv;
  finding: SecurityFindingRecord;
  comment: string;
  ctx: ExecutionContext | undefined;
}): Promise<void> {
  const task = writeBackDependabotDismissal(params).catch(error => {
    logger.warn('Dependabot auto-dismiss writeback threw', {
      finding_id: params.finding.id,
      error: error instanceof Error ? error.message : String(error),
    });
  });
  if (params.ctx) {
    params.ctx.waitUntil(task);
    return;
  }
  await task;
}

async function dismissFindingWithAuditEvent(params: {
  db: WorkerDb;
  findingId: string;
  owner: QueueOwner;
  analysis: SecurityFindingAnalysis;
  dismissSource: 'sandbox' | 'triage';
  confidence?: 'high' | 'medium' | 'low';
}): Promise<SecurityFinding | null> {
  const occurredAt = new Date().toISOString();
  const analysisIdentity =
    params.analysis.correlationId ??
    params.analysis.sandboxAnalysis?.analysisAt ??
    params.analysis.triage?.triageAt ??
    params.analysis.analyzedAt;
  if (!analysisIdentity) {
    throw new Error('Auto-dismiss audit event requires an analysis identity');
  }

  return params.db.transaction(async tx => {
    const [finding] = await tx
      .select()
      .from(security_findings)
      .where(and(eq(security_findings.id, params.findingId), ownerFindingCondition(params.owner)))
      .for('update')
      .limit(1);
    if (!finding || finding.status !== 'open') return null;
    if (!canAutoDismissExtraction(finding)) return null;

    const [updatedFinding] = await tx
      .update(security_findings)
      .set({
        status: 'ignored',
        ignored_reason: 'not_used',
        ignored_by: `auto-${params.dismissSource}`,
        updated_at: occurredAt,
      })
      .where(
        and(
          eq(security_findings.id, params.findingId),
          ownerFindingCondition(params.owner),
          eq(security_findings.status, 'open')
        )
      )
      .returning();
    if (!updatedFinding) return null;

    await insertSecurityFindingAuditEvent(tx, {
      owner: toAuditOwner(params.owner),
      finding: updatedFinding,
      actor: SECURITY_FINDING_AUDIT_SYSTEM_ACTOR,
      action: SecurityAuditLogAction.FindingAutoDismissed,
      occurredAt,
      eventKey: deriveSecurityFindingAuditEventKey([
        securityFindingAuditOwnerKeyPart(toAuditOwner(params.owner)),
        updatedFinding.id,
        SecurityAuditLogAction.FindingAutoDismissed,
        params.dismissSource,
        analysisIdentity,
      ]),
      sourceContext: SecurityFindingAuditSourceContext.AnalysisWorker,
      beforeState: { status: finding.status },
      afterState: { status: 'ignored', reason_code: 'not_used' },
      metadata: {
        reason_code: 'not_used',
        trigger: 'auto_dismiss_policy',
        dismiss_source: params.dismissSource,
        ...(params.confidence ? { confidence: params.confidence } : {}),
        ...(params.analysis.correlationId ? { correlation_id: params.analysis.correlationId } : {}),
      },
    });

    return updatedFinding;
  });
}

export async function maybeAutoDismissCompletedAnalysis(params: {
  db: WorkerDb;
  env: CloudflareEnv;
  findingId: string;
  finding: Pick<
    SecurityFindingRecord,
    'owned_by_organization_id' | 'owned_by_user_id' | 'severity' | 'dependency_scope'
  >;
  analysis: SecurityFindingAnalysis;
  /** Keeps an STS token renewal for the writeback alive after the invocation ends. */
  ctx?: ExecutionContext;
}): Promise<void> {
  const owner = findingOwner(params.finding);
  if (!owner) return;
  const config = await getSecurityAgentConfigForOwner(params.db, owner);
  if (!config.auto_dismiss_enabled) return;

  const sandbox = params.analysis.sandboxAnalysis;
  if (sandbox) {
    if (
      sandbox.isExploitable !== false ||
      sandbox.suggestedAction !== 'dismiss' ||
      !canAutoDismissExtraction(params.finding)
    ) {
      return;
    }

    const dismissedFinding = await dismissFindingWithAuditEvent({
      db: params.db,
      findingId: params.findingId,
      owner,
      analysis: params.analysis,
      dismissSource: 'sandbox',
    });
    if (!dismissedFinding) return;

    await runDependabotDismissalWriteback({
      db: params.db,
      env: params.env,
      finding: dismissedFinding,
      comment: sandbox.exploitabilityReasoning,
      ctx: params.ctx,
    });
    return;
  }

  const triage = params.analysis.triage;
  if (
    triage?.needsSandboxAnalysis !== false ||
    triage.suggestedAction !== 'dismiss' ||
    !meetsAutoDismissConfidenceThreshold(
      config.auto_dismiss_confidence_threshold,
      triage.confidence
    )
  ) {
    return;
  }

  const dismissedFinding = await dismissFindingWithAuditEvent({
    db: params.db,
    findingId: params.findingId,
    owner,
    analysis: params.analysis,
    dismissSource: 'triage',
    confidence: triage.confidence,
  });
  if (!dismissedFinding) return;

  await runDependabotDismissalWriteback({
    db: params.db,
    env: params.env,
    ctx: params.ctx,
    finding: dismissedFinding,
    comment: triage.needsSandboxReasoning,
  });
}
