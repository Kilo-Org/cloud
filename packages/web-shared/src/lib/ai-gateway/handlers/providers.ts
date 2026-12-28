import type { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import type * as z from 'zod';
import { OpenRouterProvidersResponseSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { getModelsByProviderSnapshot } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-snapshot.server';
import { toPublicProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/stored-catalog';
import type { StoredModelsByProvider } from '@kilocode/db/schema-types';
import { getDirectByokProviderListings } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { catalogJsonResponse } from '@kilocode/web-shared/lib/ai-gateway/handlers/catalog-cache-headers';

type ProviderListEntry = z.infer<typeof OpenRouterProvidersResponseSchema>['data'][number];

/**
 * Appends direct BYOK providers that the snapshot lacks. The snapshot lists a
 * direct BYOK provider as BYOK-only only while it serves catalog models (see
 * `injectDirectByokProviders`), so the others are added here.
 */
export function withDirectByokProviders(
  providers: ReadonlyArray<ProviderListEntry>,
  directByokProviders: ReadonlyArray<ProviderListEntry> = getDirectByokProviderListings().map(
    toPublicProvider
  )
): ProviderListEntry[] {
  const slugs = new Set(providers.map(provider => provider.slug));
  return [...providers, ...directByokProviders.filter(provider => !slugs.has(provider.slug))].sort(
    (a, b) => a.name.localeCompare(b.name)
  );
}

/** Parsed providers for one snapshot; `null` marks a snapshot that failed validation. */
const compiledProviders = new WeakMap<
  StoredModelsByProvider,
  { data: ProviderListEntry[] } | null
>();

/**
 * Validates one snapshot and merges the direct BYOK listings. The snapshot cache
 * hands out the same object until it refreshes, so both the parse and the report
 * of a validation failure happen once per snapshot instead of once per request.
 * Reusing the `{ data }` wrapper keeps the body reference stable for the shared
 * serialized response cache.
 */
function compileProviders(snapshot: StoredModelsByProvider): { data: ProviderListEntry[] } | null {
  const compiled = compiledProviders.get(snapshot);
  if (compiled !== undefined) return compiled;

  let result: { data: ProviderListEntry[] } | null;
  try {
    result = {
      data: withDirectByokProviders(
        OpenRouterProvidersResponseSchema.shape.data.parse(snapshot.providers)
      ),
    };
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'openrouter/providers' },
      extra: {
        action: 'validating_providers',
      },
    });
    result = null;
  }
  compiledProviders.set(snapshot, result);
  return result;
}

/**
 * Test using:
 * curl -vvv 'http://localhost:3000/api/openrouter/providers'
 */
export async function handleProvidersRequest(request?: Request): Promise<NextResponse> {
  try {
    const snapshot = await getModelsByProviderSnapshot();
    if (snapshot === null) {
      return catalogJsonResponse(
        request,
        { error: 'Service Unavailable', message: 'Providers data not yet available' },
        { cacheScope: 'perCaller', status: 503 }
      );
    }
    const responseBody = compileProviders(snapshot);
    if (responseBody === null) {
      return catalogJsonResponse(
        request,
        { error: 'Internal Server Error', message: 'Failed to fetch providers' },
        { cacheScope: 'perCaller', status: 500 }
      );
    }
    return catalogJsonResponse(request, responseBody, {
      cacheScope: 'shared',
      cacheRoute: 'openrouter/providers',
    });
  } catch (error) {
    captureException(error, {
      tags: { endpoint: 'openrouter/providers' },
      extra: {
        action: 'fetching_providers',
      },
    });
    return catalogJsonResponse(
      request,
      { error: 'Internal Server Error', message: 'Failed to fetch providers' },
      { cacheScope: 'perCaller', status: 500 }
    );
  }
}
