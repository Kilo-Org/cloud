import type { NextResponse } from 'next/server';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { getGatewayCatalogAuth, resolveGatewayBearer } from './gateway-bearer';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  catalogJsonResponse,
  hasNonAnonymousAuthorization,
  withoutHeadBody,
  type CatalogCacheScope,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';
import {
  getEffectiveModelDecision,
  resolveOrganizationDefaultModelPolicy,
  resolveOrganizationMemberModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

export async function handleEmbeddingModelsRequest(request: Request): Promise<NextResponse> {
  const catalog = await getKiloEmbeddingModelCatalogFromDatabase();
  if (!catalog) {
    return catalogJsonResponse(
      request,
      { error: 'Embedding model metadata is temporarily unavailable.' },
      { cacheScope: 'perCaller', status: 503, headers: { 'Retry-After': '30' } }
    );
  }
  const bearer = await resolveGatewayBearer(request.headers);
  const auth = await getGatewayCatalogAuth(request.headers, bearer ?? undefined);
  if (auth?.authFailedResponse) return withoutHeadBody(request, auth.authFailedResponse);
  if (auth?.organizationId && auth.user) {
    // Resolve the member's policy once, then evaluate each catalog model
    // against it — the policy context is a transaction + several queries.
    const policy =
      bearer?.kind === 'uts-org-bot' && bearer.botUserId === undefined
        ? await resolveOrganizationDefaultModelPolicy({ organizationId: auth.organizationId })
        : await resolveOrganizationMemberModelPolicy({
            organizationId: auth.organizationId,
            kiloUserId: auth.user.id,
            fromDb: readDb,
          });
    const models = [];
    for (const model of catalog.models) {
      if ((await getEffectiveModelDecision(policy, model.id)).allowed) models.push(model);
    }
    if (models.length === 0) {
      return catalogJsonResponse(
        request,
        { error: 'No embedding models are available through your organization groups.' },
        { cacheScope: 'perCaller', status: 409 }
      );
    }
    const modelIds = new Set(models.map(model => model.id));
    const aliases = Object.fromEntries(
      Object.entries(catalog.aliases).filter(([, modelId]) => modelIds.has(modelId))
    );
    return catalogJsonResponse(
      request,
      {
        ...catalog,
        defaultModel: modelIds.has(catalog.defaultModel) ? catalog.defaultModel : models[0].id,
        models,
        aliases,
      },
      { cacheScope: 'perCaller' }
    );
  }
  const cacheScope: CatalogCacheScope =
    auth?.user || hasNonAnonymousAuthorization(request.headers) ? 'perCaller' : 'shared';
  return catalogJsonResponse(request, catalog, {
    cacheScope,
    cacheRoute: 'embedding-models',
  });
}
