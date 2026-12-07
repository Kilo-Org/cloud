import { classifyOrganizationEntitlement } from '@kilocode/organization-entitlement';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import {
  organization_memberships,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import { withTimeout } from '@kilocode/worker-utils';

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
  const [organization] = await db
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      createdAt: organizations.created_at,
      freeTrialEndAt: organizations.free_trial_end_at,
      requireSeats: organizations.require_seats,
      settings: organizations.settings,
    })
    .from(organizations)
    .where(eq(organizations.id, input.organizationId))
    .limit(1);

  const [membership] = await db
    .select({ id: organization_memberships.id })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, input.organizationId),
        eq(organization_memberships.kilo_user_id, input.userId)
      )
    )
    .limit(1);

  const [child] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .where(
      and(
        eq(organizations.parent_organization_id, input.organizationId),
        isNull(organizations.deleted_at),
        eq(organization_memberships.kilo_user_id, input.userId)
      )
    )
    .limit(1);

  if (organization === undefined) {
    return {
      organizationState: 'missing',
      directMembership: membership !== undefined,
      trialExpiredForEnforcement: null,
      childMembership: child !== undefined,
    };
  }
  if (organization.deletedAt !== null) {
    return {
      organizationState: 'deleted',
      directMembership: membership !== undefined,
      trialExpiredForEnforcement: null,
      childMembership: child !== undefined,
    };
  }

  const [purchase] = await db
    .select({ subscriptionStatus: organization_seats_purchases.subscription_status })
    .from(organization_seats_purchases)
    .where(eq(organization_seats_purchases.organization_id, input.organizationId))
    .orderBy(desc(organization_seats_purchases.created_at))
    .limit(1);
  const entitlement = classifyOrganizationEntitlement({
    organization: {
      created_at: organization.createdAt,
      free_trial_end_at: organization.freeTrialEndAt,
      require_seats: organization.requireSeats,
      settings: organization.settings,
    },
    latestSeatPurchaseStatus: purchase?.subscriptionStatus ?? null,
    now,
  });

  return {
    organizationState: 'live',
    directMembership: membership !== undefined,
    trialExpiredForEnforcement: entitlement.isTrialExpiredForEnforcement,
    childMembership: child !== undefined,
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
  const emit = (cause: OrganizationUnavailableCause, facts?: OrganizationVisibilityFacts) =>
    console.log(
      JSON.stringify(
        organizationUnavailableRecord({
          affectedTurns: input.affectedTurns,
          cause,
          ...(facts === undefined ? {} : { facts }),
        })
      )
    );

  if (input.readFacts === undefined) {
    emit('check_unavailable');
    return;
  }
  try {
    const facts = await withTimeout(
      input.readFacts(),
      CHECK_TIMEOUT_MS,
      'Organization visibility check timed out'
    );
    emit(organizationUnavailableCause(facts), facts);
  } catch {
    emit('check_unavailable');
  }
}
