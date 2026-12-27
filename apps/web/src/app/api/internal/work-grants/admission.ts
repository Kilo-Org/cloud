import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import {
  computeCloudAgentNextBalanceCheckEligibility,
  type BalanceCheckModelEligibility,
} from '@/lib/cloud-agent-next/balance-check-eligibility';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import type { User } from '@kilocode/db/schema';

export function admissionOutcome(status: 204 | 402 | 403 | 503): Response {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
}

export function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

export function startModelAndEligibilityChecks(params: {
  modelId: string;
  organizationId: string | null;
  modelPayer: { kiloUserId: string; organizationId: string | null };
  eligibilityUser: Pick<User, 'id'>;
  requireCustomRouterLookup?: boolean;
  includeSharedServicesConnection?: boolean;
}) {
  return [
    isGatewayModelAvailable({
      fromDb: db,
      modelId: params.modelId,
      countryCode: null,
      payer: params.modelPayer,
      ...(params.requireCustomRouterLookup === undefined
        ? {}
        : { requireCustomRouterLookup: params.requireCustomRouterLookup }),
    }),
    computeCloudAgentNextBalanceCheckEligibility({
      fromDb: db,
      user: params.eligibilityUser,
      modelId: params.modelId,
      organizationId: params.organizationId ?? undefined,
      ...(params.includeSharedServicesConnection === undefined
        ? {}
        : { includeSharedServicesConnection: params.includeSharedServicesConnection }),
    }),
  ] as const;
}

export async function resolveModelAndBalanceAdmission(params: {
  modelResult?: PromiseSettledResult<boolean>;
  eligibilityResult?: PromiseSettledResult<BalanceCheckModelEligibility | null>;
  organizationId: string | null;
  payer: User;
}): Promise<Response> {
  if (params.modelResult && !unwrapSettled(params.modelResult)) return admissionOutcome(403);
  if (params.eligibilityResult) {
    const eligibility = unwrapSettled(params.eligibilityResult);
    if (eligibility) {
      if (eligibility.reconnectRequired) return admissionOutcome(403);
      if (eligibility.isFree || eligibility.hasUserByokAvailable) return admissionOutcome(204);
    }
  }
  const { balance } = await getBalanceAndOrgSettings(
    params.organizationId ?? undefined,
    params.payer
  );
  return admissionOutcome(meetsCloudAgentMinimumBalance(balance) ? 204 : 402);
}
