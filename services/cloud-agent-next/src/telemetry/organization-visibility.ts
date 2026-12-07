import { classifyOrganizationEntitlement } from '@kilocode/organization-entitlement';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { WorkerDb } from '@kilocode/db/client';
import {
  organization_memberships,
  organization_seats_purchases,
  organizations,
} from '@kilocode/db/schema';
import { withTimeout } from '@kilocode/worker-utils';
import { getPgDb } from '../db/pg.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';

/**
 * Closed set of reasons a turn can fail with `organization_unavailable`: the
 * Kilo runtime reported that the session's team is not in the account profile,
 * which is the one list the runtime loads before it can serve a model. The
 * names are the Cloud-side state at the moment of the failure; the runtime's
 * own check is the profile's `getProfileOrganizations` view, which lists a live
 * organization only while the account holds a direct membership and the
 * organization is not access-blocked, and hides a parent organization of a
 * live child the account belongs to.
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

const CHECK_TIMEOUT_MS = 2_000;

/**
 * Names the Cloud-side state that keeps the organization out of the account
 * profile. The order follows the profile's own filters: a deleted organization
 * and a missing membership never produce a row, then the access-blocked filter
 * runs, then the parent-organization filter. `not_explained` means the profile
 * should list the organization, so the cause is elsewhere (a different account
 * or token than the one that started the session).
 */
export function organizationUnavailableCause(
  facts: OrganizationVisibilityFacts
): OrganizationUnavailableCause {
  if (facts.organizationState !== 'live') return 'organization_deleted';
  if (!facts.directMembership) return 'membership_missing';
  if (facts.trialExpiredForEnforcement === true) return 'trial_expired';
  if (facts.childMembership) return 'parent_organization_hidden';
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
 * Emits one bounded diagnostic for a turn that failed with
 * `organization_unavailable`. The fields are the profile's own inputs plus the
 * closed cause, never an identifier. A failed read is `check_unavailable`, so a
 * broken diagnostic can never be mistaken for a healthy organization.
 */
export async function logOrganizationUnavailableCause(input: {
  env: Pick<Env, 'HYPERDRIVE'>;
  userId: string;
  organizationId: string;
  sessionId: string;
}): Promise<void> {
  const record = (cause: OrganizationUnavailableCause, facts?: OrganizationVisibilityFacts) =>
    logger
      .withFields({
        logTag: 'cloud_agent_organization_unavailable_cause',
        cause,
        ...(facts === undefined
          ? {}
          : {
              organizationState: facts.organizationState,
              directMembership: facts.directMembership,
              trialExpiredForEnforcement: facts.trialExpiredForEnforcement,
              childMembership: facts.childMembership,
            }),
        sessionId: input.sessionId,
      })
      .warn('Cloud Agent organization unavailable cause');

  try {
    const facts = await withTimeout(
      readOrganizationVisibilityFacts(getPgDb(input.env), {
        userId: input.userId,
        organizationId: input.organizationId,
      }),
      CHECK_TIMEOUT_MS,
      'Organization visibility check timed out'
    );
    record(organizationUnavailableCause(facts), facts);
  } catch {
    record('check_unavailable');
  }
}
