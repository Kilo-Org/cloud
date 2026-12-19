import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import { modelNotAllowedResponse } from '@kilocode/web-shared/lib/ai-gateway/model-routing-responses';
import { ProxyErrorType } from '@kilocode/web-shared/lib/proxy-error-types';
import type { BalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  paidUsageRejection,
  readGatewayBalance,
} from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  resolveOrganizationDefaultModelDecision,
  resolveOrganizationMemberModelDecision,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

export type DirectProviderAccessResult =
  | { rejection: NextResponse; access?: never }
  | {
      rejection?: never;
      access: Pick<BalanceAndOrgSettings, 'balance' | 'plan' | 'payer'>;
    };

export async function checkDirectProviderAccess(params: {
  user: User;
  organizationId: string | undefined;
  model: string;
  provider: string;
  isFreeUsage: boolean;
  hasByok: boolean;
  /** An organization bot key pays from the organization alone. */
  organizationBot?: boolean;
  /**
   * Refuses a request a key of the owner should have served, before the balance check, when the
   * owner's Kilo-credits fallback setting (read from the account's settings) does not allow Kilo
   * to pay instead.
   */
  byokRefusal?: (account: BalanceAndOrgSettings) => NextResponse | null;
}): Promise<DirectProviderAccessResult> {
  const { user, organizationId, model, provider, organizationBot } = params;
  const account = await readGatewayBalance(user, organizationId, model, {
    organizationBot: organizationBot === true,
  });
  const { balance, plan, payer } = account;
  const byokRefusal = params.byokRefusal?.(account);
  if (byokRefusal) return { rejection: byokRefusal };

  const creditsBlocked = paidUsageRejection({
    user,
    organizationId,
    account,
    exempt: params.isFreeUsage || params.hasByok,
    organizationBot: organizationBot === true,
  });
  if (creditsBlocked) {
    // The allowance response needs no extra reads. Keep payment and top-up lookups off autocomplete.
    if (account.balanceLimitedByUserAllowance && !organizationBot) {
      return { rejection: await creditsBlocked() };
    }
    return {
      rejection: NextResponse.json(
        {
          error: { message: 'Insufficient credits' },
          error_type: ProxyErrorType.insufficient_credits,
        },
        { status: 402 }
      ),
    };
  }

  if (organizationId) {
    const decision =
      organizationBot === true
        ? await resolveOrganizationDefaultModelDecision({ organizationId, modelId: model })
        : (
            await resolveOrganizationMemberModelDecision({
              organizationId,
              kiloUserId: user.id,
              modelId: model,
              fromDb: readDb,
            })
          ).decision;
    if (
      !decision.allowed ||
      (decision.eligibleProviderRoutes && !decision.eligibleProviderRoutes.has(provider))
    ) {
      return { rejection: modelNotAllowedResponse() };
    }
  }

  return { access: { balance, plan, payer } };
}
