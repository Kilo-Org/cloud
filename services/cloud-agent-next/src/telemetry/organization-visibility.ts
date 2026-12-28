import { classifyOrganizationEntitlement } from '@kilocode/organization-entitlement';
import { eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db/client';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationEntitlementFields,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { withTimeout } from '@kilocode/worker-utils';
import { errorDetails } from './error-diagnostics.js';

/**
 * Closed set of reasons a turn can fail with `organization_unavailable`: the
 * Kilo runtime reported that the session's team is not in the account profile,
 * which is the one list the runtime loads before it can serve a model. The
 * names are the Cloud-side state observed after settlement; the runtime's own
 * check is the profile's `getProfileOrganizations` view.
 */
export const ORGANIZATION_UNAVAILABLE_CAUSES = [
  'organization_deleted',
  'membership_missing',
  'trial_expired',
  'parent_organization_hidden',
  'not_explained',
  'check_unavailable',
] as const;
export type OrganizationUnavailableCause = (typeof ORGANIZATION_UNAVAILABLE_CAUSES)[number];

export type OrganizationVisibilityFacts = {
  organizationState: 'live' | 'deleted' | 'missing';
  directMembership: boolean;
  /** `null` when the organization row is missing, so entitlement cannot be read. */
  trialExpiredForEnforcement: boolean | null;
  /** A live child organization of this one that the account directly belongs to. */
  childMembership: boolean;
};

export const ORGANIZATION_UNAVAILABLE_LOG_TAG = 'cloud_agent_organization_unavailable_cause';

const CHECK_TIMEOUT_MS = 2_000;

export type OrganizationCheckFailure = 'timeout' | 'read_error';

export type OrganizationCheckFailureDetails = {
  checkFailure: OrganizationCheckFailure;
  errorName: string;
  sqlState?: string;
};

/**
 * Names the Cloud-side state that keeps the organization out of the account
 * profile. The order follows the profile's own filters in
 * `profileOrganizationsFromRows`: the parent-organization filter runs before the
 * access-blocked filter, so both holding means the parent rule removes the row
 * first. A deleted organization and a missing membership never produce a row at
 * all. `not_explained` means the profile rule would list the organization, so
 * this observation does not resolve the cause.
 */
export function organizationUnavailableCause(
  facts: OrganizationVisibilityFacts
): OrganizationUnavailableCause {
  if (facts.organizationState !== 'live') return 'organization_deleted';
  if (!facts.directMembership) return 'membership_missing';
  if (facts.childMembership) return 'parent_organization_hidden';
  if (facts.trialExpiredForEnforcement === true) return 'trial_expired';
  return 'not_explained';
}

/** Reads the profile inputs for one account and organization. */
export async function readOrganizationVisibilityFacts(
  db: WorkerDb,
  input: { userId: string; organizationId: string; now?: Date }
): Promise<OrganizationVisibilityFacts> {
  const now = input.now ?? new Date();
  const childOrganization = alias(organizations, 'child_organization');
  const childMembership = alias(organization_memberships, 'child_membership');
  const [row] = await db
    .select({
      organizationId: organizations.id,
      deletedAt: organizations.deleted_at,
      billingEntitlement: billingOrganizationEntitlementFields(),
      latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
      directMembership: sql<boolean>`EXISTS (
        SELECT 1
        FROM ${organization_memberships}
        WHERE ${organization_memberships.organization_id} = ${input.organizationId}
          AND ${organization_memberships.kilo_user_id} = ${input.userId}
      )`,
      childMembership: sql<boolean>`EXISTS (
        SELECT 1
        FROM ${organizations} AS ${childOrganization}
        INNER JOIN ${organization_memberships} AS ${childMembership}
          ON ${childMembership.organization_id} = ${childOrganization.id}
        WHERE ${childOrganization.parent_organization_id} = ${input.organizationId}
          AND ${childOrganization.deleted_at} IS NULL
          AND ${childMembership.kilo_user_id} = ${input.userId}
      )`,
    })
    .from(sql`(SELECT 1) AS anchor`)
    .leftJoin(organizations, eq(organizations.id, input.organizationId))
    .leftJoin(billingOrganization, billingOrganizationJoin())
    .limit(1);

  const directMembership = row?.directMembership === true;
  const hasChildMembership = row?.childMembership === true;
  const organization = row?.organizationId ? row : undefined;

  if (organization === undefined) {
    return {
      organizationState: 'missing',
      directMembership,
      trialExpiredForEnforcement: null,
      childMembership: hasChildMembership,
    };
  }
  if (organization.deletedAt !== null) {
    return {
      organizationState: 'deleted',
      directMembership,
      trialExpiredForEnforcement: null,
      childMembership: hasChildMembership,
    };
  }

  const entitlement = organization.billingEntitlement
    ? classifyOrganizationEntitlement({
        organization: organization.billingEntitlement,
        latestSeatPurchaseStatus: organization.latestSeatPurchaseStatus,
        now,
      })
    : null;

  return {
    organizationState: 'live',
    directMembership,
    trialExpiredForEnforcement: entitlement?.isTrialExpiredForEnforcement ?? true,
    childMembership: hasChildMembership,
  };
}

/**
 * The bounded record for one settlement batch. It is built here, not by the
 * logger, so it carries exactly these fields and no inherited tags: the
 * logger's `withFields` merges the request's async tag context, which can hold
 * account, organization and session identifiers.
 */
export function organizationUnavailableRecord(input: {
  affectedTurns: number;
  cause: OrganizationUnavailableCause;
  facts?: OrganizationVisibilityFacts;
  failure?: OrganizationCheckFailureDetails;
  now?: Date;
}) {
  return {
    message: 'Cloud Agent organization unavailable cause',
    level: 'warn' as const,
    time: (input.now ?? new Date()).toISOString(),
    logTag: ORGANIZATION_UNAVAILABLE_LOG_TAG,
    cause: input.cause,
    affectedTurns: input.affectedTurns,
    ...(input.facts === undefined
      ? {}
      : {
          organizationState: input.facts.organizationState,
          directMembership: input.facts.directMembership,
          trialExpiredForEnforcement: input.facts.trialExpiredForEnforcement,
          childMembership: input.facts.childMembership,
        }),
    ...(input.failure === undefined
      ? {}
      : {
          checkFailure: input.failure.checkFailure,
          errorName: input.failure.errorName,
          ...(input.failure.sqlState === undefined ? {} : { sqlState: input.failure.sqlState }),
        }),
  };
}

/**
 * Emits one diagnostic for a settlement batch that failed with
 * `organization_unavailable`. A missing identity or a failed read is
 * `check_unavailable`, so a broken observation is never reported as a healthy
 * organization. The emitted record holds no identifier.
 */
export async function logOrganizationUnavailableCause(input: {
  affectedTurns: number;
  readFacts?: () => Promise<OrganizationVisibilityFacts>;
}): Promise<void> {
  const emit = (
    cause: OrganizationUnavailableCause,
    facts?: OrganizationVisibilityFacts,
    failure?: OrganizationCheckFailureDetails
  ) =>
    console.log(
      JSON.stringify(
        organizationUnavailableRecord({
          affectedTurns: input.affectedTurns,
          cause,
          ...(facts === undefined ? {} : { facts }),
          ...(failure === undefined ? {} : { failure }),
        })
      )
    );

  if (input.readFacts === undefined) {
    emit('check_unavailable');
    return;
  }
  let timedOut = false;
  try {
    const facts = await withTimeout(
      input.readFacts(),
      CHECK_TIMEOUT_MS,
      'Organization visibility check timed out',
      () => {
        timedOut = true;
      }
    );
    emit(organizationUnavailableCause(facts), facts);
  } catch (error) {
    emit('check_unavailable', undefined, {
      checkFailure: timedOut ? 'timeout' : 'read_error',
      ...errorDetails(error),
    });
  }
}
