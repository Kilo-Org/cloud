import { connection } from 'next/server';
import { MODELS_BY_PROVIDER_ADMIN_URL } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGatewayCatalogAuth, resolveGatewayBearer } from './gateway-bearer';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  catalogJsonResponse,
  hasNonAnonymousAuthorization,
  withoutHeadBody,
  type CatalogCacheScope,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import {
  getEffectiveModelDecision,
  isModelAllowedForProviderKey,
  resolveOrganizationDefaultModelPolicy,
  resolveOrganizationMemberModelPolicy,
  type EffectiveModelDecision,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { createBatchedProviderLookup } from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

function isDecisionRouteAllowed(decision: EffectiveModelDecision, providerSlug: string): boolean {
  return (
    decision.allowed &&
    (!decision.eligibleProviderRoutes ||
      decision.eligibleProviderRoutes.has(normalizeInferenceProviderId(providerSlug)))
  );
}

export async function handleModelsByProviderRequest(request: Request) {
  await connection();

  // Served from the shared snapshot cache: one database read per TTL, not one
  // per request.
  const snapshot = await getModelsByProviderSnapshot();

  if (snapshot === null) {
    throw new Error(
      'No models data found in database. Use the admin panel at ' + MODELS_BY_PROVIDER_ADMIN_URL
    );
  }

  const bearer = await resolveGatewayBearer(request.headers);
  const auth = await getGatewayCatalogAuth(request.headers, bearer ?? undefined);
  if (auth?.authFailedResponse) return withoutHeadBody(request, auth.authFailedResponse);
  if (auth?.organizationId && auth.user) {
    // Filter to the caller's own member-effective access so the catalog agrees
    // with what the gateway (`llm-proxy.ts`) will actually allow. Owners
    // and billing managers see their own access too; the policy editor uses the
    // dedicated `organizations.groups.getPolicyEditorData` endpoint for the full
    // catalog + ceiling instead of this one.
    const policy =
      bearer?.kind === 'uts-org-bot' && bearer.botUserId === undefined
        ? await resolveOrganizationDefaultModelPolicy({ organizationId: auth.organizationId })
        : await resolveOrganizationMemberModelPolicy({
            organizationId: auth.organizationId,
            kiloUserId: auth.user.id,
            fromDb: readDb,
          });
    const uniqueModelIds = [
      ...new Set(
        snapshot.providers.flatMap(provider =>
          provider.models.map(model => getSnapshotModelVariantId(model))
        )
      ),
    ];
    const providerLookup = createBatchedProviderLookup(uniqueModelIds);
    const decisionMemo = new Map<string, Promise<EffectiveModelDecision>>();
    const getModelDecision = (modelId: string) => {
      let decision = decisionMemo.get(modelId);
      if (!decision) {
        decision = getEffectiveModelDecision(policy, modelId, providerLookup);
        decisionMemo.set(modelId, decision);
      }
      return decision;
    };
    const providers = [];
    for (const provider of snapshot.providers) {
      const models = [];
      for (const model of provider.models) {
        // Evaluate the variant this provider actually serves (e.g. `x/y:free`),
        // not the collapsed slug, so a provider that only offers the free
        // variant is judged on that variant's routes. A BYOK-only provider is
        // only ever the organization's own catalog-mode key, judged as routing
        // judges that key.
        const modelId = getSnapshotModelVariantId(model);
        const allowed = provider.byokOnly
          ? await isModelAllowedForProviderKey(policy, modelId, provider.slug, providerLookup)
          : isDecisionRouteAllowed(await getModelDecision(modelId), provider.slug);
        if (allowed) models.push(model);
      }
      if (models.length > 0) providers.push({ ...provider, models });
    }
    // Per-caller body: must never populate a shared cache entry.
    return catalogJsonResponse(
      request,
      {
        ...snapshot,
        providers,
        total_providers: providers.length,
        total_models: providers.reduce((total, provider) => total + provider.models.length, 0),
      },
      { cacheScope: 'perCaller' }
    );
  }

  // Organization members receive a filtered body from this route, and any
  // authenticated caller or credential-bearing request must never share a
  // cache entry with the public catalog.
  const cacheScope: CatalogCacheScope =
    auth?.user || hasNonAnonymousAuthorization(request.headers) ? 'perCaller' : 'shared';
  return catalogJsonResponse(request, snapshot, {
    cacheScope,
    cacheRoute: 'models-by-provider',
  });
}
