/**
 * Credit admission for code review dispatch.
 *
 * Code Reviewer reviews run on Cloud Agent sessions, and the cloud-agent-next
 * balance middleware refuses to start a billable session when the paying
 * account cannot cover the minimum balance. Decide that here, before a worker
 * call, so an unaffordable review is reported to the customer instead of
 * preparing a session that cannot run.
 *
 * Reviews keep the balance-check skip only for the cases current source already
 * treats as not billed to the Kilo balance:
 * - free models and BYOK-capable models, mirroring
 *   `createCloudAgentNextClientForModel` in
 *   `apps/web/src/lib/cloud-agent-next/cloud-agent-client.ts`;
 * - OSS-sponsored organizations, the documented exception in
 *   `services/code-review-infra/src/types.ts`.
 *
 * Every model the review will actually run counts: a council review pins each
 * specialist sub-agent to its own model, so the skip applies only when all of
 * them are exempt.
 */

import { CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS } from '@kilocode/app-shared/cloud-agent';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users, organizations, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import {
  accountBalanceMicrodollars,
  findOrganizationMemberBalanceRow,
  organizationMemberBalance,
} from '@kilocode/worker-utils/account-access';
import {
  processLocalExpirations,
  processOrganizationExpirations,
} from '@kilocode/web-shared/lib/creditExpiration';
import { computeCloudAgentNextBalanceCheckEligibilities } from '@/lib/cloud-agent-next/balance-check-eligibility';
import type { Owner } from '../core';

/**
 * Same floor as the Cloud Agent worker's minimum balance. The worker is the
 * enforcing authority; keeping the dispatch gate on the shared value means an
 * unaffordable review is refused here instead of after a session is prepared.
 */
export const MIN_CODE_REVIEW_BALANCE_MICRODOLLARS = CLOUD_AGENT_MIN_BALANCE_MICRODOLLARS;

export type CodeReviewDispatchBilling =
  | {
      skipBalanceCheck: true;
      reason: 'free_model' | 'byok' | 'sponsored_organization';
    }
  /**
   * The organization's Claude connection must be reconnected by an owner.
   * Routing refuses every request for the review model until it is, so no
   * balance and no sponsorship runs the review.
   */
  | { skipBalanceCheck: false; reconnectRequired: true }
  | {
      skipBalanceCheck: false;
      reconnectRequired: false;
      canAfford: boolean;
      balanceMicrodollars: number;
    };

type PayerUserBalance = Pick<
  User,
  'total_microdollars_acquired' | 'microdollars_used' | 'next_credit_expiration_at'
>;

async function loadPayerUserBalance(owner: Owner): Promise<PayerUserBalance | null> {
  const [user] = await db
    .select({
      total_microdollars_acquired: kilocode_users.total_microdollars_acquired,
      microdollars_used: kilocode_users.microdollars_used,
      next_credit_expiration_at: kilocode_users.next_credit_expiration_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, owner.userId))
    .limit(1);
  return user ?? null;
}

async function organizationIsSponsored(organizationId: string): Promise<boolean> {
  const [organization] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return organization?.settings?.oss_sponsorship_tier != null;
}

/**
 * Effective balance for the paying account, mirroring what the worker's
 * `/api/cloud-agent-next/balance` endpoint reports: expired credits are
 * processed first, and organization balances respect the paying member's
 * allowance. Auto top-up scheduling is a request-scoped side effect, so it is
 * intentionally not part of this read.
 */
async function loadOrganizationEffectiveBalance(
  owner: Owner
): Promise<{ sponsored: true } | { sponsored: false; balanceMicrodollars: number }> {
  const expireBefore = new Date();
  const row = await findOrganizationMemberBalanceRow(db, owner.id, owner.userId, 'daily');
  if (!row) {
    return (await organizationIsSponsored(owner.id))
      ? { sponsored: true }
      : { sponsored: false, balanceMicrodollars: 0 };
  }

  if (row.settings?.oss_sponsorship_tier != null) {
    return { sponsored: true };
  }

  let currentRow = row;
  if (row.next_credit_expiration_at && expireBefore >= new Date(row.next_credit_expiration_at)) {
    const expiryResult = await processOrganizationExpirations(owner.id, expireBefore);
    currentRow = { ...row, ...expiryResult };
  }

  return {
    sponsored: false,
    balanceMicrodollars: organizationMemberBalance(currentRow).balanceMicrodollars,
  };
}

async function loadUserEffectiveBalance(owner: Owner, user: PayerUserBalance): Promise<number> {
  const expireBefore = new Date();
  let currentUser = user;
  if (user.next_credit_expiration_at && expireBefore >= new Date(user.next_credit_expiration_at)) {
    const result = await processLocalExpirations(owner.userId, expireBefore);
    currentUser = { ...user, ...result };
  }

  return accountBalanceMicrodollars(currentUser);
}

/**
 * Resolve whether a review on `models` may dispatch with the worker balance
 * check skipped, and when it may not, whether the paying account can cover the
 * worker's minimum admission balance.
 */
export async function resolveCodeReviewDispatchBilling(params: {
  owner: Owner;
  models: readonly string[];
}): Promise<CodeReviewDispatchBilling> {
  const organizationId = params.owner.type === 'org' ? params.owner.id : undefined;

  const eligibilities = await computeCloudAgentNextBalanceCheckEligibilities({
    fromDb: db,
    user: { id: params.owner.userId },
    modelIds: [...new Set(params.models)],
    organizationId,
    includeSharedServicesConnection: true,
  });
  // A reconnect requirement decides the review on its own, regardless of other
  // models, sponsorship, or balance.
  if (eligibilities.some(eligibility => eligibility.reconnectRequired === 'claude_billing')) {
    return { skipBalanceCheck: false, reconnectRequired: true };
  }
  const everyModelExempt = eligibilities.every(
    eligibility => eligibility.isFree || eligibility.hasUserByokAvailable
  );
  const anyByok = eligibilities.some(eligibility => eligibility.hasUserByokAvailable);

  if (everyModelExempt) {
    return { skipBalanceCheck: true, reason: anyByok ? 'byok' : 'free_model' };
  }

  if (params.owner.type === 'org') {
    const organization = await loadOrganizationEffectiveBalance(params.owner);
    if (organization.sponsored) {
      return { skipBalanceCheck: true, reason: 'sponsored_organization' };
    }
    return toBalanceResult(organization.balanceMicrodollars);
  }

  const user = await loadPayerUserBalance(params.owner);
  if (!user) {
    return toBalanceResult(0);
  }

  const balanceMicrodollars = await loadUserEffectiveBalance(params.owner, user);
  return toBalanceResult(balanceMicrodollars);
}

function toBalanceResult(balanceMicrodollars: number): CodeReviewDispatchBilling {
  return {
    skipBalanceCheck: false,
    reconnectRequired: false,
    canAfford: balanceMicrodollars >= MIN_CODE_REVIEW_BALANCE_MICRODOLLARS,
    balanceMicrodollars,
  };
}
