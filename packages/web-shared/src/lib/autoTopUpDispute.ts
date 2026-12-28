import 'server-only';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { stripe_dispute_cases } from '@kilocode/db/schema';
import { StripeDisputeCaseStatus } from '@kilocode/db/schema-types';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { AUTO_TOP_UP_DISPUTE_DISABLED_REASON_PREFIX } from '@kilocode/web-shared/lib/autoTopUpConstants';

export type DisputeCaseReader = Pick<DrizzleConnection, 'select'>;

export type AutoTopUpDisputeOwner =
  | { type: 'organization'; organizationId: string }
  | { type: 'user'; kiloUserId: string };

const ACCEPTED_DISPUTE_CASE_STATUSES = [
  StripeDisputeCaseStatus.Processing,
  StripeDisputeCaseStatus.Accepted,
  StripeDisputeCaseStatus.EnforcementFailed,
];

/**
 * Returns the auto-top-up disabled reason when an accepted (or in-progress acceptance) dispute
 * case exists for the owner, even before dispute enforcement updates the config row or when the
 * config row was deleted or recreated.
 */
export async function findAcceptedDisputeDisabledReason(
  owner: AutoTopUpDisputeOwner,
  database: DisputeCaseReader = db
): Promise<string | null> {
  const ownerFilter =
    owner.type === 'organization'
      ? eq(stripe_dispute_cases.organization_id, owner.organizationId)
      : eq(stripe_dispute_cases.kilo_user_id, owner.kiloUserId);

  const [disputeCase] = await database
    .select({ stripeDisputeId: stripe_dispute_cases.stripe_dispute_id })
    .from(stripe_dispute_cases)
    .where(
      and(
        ownerFilter,
        or(
          inArray(stripe_dispute_cases.status, ACCEPTED_DISPUTE_CASE_STATUSES),
          isNotNull(stripe_dispute_cases.accepted_at)
        )
      )
    )
    .limit(1);

  return disputeCase
    ? `${AUTO_TOP_UP_DISPUTE_DISABLED_REASON_PREFIX}${disputeCase.stripeDisputeId}`
    : null;
}
