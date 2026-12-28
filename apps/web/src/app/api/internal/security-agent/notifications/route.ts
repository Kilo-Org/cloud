import {
  SECURITY_NOTIFICATIONS_SCOPES,
  authorizeInternalRouteRequest,
  insufficientScope,
  internalMetadataUrl,
  webStsDeployment,
} from '@/lib/internal-api-auth';
import { captureException } from '@sentry/nextjs';
import { after, NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { activeOrganizationOwnerSql, unblockedAccountSql } from '@kilocode/db';
import { isBlockedAccount } from '@kilocode/app-shared/auth';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  security_findings,
  security_finding_notifications,
} from '@kilocode/db/schema';
import type { SecurityFindingNotificationKind } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { send as sendEmail, type TemplateName } from '@kilocode/web-shared/lib/email';
import {
  dispatchSecurityFindingPush,
  dispatchSecurityLifecyclePush,
} from '@kilocode/web-shared/lib/notifications-worker-client';
import { securityFindingTemplateVars } from '@/lib/security-notification-email-vars';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import { securityLifecyclePayloadShape } from '@kilocode/notifications/schemas';
import { hasSupersededFindingIgnoredReason } from '@kilocode/worker-utils/security-finding-audit';
import {
  SecurityNotificationPolicySchema,
  getEligibleSlaNotificationKind,
  getSecurityNotificationDispatchStatus,
  meetsSecurityNotificationSeverityMinimum,
  type SecurityNotificationDispatchResponse,
} from '@kilocode/worker-utils/security-notification-policy';

function dispatchResponse(response: SecurityNotificationDispatchResponse) {
  return NextResponse.json(response, {
    status: getSecurityNotificationDispatchStatus(response.outcome),
  });
}

// The sweep posts the strict `{ notificationId }` shape with no discriminator,
// so a discriminated union on `kind` would break it. A plain union keeps the
// old shape parsing while adding the lifecycle shape.
const NotificationBodySchema = z
  .object({
    notificationId: z.string().uuid(),
  })
  .strict();

const MAX_LIFECYCLE_RECIPIENTS = 1000;

const SecurityLifecycleBodySchema = z
  .object({
    ...securityLifecyclePayloadShape,
    findingId: z.string().uuid(),
    remediationId: z.string().uuid().optional(),
    prUrl: z.url({ protocol: /^https$/ }).optional(),
    recipientUserIds: z.array(z.string().min(1)).min(1).max(MAX_LIFECYCLE_RECIPIENTS),
  })
  .strict();

const BodySchema = z.union([NotificationBodySchema, SecurityLifecycleBodySchema]);

const notificationKindToTemplate = {
  new_finding: 'securityFindingNew',
  sla_warning: 'securityFindingSlaWarning',
  sla_breach: 'securityFindingSlaBreach',
} as const satisfies Record<SecurityFindingNotificationKind, TemplateName>;

function formatDeadline(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return (
    date.toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }) + ' UTC'
  );
}

function securityAgentUrl(
  finding: {
    ownedByOrganizationId: string | null;
    ownedByUserId: string | null;
  },
  path: string
): string {
  if (finding.ownedByOrganizationId) {
    return `${NEXTAUTH_URL}/organizations/${finding.ownedByOrganizationId}/security-agent/${path}`;
  }
  return `${NEXTAUTH_URL}/security-agent/${path}`;
}

function actionUrl(finding: {
  ownedByOrganizationId: string | null;
  ownedByUserId: string | null;
}): string {
  return securityAgentUrl(finding, 'findings');
}

function manageNotificationsUrl(finding: {
  kind: SecurityFindingNotificationKind;
  ownedByOrganizationId: string | null;
  ownedByUserId: string | null;
}): string {
  const tab = finding.kind === 'new_finding' ? 'notifications' : 'sla';
  return securityAgentUrl(finding, `config?tab=${tab}`);
}

async function recipientStillAuthorized(row: {
  recipientUserId: string;
  recipientBlockedAt: string | null;
  recipientBlockedReason: string | null;
  ownedByOrganizationId: string | null;
  ownedByUserId: string | null;
}): Promise<boolean> {
  if (
    isBlockedAccount({
      blockedAt: row.recipientBlockedAt,
      blockedReason: row.recipientBlockedReason,
    })
  ) {
    return false;
  }
  if (row.ownedByUserId) return row.recipientUserId === row.ownedByUserId;
  if (!row.ownedByOrganizationId) return false;

  const [membership] = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.organization_id, row.ownedByOrganizationId),
        eq(organization_memberships.kilo_user_id, row.recipientUserId),
        activeOrganizationOwnerSql()
      )
    )
    .limit(1);

  return Boolean(membership);
}

/**
 * The requested recipients who may see this finding now: the unblocked owner of a personal finding,
 * or the unblocked owners of a live organization. The scope comes from the finding too, so the
 * caller's body decides neither who is told nor whose finding the push opens.
 */
async function authorizedLifecycleAudience(
  findingId: string,
  requestedUserIds: string[]
): Promise<{ scope: string; recipientUserIds: string[] }> {
  const [finding] = await db
    .select({
      ownedByOrganizationId: security_findings.owned_by_organization_id,
      ownedByUserId: security_findings.owned_by_user_id,
    })
    .from(security_findings)
    .where(eq(security_findings.id, findingId))
    .limit(1);
  const organizationId = finding?.ownedByOrganizationId ?? null;
  const ownerUserId = finding?.ownedByUserId ?? null;

  const requestedAndUnblocked = and(
    inArray(kilocode_users.id, requestedUserIds),
    unblockedAccountSql()
  );
  if (organizationId !== null) {
    const rows = await db
      .selectDistinct({ id: kilocode_users.id })
      .from(organization_memberships)
      .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
      .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          activeOrganizationOwnerSql(),
          requestedAndUnblocked
        )
      );
    return { scope: organizationId, recipientUserIds: rows.map(row => row.id) };
  }
  if (ownerUserId === null) return { scope: 'personal', recipientUserIds: [] };
  const rows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(and(eq(kilocode_users.id, ownerUserId), requestedAndUnblocked));
  return { scope: 'personal', recipientUserIds: rows.map(row => row.id) };
}

// The dispatch query LEFT JOINs the GitHub security-scan config onto the
// notification row. The UQ_agent_configs_org_agent_platform and
// UQ_agent_configs_user_agent_platform unique constraints allow at most one
// config per owner/agent_type/platform, so the join cannot multiply rows.
// A null isEnabled means no config matched (absent or ownerless finding).
function currentConfig(row: {
  configIsEnabled: boolean | null;
  configConfig: (typeof agent_configs.$inferSelect)['config'] | null;
}) {
  if (!row.configIsEnabled) return { kind: 'disabled' as const };
  const parsed = SecurityNotificationPolicySchema.safeParse(row.configConfig ?? {});
  if (!parsed.success) return { kind: 'malformed' as const };
  return { kind: 'enabled' as const, policy: parsed.data };
}

function isNotificationStillEligible(
  row: {
    kind: SecurityFindingNotificationKind;
    findingStatus: string;
    severity: string;
    slaDueAt: string | null;
    ignoredReason: string | null;
  },
  policy: z.infer<typeof SecurityNotificationPolicySchema>
): boolean {
  if (row.findingStatus !== 'open') return false;
  if (hasSupersededFindingIgnoredReason(row.ignoredReason)) return false;
  if (row.kind === 'new_finding') {
    return (
      policy.new_finding_notifications_enabled &&
      meetsSecurityNotificationSeverityMinimum(
        row.severity,
        policy.new_finding_notification_min_severity
      )
    );
  }

  const kind = getEligibleSlaNotificationKind({
    status: row.findingStatus,
    isAgentEnabled: true,
    slaEnabled: policy.sla_enabled,
    slaNotificationsEnabled: policy.sla_notifications_enabled,
    severity: row.severity,
    minimumSeverity: policy.sla_notification_min_severity,
    slaDueAt: row.slaDueAt,
    warningDays: policy.sla_notification_warning_days,
    now: new Date(),
    isSuperseded: false,
  });

  return kind === row.kind;
}

export async function POST(req: NextRequest) {
  const auth = await authorizeInternalRouteRequest(
    req,
    'security_notifications',
    'security_agent_notifications'
  );
  if (auth instanceof Response) return auth;

  const rawBody: unknown = await req.json().catch(() => null);
  const parsedBody = BodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }

  // An STS token authorizes only its own sender's shape: Security Sync's dispatch scope a
  // `{ notificationId }` dispatch, Security Auto Analysis's lifecycle scope a lifecycle event.
  if (auth.credential === 'sts') {
    const required =
      'notificationId' in parsedBody.data
        ? SECURITY_NOTIFICATIONS_SCOPES.dispatch
        : SECURITY_NOTIFICATIONS_SCOPES.lifecycle;
    if (auth.scope !== required) {
      console.warn(
        JSON.stringify({
          event: 'internal_service_auth_refused',
          route: 'security_agent_notifications',
          status: 403,
          error: 'insufficient_scope',
          reason: 'body_kind',
        })
      );
      // The body binds the scope after the token verified, so the refusal carries the same
      // RFC 9728 challenge as a scope refusal from the verifier.
      const deployment = await webStsDeployment();
      if (deployment !== null) {
        return insufficientScope(required, internalMetadataUrl(deployment.origin));
      }
      return NextResponse.json(
        { error: 'insufficient_scope', scope: required },
        { status: 403, headers: { 'cache-control': 'no-store' } }
      );
    }
  }

  // Lifecycle events have no persisted `security_finding_notifications` row,
  // so they bypass the notification-row lookup and the email template pipeline
  // entirely and dispatch push only.
  if (!('notificationId' in parsedBody.data)) {
    const body = parsedBody.data;
    const audience = await authorizedLifecycleAudience(body.findingId, body.recipientUserIds);
    if (audience.recipientUserIds.length === 0) {
      return dispatchResponse({ outcome: 'cancelled', reason: 'recipient_not_authorized' });
    }
    // Push must not extend route latency: the security-auto-analysis producer
    // aborts at 10s and would drop the push if the route held the response.
    after(async () => {
      try {
        await dispatchSecurityLifecyclePush({
          ...body,
          scope: audience.scope,
          recipientUserIds: audience.recipientUserIds,
        });
      } catch {
        // Push is best-effort: the lifecycle persist already committed.
      }
    });
    return dispatchResponse({ outcome: 'sent' });
  }

  const [row] = await db
    .select({
      notificationId: security_finding_notifications.id,
      kind: security_finding_notifications.kind,
      notificationStatus: security_finding_notifications.status,
      recipientUserId: security_finding_notifications.recipient_user_id,
      recipientEmail: kilocode_users.google_user_email,
      recipientBlockedAt: kilocode_users.blocked_at,
      recipientBlockedReason: kilocode_users.blocked_reason,
      findingId: security_findings.id,
      ownedByOrganizationId: security_findings.owned_by_organization_id,
      ownedByUserId: security_findings.owned_by_user_id,
      repoFullName: security_findings.repo_full_name,
      findingStatus: security_findings.status,
      severity: security_findings.severity,
      title: security_findings.title,
      description: security_findings.description,
      cveId: security_findings.cve_id,
      ghsaId: security_findings.ghsa_id,
      cvssScore: security_findings.cvss_score,
      slaDueAt: security_findings.sla_due_at,
      ignoredReason: security_findings.ignored_reason,
      configIsEnabled: agent_configs.is_enabled,
      configConfig: agent_configs.config,
    })
    .from(security_finding_notifications)
    .innerJoin(
      security_findings,
      eq(security_findings.id, security_finding_notifications.finding_id)
    )
    .innerJoin(
      kilocode_users,
      eq(kilocode_users.id, security_finding_notifications.recipient_user_id)
    )
    // Organization ownership takes precedence, mirroring the former serial
    // lookup; a user-owned finding matches on the user column only.
    .leftJoin(
      agent_configs,
      and(
        eq(agent_configs.agent_type, 'security_scan'),
        eq(agent_configs.platform, 'github'),
        or(
          and(
            isNotNull(security_findings.owned_by_organization_id),
            eq(agent_configs.owned_by_organization_id, security_findings.owned_by_organization_id)
          ),
          and(
            isNull(security_findings.owned_by_organization_id),
            eq(agent_configs.owned_by_user_id, security_findings.owned_by_user_id)
          )
        )
      )
    )
    .where(eq(security_finding_notifications.id, parsedBody.data.notificationId))
    .limit(1);

  if (!row || row.notificationStatus !== 'sending') {
    return dispatchResponse({ outcome: 'cancelled', reason: 'not_sending' });
  }

  const config = currentConfig(row);
  if (config.kind === 'malformed') {
    return dispatchResponse({ outcome: 'deferred', reason: 'invalid_notification_config' });
  }
  if (config.kind !== 'enabled') {
    return dispatchResponse({ outcome: 'cancelled', reason: 'security_agent_disabled' });
  }

  if (!(await recipientStillAuthorized(row))) {
    return dispatchResponse({ outcome: 'cancelled', reason: 'recipient_not_authorized' });
  }

  if (!isNotificationStillEligible(row, config.policy)) {
    return dispatchResponse({ outcome: 'cancelled', reason: 'finding_ineligible' });
  }

  if (!row.recipientEmail) {
    return dispatchResponse({ outcome: 'permanent_failure', reason: 'no_usable_email' });
  }

  const templateName = notificationKindToTemplate[row.kind];
  const recipientEmail = row.recipientEmail;
  const result = await sendEmail({
    to: recipientEmail,
    templateName,
    templateVars: securityFindingTemplateVars({
      severity: row.severity,
      repositoryName: row.repoFullName,
      findingTitle: row.title,
      description: row.description,
      cveId: row.cveId,
      ghsaId: row.ghsaId,
      cvssScore: row.cvssScore,
      slaDeadline: formatDeadline(row.slaDueAt),
      actionUrl: actionUrl(row),
      manageNotificationsUrl: manageNotificationsUrl(row),
    }),
  }).catch(error => {
    const sanitizedError = sanitizeErrorForTelemetry(error, [recipientEmail]);
    console.error(
      JSON.stringify({
        event: 'security_notification_email_send_failed',
        route: 'security_agent_notifications',
        notificationId: row.notificationId,
        findingId: row.findingId,
        notificationKind: row.kind,
        templateName,
        errorName: sanitizedError.name,
        error: sanitizedError.message,
      })
    );
    captureException(sanitizedError, {
      tags: {
        source: 'security-agent-notifications-api',
        operation: 'security_notification_email_send',
        notificationKind: row.kind,
        templateName,
      },
      extra: {
        notificationId: row.notificationId,
        findingId: row.findingId,
      },
    });
    return null;
  });

  if (!result) {
    return dispatchResponse({ outcome: 'retryable_failure', reason: 'provider_unavailable' });
  }
  if (result.sent) {
    // Push must not extend route latency: the security-sync sweep aborts at 10s
    // and would reschedule, re-entering this route and re-sending the email.
    after(async () => {
      try {
        await dispatchSecurityFindingPush({
          recipientUserId: row.recipientUserId,
          notificationId: row.notificationId,
          findingId: row.findingId,
          scope: row.ownedByOrganizationId ?? 'personal',
          notificationKind: row.kind,
          severity: row.severity,
          repoFullName: row.repoFullName,
          title: row.title,
          ghsaId: row.ghsaId,
        });
      } catch {
        // Push is best-effort: the email was sent; the response stays `sent`.
      }
    });
    return dispatchResponse({ outcome: 'sent' });
  }
  return dispatchResponse({ outcome: 'retryable_failure', reason: 'provider_unavailable' });
}
