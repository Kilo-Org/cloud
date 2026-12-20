import type { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import { getGatewayCatalogAuth, resolveGatewayBearer } from './gateway-bearer';
import { authorizeBotCatalog } from './bot-catalog-auth';
import { getDirectByokModels } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getEnabledByokProviders } from '@kilocode/web-shared/lib/ai-gateway/byok';
import { organizationMemberCatalog, usableCustomRouters } from './organization-catalog';
import { tagPersonalByokAvailability } from './personal-catalog';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  addAutoRoutingModels,
  addCustomRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import {
  enkryptSnapshotRevision,
  getEnkryptBenchmarks,
  publishEnkryptModels,
} from '@kilocode/web-shared/lib/model-stats/enkrypt';
import {
  catalogJsonResponse,
  catalogRevisionKey,
  hasNonAnonymousAuthorization,
  withoutHeadBody,
  type CatalogCacheScope,
} from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';

async function modelResponse(
  request: Request,
  response: OpenRouterModelsResponse,
  cacheScope: CatalogCacheScope,
  fromDb: ModelStatsLoadClient,
  revisionParts?: readonly unknown[]
) {
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  // A caller that does not pass the stable input snapshots gets the response
  // itself as its revision, never an empty list that would collide.
  const stableParts = revisionParts && revisionParts.length > 0 ? revisionParts : [response];
  const revisionKey =
    cacheScope === 'shared' || cacheScope === 'sharedByCountry'
      ? catalogRevisionKey(
          'openrouter/models',
          ...stableParts,
          snapshot,
          enkryptSnapshotRevision(snapshot)
        )
      : undefined;
  return catalogJsonResponse(
    request,
    {
      ...response,
      data: publishEnkryptModels(response.data, snapshot),
    },
    { cacheScope, cacheRoute: 'openrouter/models', revisionKey }
  );
}

/**
 * The personal catalog for a signed-in caller: the enhanced model list with the
 * auto-routing entries, that caller's BYOK availability and their usable custom
 * routers, and the Enkrypt benchmarks folded in.
 *
 * Both transports answer from here — this module's REST handler and the
 * `models.selectorList` query — so a page gets the same list whether it reads
 * the catalog over `/api/openrouter/models` or over tRPC. The app shell needs
 * that: its session cookie only covers `/app-shell`, so its pages read the list
 * through `/app-shell/api/trpc`.
 */
export async function getPersonalModelList(params: {
  user: { id: string };
  countryCode: string | null;
  fromDb?: ModelStatsLoadClient;
  endpoint?: string;
}): Promise<OpenRouterModelsResponse> {
  const { user, countryCode, fromDb = readDb, endpoint = 'openrouter/models' } = params;
  const data = await getEnhancedOpenRouterModels({ countryCode, fromDb, includeEnkrypt: false });
  if (!Array.isArray(data.data)) {
    return data;
  }
  const [enabledKeys, customRouters] = await Promise.all([
    getEnabledByokProviders(readDb, { type: 'user', id: user.id }),
    usableCustomRouters({ userId: user.id, organizationId: null, endpoint }),
  ]);
  const [byokModels, modelsWithByokAvailability] = await Promise.all([
    getDirectByokModels(enabledKeys),
    tagPersonalByokAvailability(user.id, data.data, enabledKeys),
  ]);
  const models = await addAutoRoutingModels(
    await withoutUnservableByokOnlyModels(modelsWithByokAvailability)
  );
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return {
    data: publishEnkryptModels(
      appendLocalFakeDeterministicCatalogModels(
        addCustomRouterModels(models.concat(byokModels), customRouters)
      ),
      snapshot
    ),
  };
}

/**
 * Test using:
 * curl -vvv 'http://localhost:3000/api/openrouter/models'
 */
export async function handleModelsRequest(
  request: Request
): Promise<NextResponse<{ error: string; message?: string } | OpenRouterModelsResponse>> {
  const bot = await authorizeBotCatalog(request, { kind: 'gateway' });
  if (bot.kind === 'refused') return withoutHeadBody(request, bot.response);
  const bearer = bot.kind === 'bot' ? null : await resolveGatewayBearer(request.headers);
  const auth =
    bot.kind === 'bot'
      ? {
          authFailedResponse: null,
          user: { id: bot.userId },
          organizationId: bot.organizationId,
        }
      : await getGatewayCatalogAuth(request.headers, bearer ?? undefined);
  if (auth?.authFailedResponse) return withoutHeadBody(request, auth.authFailedResponse);
  const countryCode = requestCountryCode(request.headers);
  try {
    if (auth?.organizationId && auth.user) {
      return await modelResponse(
        request,
        await organizationMemberCatalog({
          organizationId: auth.organizationId,
          kiloUserId: auth.user.id,
          countryCode,
          endpoint: 'openrouter/models',
          organizationBot: bearer?.kind === 'uts-org-bot' && bearer.botUserId === undefined,
        }),
        'perCaller',
        readDb
      );
    }

    if (!auth?.user) {
      const publicScope: CatalogCacheScope = hasNonAnonymousAuthorization(request.headers)
        ? 'perCaller'
        : 'sharedByCountry';
      const data = await getEnhancedOpenRouterModels({
        countryCode,
        fromDb: readDb,
        includeEnkrypt: false,
      });
      if (!Array.isArray(data.data)) {
        // The passed-through body belongs to the catalog for this request
        // country, so it carries the same directive as the catalog response.
        return catalogJsonResponse(request, data, {
          cacheScope: publicScope,
          cacheRoute: 'openrouter/models',
          revisionKey:
            publicScope === 'perCaller' ? undefined : catalogRevisionKey('openrouter/models', data),
        });
      }
      const revisionParts: unknown[] = [];
      const visibleModels = await withoutUnservableByokOnlyModels(
        data.data,
        undefined,
        revisionParts
      );
      const models = await addAutoRoutingModels(visibleModels, revisionParts);
      return await modelResponse(
        request,
        {
          data: appendLocalFakeDeterministicCatalogModels(models),
        },
        publicScope,
        readDb,
        [data.data, ...revisionParts]
      );
    }

    const personal = await getPersonalModelList({
      user: auth.user,
      countryCode,
      fromDb: readDb,
      endpoint: 'openrouter/models',
    });
    // A body derived for the calling user: it must never populate a shared
    // cache entry.
    return catalogJsonResponse(request, personal, { cacheScope: 'perCaller' });
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'openrouter/models' },
      extra: {
        action: 'fetching_models',
        userId: auth?.user?.id,
        organizationId: auth?.organizationId,
      },
    });
    return catalogJsonResponse(
      request,
      { error: 'Failed to fetch models', message: 'Error from OpenRouter API' },
      { cacheScope: 'perCaller', status: 500 }
    );
  }
}
