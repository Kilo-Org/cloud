import 'server-only';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { stripe_dispute_cases } from '@kilocode/db/schema';
import { StripeDisputeCaseStatus } from '@kilocode/db/schema-types';
import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { AUTO_TOP_UP_DISPUTE_DISABLED_REASON_PREFIX } from '@kilocode/web-shared/lib/autoTopUpConstants';

type DisputeCaseReader = Pick<typeof db | DrizzleTransaction, 'select'>;

const ACCEPTED_DISPUTE_CASE_STATUSES = [
  StripeDisputeCaseStatus.Processing,
  StripeDisputeCaseStatus.Accepted,
  StripeDisputeCaseStatus.EnforcementFailed,
];

/**
 * Returns the dispute-disabled reason for an organization when an accepted (or in-progress
 * acceptance) dispute case exists, even if the auto-top-up config row was deleted. The config row
 * also carries the reason when present; this durable lookup keeps the lock from being cleared by
 * deleting or recreating that row.
 */
export async function findOrganizationAcceptedDisputeReason(
  organizationId: string,
  database: DisputeCaseReader = db
): Promise<string | null> {
  const [disputeCase] = await database
    .select({ stripeDisputeId: stripe_dispute_cases.stripe_dispute_id })
    .from(stripe_dispute_cases)
    .where(
      and(
        eq(stripe_dispute_cases.organization_id, organizationId),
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
