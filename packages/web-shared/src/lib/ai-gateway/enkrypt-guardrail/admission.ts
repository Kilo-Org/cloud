import 'server-only';

import type { NextResponse } from 'next/server';
import {
  isOrganizationBot,
  organizationBotUsageUserId,
} from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { accountBalanceMicrodollars } from '@kilocode/worker-utils/account-access';
import { isAutoTopUpInFlight } from '@kilocode/web-shared/lib/autoTopUpInFlight';
import { topUpInProgressResponse } from '@kilocode/web-shared/lib/ai-gateway/credits-blocked-responses';
import type { GatewayCaller } from '@kilocode/web-shared/lib/ai-gateway/gateway-admission';
import type {
  BalanceAndOrgSettings,
  BalancePayer,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { enkryptOrganizationCreditsRequiredResponse } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/responses';
import {
  createEnkryptCreditBudget,
  ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS,
  type EnkryptCreditBudget,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-budget';
import {
  enkryptInputGuardrailAppliesTo,
  enkryptInputGuardrailGroupId,
  resolveEnkryptInputGuardrail,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/settings';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { EnkryptGuardrailRequest } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/verdict-cache';

export { ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-budget';

type EnkryptInputGuardrailScope = Pick<
  EnkryptGuardrailRequest,
  'organizationId' | 'kiloUserId' | 'config'
> & {
  creditBudget: EnkryptCreditBudget;
};

type EnkryptGuardrailAdmission =
  | { kind: 'admitted'; inputGuardrail: EnkryptInputGuardrailScope | null }
  | { kind: 'rejected'; response: NextResponse };

function organizationBalanceMicrodollars(payer: BalancePayer | undefined): number {
  if (!payer) return 0;
  return accountBalanceMicrodollars({
    total_microdollars_acquired: payer.totalMicrodollarsAcquired,
    microdollars_used: payer.microdollarsUsed,
  });
}

/**
 * A guardrail limited to a group applies when the member's groups cannot be read, so a failed
 * lookup scans rather than letting requests through unchecked.
 */
async function isInEnkryptInputGuardrailGroup(
  organizationId: string,
  settings: BalanceAndOrgSettings['settings'],
  memberGroupIds: () => Promise<readonly string[]>
): Promise<boolean> {
  if (enkryptInputGuardrailGroupId(settings) === null) return true;
  try {
    return enkryptInputGuardrailAppliesTo(settings, await memberGroupIds());
  } catch (error) {
    warnExceptInTest('[enkrypt-guardrail] member groups unavailable; scanning the request', {
      organization_id: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

async function rejectAdmission(
  organizationId: string,
  principalKiloUserId: string,
  balanceMicrodollars: number
): Promise<EnkryptGuardrailAdmission> {
  const response = (await isAutoTopUpInFlight({
    userId: principalKiloUserId,
    organizationId,
  }))
    ? topUpInProgressResponse()
    : enkryptOrganizationCreditsRequiredResponse(
        organizationId,
        fromMicrodollars(balanceMicrodollars)
      );
  return { kind: 'rejected', response };
}

/**
 * An organization with an input guardrail must have at least one Enkrypt call's reserved credit
 * available before Enkrypt is called, even when the request itself is free, BYOK, or exempt from
 * paid-usage checks. The check accounts for other in-flight reservations and recently incurred
 * unbilled Enkrypt spend, and reserves an initial call hold. An input guardrail limited to a group
 * that the member is not in does not apply to them.
 */
export async function admitEnkryptGuardrail(
  caller: GatewayCaller,
  account: Pick<BalanceAndOrgSettings, 'settings' | 'payer'>,
  memberGroupIds: () => Promise<readonly string[]>
): Promise<EnkryptGuardrailAdmission> {
  if (caller.kind !== 'signed-in' || !caller.organizationId) {
    return { kind: 'admitted', inputGuardrail: null };
  }
  const { organizationId, user } = caller;
  const principalKiloUserId =
    isOrganizationBot(caller.botId) && caller.organizationId
      ? organizationBotUsageUserId(caller.organizationId)
      : user.id;
  const resolvedInputConfig = resolveEnkryptInputGuardrail(organizationId, account.settings);
  const inputConfig =
    resolvedInputConfig &&
    (await isInEnkryptInputGuardrailGroup(organizationId, account.settings, memberGroupIds))
      ? resolvedInputConfig
      : null;
  if (inputConfig === null) {
    return { kind: 'admitted', inputGuardrail: null };
  }
  const balanceMicrodollars = organizationBalanceMicrodollars(account.payer);
  if (!account.payer || balanceMicrodollars < ENKRYPT_MIN_ADMISSION_BALANCE_MICRODOLLARS) {
    return rejectAdmission(organizationId, principalKiloUserId, balanceMicrodollars);
  }
  const creditBudget = createEnkryptCreditBudget(organizationId, account.payer);
  const reserved = await creditBudget.reserveInitial();
  if (!reserved.ok) {
    return rejectAdmission(organizationId, principalKiloUserId, reserved.availableMicrodollars);
  }
  return {
    kind: 'admitted',
    inputGuardrail: {
      organizationId,
      kiloUserId: principalKiloUserId,
      config: inputConfig,
      creditBudget,
    },
  };
}
