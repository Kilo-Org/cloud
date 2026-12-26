/**
 * Security Audit Log Service
 *
 * Provides append-only audit logging for all security agent actions.
 * Follows the createAuditLog pattern from src/lib/organizations/organization-audit-logs.ts.
 */

import 'server-only';
import { security_audit_log } from '@kilocode/db/schema';
import type { SecurityAuditLogEntry } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq, like, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { SecurityAuditLogAction } from '../core/enums';
import type { SecurityReviewOwner } from '../core/types';
import { captureException } from '@sentry/nextjs';
import { REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS } from '@kilocode/worker-utils/security-finding-audit';
import type { OrganizationAccess } from '@kilocode/web-shared/lib/admin/support-access';
import { CORPORATE_EMAIL_DOMAINS } from '@kilocode/web-shared/lib/auth/constants';
import { escapeLikePattern } from '@/lib/sql-like';

export { SecurityAuditLogAction };

type ReportableSecurityFindingAuditAction =
  (typeof REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS)[number];
type NonReportableSecurityAuditLogAction = Exclude<
  SecurityAuditLogAction,
  ReportableSecurityFindingAuditAction
>;

const reportableSecurityFindingAuditActions = new Set<string>(
  REPORTABLE_SECURITY_FINDING_AUDIT_ACTIONS
);

type CreateSecurityAuditLogParams = {
  owner: SecurityReviewOwner;
  actor_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
  action: NonReportableSecurityAuditLogAction;
  resource_type: string;
  resource_id: string;
  before_state?: Record<string, unknown>;
  after_state?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  tx?: DrizzleTransaction;
};

export async function createSecurityAuditLog(
  params: CreateSecurityAuditLogParams
): Promise<SecurityAuditLogEntry> {
  if (reportableSecurityFindingAuditActions.has(params.action)) {
    throw new Error('Reportable Security Finding activity requires canonical audit writer');
  }

  const {
    owner,
    actor_id,
    actor_email,
    actor_name,
    action,
    resource_type,
    resource_id,
    before_state,
    after_state,
    metadata,
    tx,
  } = params;

  const owned_by_organization_id =
    'organizationId' in owner ? (owner.organizationId ?? null) : null;
  const owned_by_user_id = 'userId' in owner ? (owner.userId ?? null) : null;

  const [entry] = await (tx ?? db)
    .insert(security_audit_log)
    .values({
      owned_by_organization_id,
      owned_by_user_id,
      actor_id,
      actor_email,
      actor_name,
      action,
      resource_type,
      resource_id,
      before_state,
      after_state,
      metadata,
    })
    .returning();

  return entry;
}

/**
 * Fire-and-forget audit log: logs errors to Sentry instead of throwing.
 * Use this in paths where audit logging should never block the main operation.
 */
export function logSecurityAudit(params: CreateSecurityAuditLogParams): void {
  createSecurityAuditLog(params).catch(error => {
    captureException(error, {
      tags: { operation: 'createSecurityAuditLog' },
      extra: { action: params.action, resource_type: params.resource_type },
    });
  });
}

export async function logSecurityAuditAndWait(
  params: CreateSecurityAuditLogParams,
  timeoutMs = 1500
): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  try {
    await Promise.race([
      createSecurityAuditLog(params),
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error(`Security audit log write timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    captureException(error, {
      tags: { operation: 'createSecurityAuditLog' },
      extra: { action: params.action, resource_type: params.resource_type },
    });
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Whether an organization's audit records show staff actors unmasked. Only a
 * request the organization procedure admitted through the legacy staff path
 * (support access off), which the shared guard checked for this exact
 * operation and organization, sees them. A member, staff included, and a
 * support grant, which stands in for a customer role, read the masked actors a
 * customer sees.
 */
export function canCallerReadStaffAuditActors(access: OrganizationAccess): boolean {
  return access.kind === 'legacy_admin';
}

const platformAdminEmailSuffixes = CORPORATE_EMAIL_DOMAINS.map(domain => `@${domain}`);

const MASKED_STAFF_ACTOR_EMAIL = 'admin@kilocode.ai';

/** Whether the mailbox belongs to an eligible platform-admin domain. */
function isPlatformAdminActorEmail(actorEmail: string | null): boolean {
  return (
    actorEmail !== null && platformAdminEmailSuffixes.some(suffix => actorEmail.endsWith(suffix))
  );
}

/**
 * The actor filter for a log whose staff actors `maskKiloAdminActors` hides. A match on a real
 * staff address would confirm what the mask hides, so only the masked label selects staff rows.
 */
export function auditActorEmailFilter(
  column: AnyColumn,
  actorEmail: string,
  callerReadsStaffActors: boolean
): SQL {
  if (callerReadsStaffActors || !isPlatformAdminActorEmail(actorEmail)) {
    return eq(column, actorEmail);
  }
  if (actorEmail !== MASKED_STAFF_ACTOR_EMAIL) return sql`false`;
  return (
    or(
      ...platformAdminEmailSuffixes.map(suffix => like(column, `%${escapeLikePattern(suffix)}`))
    ) ?? sql`false`
  );
}

/** Audit actor fields are generic unless the caller has the platform admin permission. */
export function maskKiloAdminActors<
  T extends { actor_id: string | null; actor_email: string | null; actor_name: string | null },
>(logs: T[], isRequestingUserKiloAdmin: boolean): T[] {
  if (isRequestingUserKiloAdmin) return logs;
  return logs.map(log => {
    if (isPlatformAdminActorEmail(log.actor_email)) {
      return {
        ...log,
        actor_id: '00000000-0000-0000-0000-000000000000',
        actor_email: MASKED_STAFF_ACTOR_EMAIL,
        actor_name: 'Kilo Admin',
      };
    }
    return log;
  });
}
