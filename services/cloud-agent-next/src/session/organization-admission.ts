import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import type { WorkerDb } from '@kilocode/db/client';
import { organizations } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationEntitlementFields,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { classifyOrganizationEntitlement } from '@kilocode/organization-entitlement';
import { TRPCError } from '@trpc/server';
import { SECURITY_AGENT_PLATFORM } from '@kilocode/worker-utils/security-auto-analysis-policy';
import { and, eq, isNull } from 'drizzle-orm';
import { CODE_REVIEW_REPLAY_ORIGIN, CODE_REVIEW_REPLAY_WORKLOAD } from '../session-identity.js';

/**
 * One countable line per automation session creation the Worker refuses before
 * it registers a session. The record carries a fixed reason and coarse
 * categories only: no account, organization, session or trigger identifier.
 */
export const AUTOMATION_ADMISSION_BLOCKED_LOG_TAG = 'cloud_agent_automation_admission_blocked';

/**
 * One countable line per automation session creation whose entitlement lookup
 * failed. The lookup failure is not a confirmed trial block, and its error is
 * not logged: a query error can carry the organization id.
 */
export const AUTOMATION_ADMISSION_CHECK_FAILED_LOG_TAG =
  'cloud_agent_automation_admission_check_failed';

export const AUTOMATION_ADMISSION_CHECK_FAILED_MESSAGE = 'Could not verify organization access.';

/** The product surface that started the run, coarse enough to log without an identifier. */
export type AutomationAdmissionOrigin =
  | 'webhook'
  | 'code-review'
  | 'code-review-replay'
  | 'security-analysis'
  | 'automation';

/**
 * The automation origin of a session creation, or null when the caller is not
 * an automation producer. A service workload is an internal service calling on
 * behalf of a workflow; a bot grant is a UTS automation run. An interactive
 * caller has neither and keeps its existing admission path.
 */
export function automationAdmissionOrigin(input: {
  internalServiceWorkload?: string;
  botGrantPlatform?:
    | 'slack'
    | 'github'
    | 'discord'
    | typeof SECURITY_AGENT_PLATFORM
    | 'code-review'
    | 'webhook';
  /** The session's creation label, which also names a legacy caller with no STS workload. */
  createdOnPlatform?: string;
}): AutomationAdmissionOrigin | null {
  if (input.botGrantPlatform !== undefined) {
    if (input.botGrantPlatform === 'code-review') return 'code-review';
    if (input.botGrantPlatform === SECURITY_AGENT_PLATFORM) return 'security-analysis';
    if (input.botGrantPlatform === 'webhook') return 'webhook';
    // A Slack, GitHub or Discord bot session is still an automated Cloud Agent
    // start for an organization, so it takes the same entitlement gate.
    return 'automation';
  }

  const workload = input.internalServiceWorkload;
  if (workload === 'kilo-code-review-worker') return 'code-review';
  if (workload === CODE_REVIEW_REPLAY_WORKLOAD) return 'code-review-replay';
  if (workload === 'security-auto-analysis') return 'security-analysis';
  if (workload === 'cloudflare-webhook-agent-ingest') return 'webhook';
  // `web` is the app's interactive caller (and a bot grant was handled above).
  // A web caller that also presents an automation creation label is treated as
  // automation: for a blocked organization that refusal is correct, and for an
  // active one the label changes nothing. An unknown workload keeps its
  // existing path rather than becoming a gate.
  if (workload !== undefined && workload !== 'web') return null;

  // A legacy internal-key caller has no STS workload, so its creation label is
  // the only automation signal. Only labels that name an automation producer
  // map; a web or CLI create keeps its existing path.
  const platform = input.createdOnPlatform;
  if (platform === 'code-review') return 'code-review';
  if (platform === CODE_REVIEW_REPLAY_ORIGIN) return 'code-review-replay';
  if (platform === SECURITY_AGENT_PLATFORM) return 'security-analysis';
  if (platform === 'webhook' || platform === 'scheduled') return 'webhook';
  return null;
}

/**
 * Whether a live organization's trial hard-expired with no replacing
 * entitlement. This is the state the account profile hides, so the runtime
 * cannot list the organization's catalog and the first turn fails with
 * organization_unavailable after a sandbox exists.
 *
 * The seat-purchase read is the same append-only rule as the profile and
 * `requireActiveSubscriptionOrTrial`. A missing or deleted organization answers
 * null: the existing existence and membership checks own that refusal.
 */
export async function readOrganizationTrialBlocked(input: {
  db: WorkerDb;
  organizationId: string;
  now?: Date;
}): Promise<boolean | null> {
  const [organization] = await input.db
    .select({
      billingEntitlement: billingOrganizationEntitlementFields(),
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
    })
    .from(organizations)
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
    .limit(1);

  if (organization === undefined) return null;

  if (!organization.billingEntitlement) return true;
  return classifyOrganizationEntitlement({
    organization: organization.billingEntitlement,
    latestSeatPurchaseStatus: organization.latestSeatPurchaseStatus,
    now: input.now ?? new Date(),
  }).isTrialExpiredForEnforcement;
}

/**
 * The record is built here, not through the request logger, so it carries
 * exactly these fields and none of the request's inherited tags (which can hold
 * account, organization and session identifiers).
 */
export function automationAdmissionBlockedRecord(input: {
  origin: AutomationAdmissionOrigin;
  procedure: string;
  now?: Date;
}) {
  return {
    message: 'Cloud Agent automation admission blocked',
    level: 'warn' as const,
    time: (input.now ?? new Date()).toISOString(),
    logTag: AUTOMATION_ADMISSION_BLOCKED_LOG_TAG,
    reason: 'organization_access_blocked',
    origin: input.origin,
    procedure: input.procedure,
  };
}

export function automationAdmissionCheckFailedRecord(input: {
  origin: AutomationAdmissionOrigin;
  procedure: string;
  now?: Date;
}) {
  return {
    message: 'Cloud Agent automation admission check failed',
    level: 'error' as const,
    time: (input.now ?? new Date()).toISOString(),
    logTag: AUTOMATION_ADMISSION_CHECK_FAILED_LOG_TAG,
    reason: 'organization_access_lookup_failed',
    origin: input.origin,
    procedure: input.procedure,
  };
}

/**
 * Refuses an automation session for an access-blocked organization before the
 * session is registered. The caller re-evaluates on the next attempt, so
 * renewal needs no stored state. Throws FORBIDDEN with the sentence the app
 * already maps to its plan-refusal copy. A failed entitlement read throws a
 * generic INTERNAL_SERVER_ERROR and records its own stable event.
 */
export async function assertOrganizationAutomationAdmitted(input: {
  db: WorkerDb;
  organizationId: string;
  origin: AutomationAdmissionOrigin;
  procedure: string;
  now?: Date;
}): Promise<void> {
  let blocked: boolean | null;
  try {
    blocked = await readOrganizationTrialBlocked(input);
  } catch {
    // The database error can carry its bound parameters, including the
    // organization id, so only the stable record below is emitted.
    console.log(
      JSON.stringify(
        automationAdmissionCheckFailedRecord({
          origin: input.origin,
          procedure: input.procedure,
          ...(input.now === undefined ? {} : { now: input.now }),
        })
      )
    );
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: AUTOMATION_ADMISSION_CHECK_FAILED_MESSAGE,
    });
  }
  if (blocked !== true) return;

  console.log(
    JSON.stringify(
      automationAdmissionBlockedRecord({
        origin: input.origin,
        procedure: input.procedure,
        ...(input.now === undefined ? {} : { now: input.now }),
      })
    )
  );
  throw new TRPCError({ code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE });
}
