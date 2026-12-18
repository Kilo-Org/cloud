import type { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getOpenRouterTranscriptionModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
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
  getProviderLookupForModels,
  resolveOrganizationDefaultModelPolicy,
  resolveOrganizationMemberModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';

/**
 * Test using:
 * curl -vvv 'http://localhost:3000/api/gateway/transcription-models'
 */
export async function handleTranscriptionModelsRequest(
  request: Request
): Promise<NextResponse<{ error: string; message?: string } | OpenRouterModelsResponse>> {
  try {
    const dataPromise = getOpenRouterTranscriptionModels();
    const authPromise = (async () => {
      const bearer = await resolveGatewayBearer(request.headers);
      const auth = await getGatewayCatalogAuth(request.headers, bearer ?? undefined, {
        organizationOnly: true,
      });
      return { bearer, auth };
    })();
    const [data, { bearer, auth }] = await Promise.all([dataPromise, authPromise]);
    if (auth?.authFailedResponse) return withoutHeadBody(request, auth.authFailedResponse);
    if (auth?.organizationId && auth.user && Array.isArray(data.data)) {
      // Resolve the member's policy once, then evaluate each catalog model.
      const policy =
        bearer?.kind === 'uts-org-bot' && bearer.botUserId === undefined
          ? await resolveOrganizationDefaultModelPolicy({
              organizationId: auth.organizationId,
              fromDb: readDb,
            })
          : await resolveOrganizationMemberModelPolicy({
              organizationId: auth.organizationId,
              kiloUserId: auth.user.id,
              fromDb: readDb,
            });
      const providerLookup =
        policy.memberGrant.mode === 'unrestricted'
          ? undefined
          : await getProviderLookupForModels(data.data.map(model => model.id));
      const decisions = await Promise.all(
        data.data.map(model => getEffectiveModelDecision(policy, model.id, providerLookup))
      );
      const models = data.data.filter((_, index) => decisions[index]?.allowed);
      return catalogJsonResponse(request, { ...data, data: models }, { cacheScope: 'perCaller' });
    }
    const cacheScope: CatalogCacheScope =
      auth?.user || hasNonAnonymousAuthorization(request.headers) ? 'perCaller' : 'shared';
    return catalogJsonResponse(request, data, { cacheScope });
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'gateway/transcription-models' },
      extra: { action: 'fetching_transcription_models' },
    });
    return catalogJsonResponse(
      request,
      { error: 'Failed to fetch transcription models', message: 'Error from OpenRouter API' },
      { cacheScope: 'perCaller', status: 500 }
    );
  }
}
