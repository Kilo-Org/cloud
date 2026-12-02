import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import * as z from 'zod';
import { ORGANIZATION_MODEL_AUDIENCES } from '@kilocode/app-shared/organizations';
import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { getGatewayCatalogAuth } from './gateway-bearer';
import { authorizeBenchmarkCatalog } from './benchmark-catalog-auth';
import {
  getDirectByokCatalogServing,
  getDirectByokModelsForUser,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { organizationMemberCatalog, usableCustomRouters } from './organization-catalog';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getUserByokProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { tagOpenAiChatGptByokModels } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import {
  addAutoRoutingModels,
  addCustomRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { requestCountryCode } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import {
  getEnkryptBenchmarks,
  publishEnkryptModels,
} from '@kilocode/web-shared/lib/model-stats/enkrypt';
import { CATALOG_CACHE_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';

async function modelResponse(
  response: OpenRouterModelsResponse,
  cacheScope: keyof typeof CATALOG_CACHE_HEADERS,
  fromDb: ModelStatsLoadClient
) {
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return NextResponse.json(
    {
      ...response,
      data: publishEnkryptModels(response.data, snapshot),
    },
    { headers: CATALOG_CACHE_HEADERS[cacheScope] }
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
  const data = await getEnhancedOpenRouterModels({ countryCode, fromDb });
  if (!Array.isArray(data.data)) {
    return data;
  }
  const models = await addAutoRoutingModels(data.data);

  const [byokModels, enabledByokProviderIds, directByokCatalogServing, customRouters] =
    await Promise.all([
      getDirectByokModelsForUser(user.id),
      getUserByokProviderIds(readDb, user.id),
      getDirectByokCatalogServing({ type: 'user', id: user.id }),
      usableCustomRouters({ userId: user.id, organizationId: null, endpoint }),
    ]);
  const modelsWithByokAvailability = await tagClaudeBillingByokModels(
    { kind: 'personal', kiloUserId: user.id },
    await tagOpenAiChatGptByokModels(
      { kiloUserId: user.id, organizationId: null },
      addDirectByokCatalogAvailability(
        await addUserByokAvailability(models, enabledByokProviderIds),
        directByokCatalogServing
      )
    )
  );
  const snapshot = await getEnkryptBenchmarks({ fromDb });
  return {
    data: publishEnkryptModels(
      appendLocalFakeDeterministicCatalogModels(
        addCustomRouterModels(modelsWithByokAvailability.concat(byokModels), customRouters)
      ),
      snapshot
    ),
  };
}

/**
 * Test using:
 * curl -vvv 'http://localhost:3000/api/openrouter/models'
 */
const AudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES).optional();

export async function handleModelsRequest(
  request: Request
): Promise<NextResponse<{ error: string; message?: string } | OpenRouterModelsResponse>> {
  const audience = AudienceSchema.safeParse(
    new URL(request.url).searchParams.get('audience') ?? undefined
  );
  if (!audience.success) {
    return NextResponse.json({ error: 'Invalid audience' }, { status: 400 });
  }
  const benchmark = await authorizeBenchmarkCatalog(request, { kind: 'gateway' });
  if (benchmark.kind === 'refused') return benchmark.response;
  const auth =
    benchmark.kind === 'benchmark'
      ? {
          authFailedResponse: null,
          user: { id: benchmark.userId },
          organizationId: benchmark.organizationId,
        }
      : await getGatewayCatalogAuth(request.headers);
  if (auth?.authFailedResponse) return auth.authFailedResponse;
  if (audience.data === 'shared_services' && !auth?.organizationId) {
    return NextResponse.json({ error: 'An organization is required' }, { status: 400 });
  }
  const countryCode = requestCountryCode(request.headers);
  try {
    if (auth?.organizationId && auth.user) {
      return await modelResponse(
        await organizationMemberCatalog({
          organizationId: auth.organizationId,
          kiloUserId: auth.user.id,
          countryCode,
          endpoint: 'openrouter/models',
          audience: audience.data ?? 'member',
        }),
        'perCaller',
        readDb
      );
    }

    if (!auth?.user) {
      const data = await getEnhancedOpenRouterModels({ countryCode, fromDb: readDb });
      if (!Array.isArray(data.data)) {
        // The passed-through body belongs to the catalog for this request
        // country, so it carries the same directive as the catalog response.
        return NextResponse.json(data, { headers: CATALOG_CACHE_HEADERS.sharedByCountry });
      }
      const models = await addAutoRoutingModels(data.data);
      return await modelResponse(
        {
          data: appendLocalFakeDeterministicCatalogModels(models),
        },
        'sharedByCountry',
        readDb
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
    return NextResponse.json(personal, { headers: CATALOG_CACHE_HEADERS.perCaller });
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'openrouter/models' },
      extra: {
        action: 'fetching_models',
        userId: auth?.user?.id,
        organizationId: auth?.organizationId,
      },
    });
    return NextResponse.json(
      { error: 'Failed to fetch models', message: 'Error from OpenRouter API' },
      { status: 500 }
    );
  }
}
