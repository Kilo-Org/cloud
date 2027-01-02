import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { parseModelValidationRequest } from './model-validation-request';
import { modelValidationResponse, type ModelValidationResponse } from './model-validation-contract';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getGatewayCatalogAuth, resolveGatewayBearer } from './gateway-bearer';
import { getDirectByokModelsForUser } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { customRouterModelId, isCustomRouterModelId } from '@kilocode/auto-routing-contracts';
import { listUsableCustomRouters } from '@kilocode/web-shared/lib/ai-gateway/custom-routers';
import { isUnreadableOrganizationError, organizationMemberCatalog } from './organization-catalog';
import { tagPersonalByokAvailability, type PersonalCatalogSharedReads } from './personal-catalog';
import type { OrganizationCatalogSharedReads } from '@kilocode/web-shared/lib/organizations/organization-models';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';

export type ModelValidationSharedReads = OrganizationCatalogSharedReads &
  PersonalCatalogSharedReads;

/**
 * Answers from the member-effective organization catalog, the same catalog the
 * organization model routes list and the gateway enforces at inference time. The
 * caller's authentication already proved the membership, so the member subject
 * needs no `allowNonMember`.
 */
async function availableForOrganizationMember(params: {
  organizationId: string;
  kiloUserId: string;
  modelId: string;
  countryCode: string | null;
  fromDb?: typeof readDb;
  requireCustomRouterLookup?: boolean;
  organizationBot?: boolean;
  sharedReads?: ModelValidationSharedReads;
}) {
  try {
    const catalog = await organizationMemberCatalog({
      organizationId: params.organizationId,
      kiloUserId: params.kiloUserId,
      countryCode: params.countryCode,
      endpoint: 'openrouter/models/validate',
      organizationBot: params.organizationBot === true,
      ...(params.fromDb && { fromDb: params.fromDb }),
      ...(params.sharedReads && { sharedReads: params.sharedReads }),
      ...(params.requireCustomRouterLookup &&
        isCustomRouterModelId(params.modelId) && { requireCustomRouterLookup: true }),
    });
    // The composed catalog already carries the custom routers usable in this context as
    // their virtual model ids, so one membership test covers catalog and router ids alike.
    return catalog.data.some(model => model.id === params.modelId);
  } catch (error) {
    // An organization this credential can no longer read offers nothing to retry, and the
    // catalog route reports the same read as a failure rather than models, so it reads as
    // no available models instead of a failed check.
    if (isUnreadableOrganizationError(error)) {
      return false;
    }
    throw error;
  }
}

export async function isGatewayModelAvailable(params: {
  modelId: string;
  countryCode: string | null;
  payer?: { kiloUserId: string; organizationId: string | null; organizationBot?: boolean };
  fromDb?: typeof readDb;
  requireCustomRouterLookup?: boolean;
  sharedReads?: ModelValidationSharedReads;
}): Promise<boolean> {
  const { modelId, countryCode, payer, fromDb, sharedReads } = params;
  if (payer?.organizationId) {
    return availableForOrganizationMember({
      organizationId: payer.organizationId,
      kiloUserId: payer.kiloUserId,
      modelId,
      countryCode,
      fromDb,
      organizationBot: payer.organizationBot === true,
      ...(params.requireCustomRouterLookup && { requireCustomRouterLookup: true }),
      ...(sharedReads && { sharedReads }),
    });
  }

  const models = await getEnhancedOpenRouterModels({ countryCode, fromDb: fromDb ?? readDb });
  if (!Array.isArray(models.data)) {
    throw new Error('Model catalog returned invalid data');
  }
  // Validation only needs the requested model. Check personal keys and connections only if
  // the BYOK-only rules would otherwise hide it from the caller's list.
  const matches = models.data.filter(model => model.id === modelId);
  if ((await withoutUnservableByokOnlyModels(matches)).length > 0) return true;
  if (payer && matches.length > 0) {
    const tagged = sharedReads
      ? await tagPersonalByokAvailability(payer.kiloUserId, matches, undefined, sharedReads)
      : await tagPersonalByokAvailability(payer.kiloUserId, matches);
    if (tagged.some(model => model.hasUserByokAvailable)) return true;
  }
  const byokModels = await (async () => {
    if (!payer) return [];
    if (sharedReads?.loadEnabledByokProviders && sharedReads.loadDirectByokModels) {
      const loadEnabled = sharedReads.loadEnabledByokProviders.bind(sharedReads);
      const loadModels = sharedReads.loadDirectByokModels.bind(sharedReads);
      const keys = await loadEnabled({ type: 'user', id: payer.kiloUserId });
      return loadModels(keys);
    }
    return getDirectByokModelsForUser(payer.kiloUserId);
  })();
  const customRouters =
    payer && isCustomRouterModelId(modelId)
      ? await listUsableCustomRouters({ userId: payer.kiloUserId, organizationId: null })
      : [];
  return (
    appendLocalFakeDeterministicCatalogModels(byokModels).some(model => model.id === modelId) ||
    customRouters.some(router => customRouterModelId(router.ownerType, router.slug) === modelId)
  );
}

/**
 * Scope rule: this route answers for the credential's own scope. An anonymous caller
 * or a personal credential is answered from the personal catalog, personal BYOK keys
 * and personal custom routers. A credential bound to an organization is answered from
 * the member-effective organization catalog. A request that selects an organization
 * with the request header must use the organization route instead.
 */
export async function handleModelValidationRequest(request: NextRequest) {
  const bodyResult = await parseModelValidationRequest(request);
  if (!bodyResult.success) {
    return bodyResult.response;
  }

  if (request.headers.get(ORGANIZATION_ID_HEADER)) {
    return NextResponse.json(
      { error: 'Organization-scoped validation must use /api/organizations/[id]/models/validate' },
      { status: 400 }
    );
  }

  const bearer = await resolveGatewayBearer(request.headers);
  const auth = await getGatewayCatalogAuth(request.headers, bearer ?? undefined);
  if (auth?.authFailedResponse) return auth.authFailedResponse;
  const countryCode = requestCountryCode(request.headers);
  try {
    const available = await isGatewayModelAvailable({
      modelId: bodyResult.data.modelId,
      countryCode,
      payer: auth?.user
        ? {
            kiloUserId: auth.user.id,
            organizationId: auth.organizationId ?? null,
            organizationBot: bearer?.kind === 'uts-org-bot' && bearer.botUserId === undefined,
          }
        : undefined,
    });
    return NextResponse.json<ModelValidationResponse>(modelValidationResponse(available));
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'openrouter/models/validate' },
      extra: {
        action: 'validating_model',
        userId: auth?.user?.id,
        organizationId: auth?.organizationId,
      },
    });
    return NextResponse.json(
      { error: 'Failed to validate model', message: 'Error from model catalog' },
      { status: 500 }
    );
  }
}
