import type { WorkerDb } from '@kilocode/db/client';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  github_app_installations,
  kilocode_users,
  platform_integrations,
  security_findings,
} from '@kilocode/db/schema';
import {
  SecurityAuditLogAction,
  SecurityFindingAuditSourceContext,
} from '@kilocode/db/schema-types';
import { isGitHubRateLimitPhrase } from '@kilocode/worker-utils';
import { parseDependabotDismissalTarget } from '@kilocode/worker-utils/dependabot-dismissal-target';
import {
  buildSecurityFindingAuditHumanActor,
  deriveSecurityFindingAuditEventKey,
  insertSecurityFindingAuditEvent,
  securityFindingAuditOwnerKeyPart,
  toSecurityFindingAuditOwner,
  type SecurityFindingAuditHumanActor,
} from '@kilocode/worker-utils/security-finding-audit';
import { and, asc, eq, isNotNull, isNull, notExists, or, sql } from 'drizzle-orm';
import type { SecurityDismissMessage } from './index.js';
import { hasSecurityReviewDismissPermissionSql } from './github-permissions.js';
import {
  parseQueueTraceContext,
  traceHeaders,
  traceLogFields,
  type TraceContext,
} from './trace.js';

type FindingDismissalResult = {
  dismissed: boolean;
  findingSource: string | null;
  commandStatus: 'succeeded' | 'failed' | 'no_op';
  resultCode: string;
  lastErrorRedacted?: string;
};

type GitHubDismissalResponseClassification =
  | { outcome: 'succeeded' }
  | { outcome: 'withdrawn' }
  | { outcome: 'retryable'; reason: string }
  | { outcome: 'failed'; resultCode: string; lastErrorRedacted: string };

type GitHubDismissalResponseContext = {
  commandId: string;
  findingId: string;
  runId: string;
  trace?: TraceContext;
};

function isRateLimitMessage(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || !('message' in body)) return false;
  const message = body.message;
  if (typeof message !== 'string') return false;
  return isGitHubRateLimitPhrase(message);
}

async function isRateLimitedForbiddenResponse(response: Response): Promise<boolean> {
  if (response.headers.get('retry-after')?.trim()) return true;
  if (response.headers.get('x-ratelimit-remaining')?.trim() === '0') return true;
  try {
    return isRateLimitMessage(await response.json());
  } catch {
    return false;
  }
}

async function classifyGitHubDismissalResponse(
  response: Response
): Promise<GitHubDismissalResponseClassification> {
  if (response.ok) return { outcome: 'succeeded' };
  if (response.status === 429) return { outcome: 'retryable', reason: 'rate_limited' };
  if (response.status >= 500) return { outcome: 'retryable', reason: 'server_error' };
  if (response.status === 409) return { outcome: 'retryable', reason: 'conflict' };
  if (response.status === 422) return { outcome: 'retryable', reason: 'validation_or_abuse' };
  if (response.status === 403) {
    return (await isRateLimitedForbiddenResponse(response))
      ? { outcome: 'retryable', reason: 'rate_limited' }
      : {
          outcome: 'failed',
          resultCode: 'GITHUB_DISMISSAL_PERMISSION_DENIED',
          lastErrorRedacted:
            'GitHub denied permission to dismiss this Dependabot alert. Verify the GitHub App can write vulnerability alerts, then retry.',
        };
  }
  if (response.status === 401) {
    return {
      outcome: 'failed',
      resultCode: 'GITHUB_AUTH_INVALID',
      lastErrorRedacted:
        'GitHub authentication failed while dismissing this Dependabot alert. Re-authorize the GitHub App, then retry.',
    };
  }
  if (response.status === 410) {
    return { outcome: 'withdrawn' };
  }

  if (response.status === 404) {
    return {
      outcome: 'failed',
      resultCode: 'GITHUB_ALERT_UNAVAILABLE',
      lastErrorRedacted:
        'GitHub could not find this Dependabot alert, or the GitHub App cannot access it. The finding was not dismissed locally. Refresh findings and repository access, then retry.',
    };
  }
  if (response.status === 400) {
    return {
      outcome: 'failed',
      resultCode: 'GITHUB_DISMISSAL_REQUEST_REJECTED',
      lastErrorRedacted:
        'GitHub rejected the Dependabot dismissal request. Refresh the finding, then retry.',
    };
  }
  return { outcome: 'retryable', reason: 'unclassified_status' };
}

async function reportGitHubDismissalResponse(
  response: Response,
  context: GitHubDismissalResponseContext
): Promise<GitHubDismissalResponseClassification> {
  const classification = await classifyGitHubDismissalResponse(response);
  if (classification.outcome !== 'succeeded') {
    console.warn('GitHub Dependabot dismissal response classified', {
      http_status: response.status,
      outcome: classification.outcome,
      ...(classification.outcome === 'retryable' ? { retry_reason: classification.reason } : {}),
      ...(classification.outcome === 'failed' ? { result_code: classification.resultCode } : {}),
      github_request_id: response.headers.get('x-github-request-id') ?? undefined,
      command_id: context.commandId,
      finding_id: context.findingId,
      run_id: context.runId,
      ...traceLogFields(context.trace),
    });
  }
  return classification;
}

type FindingOwner = {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
};

function findingMatchesOwner(
  finding: FindingOwner,
  owner: SecurityDismissMessage['owner']
): boolean {
  if (owner.organizationId) {
    return finding.owned_by_organization_id === owner.organizationId;
  }
  return Boolean(owner.userId && finding.owned_by_user_id === owner.userId);
}

function dismissalEventKey(params: {
  owner: SecurityDismissMessage['owner'];
  findingId: string;
  commandId: string;
}): string {
  return deriveSecurityFindingAuditEventKey([
    securityFindingAuditOwnerKeyPart(params.owner),
    params.findingId,
    SecurityAuditLogAction.FindingDismissed,
    params.commandId,
  ]);
}

async function getDismissalAuditActor(
  db: WorkerDb,
  actorUserId: string
): Promise<SecurityFindingAuditHumanActor> {
  const [actor] = await db
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
      isAdmin: kilocode_users.is_admin,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, actorUserId))
    .limit(1);
  if (!actor) throw new Error('Security Finding dismissal actor unavailable');
  return buildSecurityFindingAuditHumanActor(actor);
}

async function timedDismissalStage<T>(
  stage: string,
  context: { commandId: string; findingId: string; runId: string; trace?: TraceContext },
  work: () => Promise<T>
): Promise<T> {
  const started = Date.now();
  try {
    const result = await work();
    console.info('Security Agent dismissal stage completed', {
      stage,
      duration_ms: Date.now() - started,
      command_id: context.commandId,
      finding_id: context.findingId,
      run_id: context.runId,
      ...traceLogFields(context.trace),
    });
    return result;
  } catch (error) {
    console.error('Security Agent dismissal stage failed', {
      stage,
      duration_ms: Date.now() - started,
      command_id: context.commandId,
      finding_id: context.findingId,
      run_id: context.runId,
      error_type: error instanceof Error ? error.name : 'UnknownError',
      ...traceLogFields(context.trace),
    });
    throw error;
  }
}

export async function processSecurityFindingDismissal(params: {
  db: WorkerDb;
  gitTokenService: DismissTokenService;
  message: SecurityDismissMessage;
  /**
   * Resolves the GitHub writeback route for an enrolled organization. Called only at the
   * writeback, so a local-only or already-dismissed finding never needs egress configuration.
   */
  githubEgress?: () => Promise<GitHubEgressFetch | null>;
}): Promise<FindingDismissalResult> {
  const trace = parseQueueTraceContext(params.message.trace_context);
  const stageContext = {
    commandId: params.message.commandId,
    findingId: params.message.findingId,
    runId: params.message.runId,
    trace,
  };
  const rows = await timedDismissalStage('load_finding', stageContext, () =>
    params.db
      .select({
        id: security_findings.id,
        source: security_findings.source,
        source_id: security_findings.source_id,
        repo_full_name: security_findings.repo_full_name,
        title: security_findings.title,
        severity: security_findings.severity,
        status: security_findings.status,
        package_name: security_findings.package_name,
        package_ecosystem: security_findings.package_ecosystem,
        manifest_path: security_findings.manifest_path,
        patched_version: security_findings.patched_version,
        ghsa_id: security_findings.ghsa_id,
        cve_id: security_findings.cve_id,
        cwe_ids: security_findings.cwe_ids,
        cvss_score: security_findings.cvss_score,
        dependabot_html_url: security_findings.dependabot_html_url,
        first_detected_at: security_findings.first_detected_at,
        fixed_at: security_findings.fixed_at,
        sla_due_at: security_findings.sla_due_at,
        session_id: security_findings.session_id,
        owned_by_organization_id: security_findings.owned_by_organization_id,
        owned_by_user_id: security_findings.owned_by_user_id,
        platform_integration_id: security_findings.platform_integration_id,
        provider_repository_id: security_findings.provider_repository_id,
      })
      .from(security_findings)
      .where(eq(security_findings.id, params.message.findingId))
      .limit(1)
  );
  const finding = rows[0];

  if (!finding || !findingMatchesOwner(finding, params.message.owner)) {
    console.warn('Dismissal target finding unavailable for owner', {
      runId: params.message.runId,
      findingId: params.message.findingId,
    });
    return {
      dismissed: false,
      findingSource: null,
      commandStatus: 'failed',
      resultCode: 'FINDING_UNAVAILABLE',
    };
  }

  if (finding.status === 'ignored') {
    return {
      dismissed: false,
      findingSource: finding.source,
      commandStatus: 'no_op',
      resultCode: 'ALREADY_IGNORED',
    };
  }

  let resolvedIntegrationId: string | undefined;
  let sourceWritebackOutcome: 'dismissed' | 'alert_withdrawn' | 'not_applicable' =
    finding.source === 'dependabot' ? 'dismissed' : 'not_applicable';
  if (finding.source === 'dependabot') {
    const target = parseDependabotDismissalTarget({
      sourceId: finding.source_id,
      repoFullName: finding.repo_full_name,
    });

    if (!target) {
      console.warn('Dependabot dismissal skipped because source metadata is invalid', {
        runId: params.message.runId,
        findingId: params.message.findingId,
      });
      return {
        dismissed: false,
        findingSource: finding.source,
        commandStatus: 'failed',
        resultCode: 'INVALID_DISMISS_TARGET',
      };
    }

    const integrations = await timedDismissalStage('resolve_integration', stageContext, () =>
      params.db
        .select({
          id: platform_integrations.id,
          installationId: platform_integrations.platform_installation_id,
          githubAppType: platform_integrations.github_app_type,
          // A finding with an immutable repository ID matches the installation by that ID, so an
          // ordinary rename keeps it dismissible; older rows without an ID match by name.
          hasRepositoryAccess: finding.provider_repository_id
            ? sql<boolean>`(
            COALESCE(${github_app_installations.repository_access}, ${platform_integrations.repository_access}) = 'all'
            OR (
              COALESCE(${github_app_installations.repository_access}, ${platform_integrations.repository_access}) = 'selected'
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories}, '[]'::jsonb)) AS repository
                WHERE jsonb_typeof(repository -> 'id') = 'number'
                  AND repository ->> 'id' = ${finding.provider_repository_id}
              )
            )
          )`
            : sql<boolean>`(
            (
              COALESCE(${github_app_installations.repository_access}, ${platform_integrations.repository_access}) = 'all'
              AND lower(COALESCE(${github_app_installations.account_login}, ${platform_integrations.platform_account_login})) = lower(${target.repoOwner})
            )
            OR (
              COALESCE(${github_app_installations.repository_access}, ${platform_integrations.repository_access}) = 'selected'
              AND EXISTS (
                SELECT 1
                FROM jsonb_array_elements(COALESCE(${github_app_installations.repositories}, ${platform_integrations.repositories}, '[]'::jsonb)) AS repository
                WHERE lower(repository ->> 'full_name') = lower(${finding.repo_full_name})
              )
            )
          )`,
          hasWritePermission: hasSecurityReviewDismissPermissionSql(
            sql`COALESCE(${github_app_installations.permissions}, ${platform_integrations.permissions})`
          ),
        })
        .from(platform_integrations)
        .leftJoin(
          github_app_installations,
          eq(platform_integrations.github_installation_id, github_app_installations.id)
        )
        .where(
          and(
            eq(platform_integrations.platform, 'github'),
            params.message.owner.organizationId
              ? organizationWorkflowGitHubConnectionSql()
              : eq(platform_integrations.github_connection_role, 'workflow'),
            eq(platform_integrations.integration_type, 'app'),
            eq(platform_integrations.integration_status, 'active'),
            isNull(platform_integrations.suspended_at),
            isNull(platform_integrations.auth_invalid_at),
            isNull(platform_integrations.github_disconnected_at),
            isNotNull(platform_integrations.platform_installation_id),
            sql`${platform_integrations.platform_installation_id} <> ''`,
            or(
              and(
                isNull(platform_integrations.github_installation_id),
                notExists(
                  params.db
                    .select({ id: github_app_installations.id })
                    .from(github_app_installations)
                    .where(
                      and(
                        eq(
                          github_app_installations.installation_id,
                          platform_integrations.platform_installation_id
                        ),
                        eq(
                          github_app_installations.github_app_type,
                          sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
                        )
                      )
                    )
                )
              ),
              and(
                eq(github_app_installations.lifecycle_state, 'active'),
                eq(
                  github_app_installations.installation_id,
                  platform_integrations.platform_installation_id
                ),
                eq(
                  github_app_installations.github_app_type,
                  sql`COALESCE(${platform_integrations.github_app_type}, 'standard')`
                ),
                isNull(github_app_installations.suspended_at),
                isNull(github_app_installations.deleted_at),
                isNull(github_app_installations.auth_invalid_at)
              )
            ),
            params.message.owner.organizationId
              ? and(
                  eq(
                    platform_integrations.owned_by_organization_id,
                    params.message.owner.organizationId
                  ),
                  isNull(platform_integrations.owned_by_user_id)
                )
              : and(
                  eq(platform_integrations.owned_by_user_id, params.message.owner.userId ?? ''),
                  isNull(platform_integrations.owned_by_organization_id)
                )
          )
        )
        .orderBy(asc(platform_integrations.created_at), asc(platform_integrations.id))
    );
    const repositoryIntegrations = integrations.filter(
      integration => integration.hasRepositoryAccess
    );
    const writableIntegrations = repositoryIntegrations.filter(
      integration => integration.hasWritePermission
    );
    const integration =
      writableIntegrations.find(candidate => candidate.id === finding.platform_integration_id) ??
      writableIntegrations[0];
    if (!integration?.installationId) {
      const failure =
        integrations.length === 0
          ? {
              resultCode: 'GITHUB_TOKEN_UNAVAILABLE',
              lastErrorRedacted:
                'No active GitHub workflow integration is available. Re-authorize GitHub App, then retry.',
            }
          : repositoryIntegrations.length === 0
            ? {
                resultCode: 'REPOSITORY_UNAVAILABLE',
                lastErrorRedacted:
                  'GitHub App no longer has access to this repository. Refresh repository access, then retry.',
              }
            : {
                resultCode: 'GITHUB_DISMISSAL_PERMISSION_REQUIRED',
                lastErrorRedacted:
                  'GitHub App needs write access to Dependabot alerts to dismiss this finding. Update its permissions, then retry.',
              };
      return {
        dismissed: false,
        findingSource: finding.source,
        commandStatus: 'failed',
        ...failure,
      };
    }

    const installationId = integration.installationId;
    const writeback = await timedDismissalStage('github_writeback', stageContext, async () => {
      // A finding with an immutable repository ID is dismissed by that ID with a token restricted
      // to it, never by its stored name, which may now belong to another repository. Older rows
      // without an ID keep the name and the installation token.
      const repositoryId = finding.provider_repository_id;
      let token: string;
      try {
        // Queued installation IDs and finding links can predate an App reinstall.
        token = repositoryId
          ? await params.gitTokenService.getRepositoryToken(
              installationId,
              integration.githubAppType ?? 'standard',
              integration.id,
              Number(repositoryId)
            )
          : await params.gitTokenService.getToken(
              installationId,
              integration.githubAppType ?? 'standard',
              integration.id
            );
      } catch (error) {
        if (error instanceof Error && error.name === 'GitHubInstallationAccessDeniedError') {
          return {
            kind: 'failed' as const,
            result: {
              dismissed: false,
              findingSource: finding.source,
              commandStatus: 'failed' as const,
              resultCode: 'GITHUB_TOKEN_UNAVAILABLE',
              lastErrorRedacted:
                'GitHub App installation is no longer active. Re-authorize GitHub App, then retry.',
            },
          };
        }
        throw error;
      }
      const alertPath = repositoryId
        ? `repositories/${repositoryId}`
        : `repos/${target.repoOwner}/${target.repoName}`;
      const githubEgress = (await params.githubEgress?.()) ?? null;
      const response = await (githubEgress ?? fetch)(
        `https://api.github.com/${alertPath}/dependabot/alerts/${target.alertNumber}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'cloudflare-security-sync',
            ...traceHeaders(trace),
          },
          body: JSON.stringify({
            state: 'dismissed',
            dismissed_reason: params.message.reason,
            dismissed_comment: params.message.comment,
          }),
        }
      );

      const classification = await reportGitHubDismissalResponse(response, stageContext);
      if (classification.outcome === 'succeeded') {
        return { kind: 'ok' as const, writebackOutcome: 'dismissed' as const };
      }
      if (classification.outcome === 'withdrawn') {
        return { kind: 'ok' as const, writebackOutcome: 'alert_withdrawn' as const };
      }
      if (classification.outcome === 'retryable') {
        throw new Error(
          `GitHub Dependabot dismissal failed with ${response.status} for finding ${finding.id}`
        );
      }
      return {
        kind: 'failed' as const,
        result: {
          dismissed: false,
          findingSource: finding.source,
          commandStatus: 'failed' as const,
          resultCode: classification.resultCode,
          lastErrorRedacted: classification.lastErrorRedacted,
        },
      };
    });
    if (writeback.kind === 'failed') return writeback.result;
    sourceWritebackOutcome = writeback.writebackOutcome;
    resolvedIntegrationId = integration.id;
  }

  const actor = await timedDismissalStage('load_actor', stageContext, () =>
    getDismissalAuditActor(params.db, params.message.actor.id)
  );

  await timedDismissalStage('persist_dismissal', stageContext, () =>
    params.db.transaction(async tx => {
      await tx
        .update(security_findings)
        .set({
          status: 'ignored',
          ignored_reason: params.message.reason,
          ignored_by: actor.email ?? actor.id,
          ...(resolvedIntegrationId ? { platform_integration_id: resolvedIntegrationId } : {}),
          updated_at: sql`now()`,
        })
        .where(eq(security_findings.id, finding.id));

      await insertSecurityFindingAuditEvent(tx, {
        owner: toSecurityFindingAuditOwner(params.message.owner),
        finding: { ...finding, status: 'ignored' },
        actor,
        action: SecurityAuditLogAction.FindingDismissed,
        occurredAt: new Date(),
        eventKey: dismissalEventKey({
          owner: params.message.owner,
          findingId: finding.id,
          commandId: params.message.commandId,
        }),
        sourceContext: SecurityFindingAuditSourceContext.SecuritySync,
        beforeState: { status: finding.status },
        afterState: { status: 'ignored', reason_code: params.message.reason },
        metadata: {
          source: finding.source,
          run_id: params.message.runId,
          command_id: params.message.commandId,
          message_id: params.message.messageId,
          trigger: 'worker_queue',
          reason_code: params.message.reason,
          source_writeback_outcome: sourceWritebackOutcome,
        },
      });
    })
  );

  return {
    dismissed: true,
    findingSource: finding.source,
    commandStatus: 'succeeded',
    resultCode: 'FINDING_DISMISSED',
  };
}
