import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import type {
  OpenRouterModelsResponse,
  OpenRouterProvidersResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
  OpenRouterModel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { getCloudAgentModelAvailability } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import * as z from 'zod';
import { type OrganizationModelAudience } from '@kilocode/app-shared/organizations';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';

const NO_PROVIDERS: NormalizedProvider[] = [];

export function useOpenRouterModels(enabled = true) {
  return useQuery<OpenRouterModelsResponse>({
    queryKey: ['openrouter-models'],
    enabled,
    queryFn: async (): Promise<OpenRouterModelsResponse> => {
      const response = await fetch('/api/openrouter/models');
      if (!response.ok) {
        throw new Error(`Failed to fetch models: ${response.status} ${response.statusText}`);
      }
      const body = await response.json();
      const { OpenRouterModelsResponseSchema } =
        await import('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas');
      return OpenRouterModelsResponseSchema.parse(body);
    },
  });
}

export function useOpenRouterProviders() {
  return useQuery<OpenRouterProvidersResponse>({
    queryKey: ['openrouter-providers'],
    queryFn: async (): Promise<OpenRouterProvidersResponse> => {
      const response = await fetch('/api/openrouter/providers');
      if (!response.ok) {
        throw new Error(`Failed to fetch providers: ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      const { OpenRouterProvidersResponseSchema } =
        await import('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas');
      return OpenRouterProvidersResponseSchema.parse(data);
    },
  });
}

/**
 * The model list a picker offers, read over tRPC rather than the `/api` REST
 * routes: those authenticate with the web session, and the app shell's session
 * cookie only covers `/app-shell`, so its pages read the same list through
 * `/app-shell/api/trpc`. The query carries an organization id or not, and the
 * procedure answers with that organization's list or the caller's own.
 */
export function useModelSelectorList(
  organizationId: string | undefined,
  enabled = true,
  audience: OrganizationModelAudience = 'member',
  cacheOptions?: { staleTime: number; gcTime: number }
) {
  const trpc = useTRPC();
  const query = useQuery({
    ...cacheOptions,
    ...trpc.models.selectorList.queryOptions({ organizationId, audience }, { enabled }),
  });

  return {
    data: query.data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}

/**
 * Resolve gateway alias entries to their current target model ids through the
 * narrow alias-target endpoint. Disabled when there are no unresolved aliases,
 * so concrete pools issue no request at all.
 */
export function useAliasTargets(aliases: readonly string[], enabled = true) {
  const trpc = useTRPC();
  const normalized = useMemo(() => [...new Set(aliases)].sort(), [aliases]);
  const effectiveEnabled = enabled && normalized.length > 0;
  const query = useQuery({
    ...trpc.models.aliasTargets.queryOptions(normalized.length > 0 ? { aliases: normalized } : {}, {
      enabled: effectiveEnabled,
    }),
    enabled: effectiveEnabled,
  });
  const data = useMemo(() => new Map(Object.entries(query.data ?? {})), [query.data]);

  return {
    data,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}

export function useCloudAgentModelSelectorList({
  organizationId,
  enabled,
  model,
  cacheTime,
}: {
  organizationId?: string;
  enabled: boolean;
  model?: string;
  cacheTime: number;
}) {
  const trpc = useTRPC();
  const client = useRawTRPCClient();
  const queryClient = useQueryClient();
  const sharedInput = { organizationId, audience: 'member' as const };
  const queryKey = trpc.models.selectorList.queryKey(sharedInput);
  const input = model ? { ...sharedInput, cloudAgentSelectedModel: model } : sharedInput;
  const query = useQuery({
    enabled,
    queryKey,
    staleTime: cacheTime,
    gcTime: cacheTime,
    queryFn: async ({ signal }) => {
      const { cloudAgentModelAvailable: _serverAvailability, ...catalog } =
        await client.models.selectorList.query(input, { signal });
      return catalog;
    },
  });
  const previousModelRef = useRef(model);
  useEffect(() => {
    const previousModel = previousModelRef.current;
    previousModelRef.current = model;
    if (enabled && previousModel !== model && model && query.error) void query.refetch();
  }, [enabled, model, query.error, query.refetch]);
  const cloudAgentModelAvailable = useMemo(
    () => getCloudAgentModelAvailability(query.data?.data, model),
    [model, query.data]
  );

  return {
    data: query.data,
    cloudAgentModelAvailable,
    isLoading: query.isLoading,
    isChecking: query.fetchStatus !== 'idle',
    error: query.error,
    refetch: query.refetch,
    invalidate: () => void queryClient.invalidateQueries({ queryKey, exact: true }),
  };
}

export function useOpenRouterModelsAndProviders(enabled = true) {
  const query = useQuery({
    queryKey: ['openrouter-models-and-providers'],
    enabled,
    queryFn: async (): Promise<NormalizedOpenRouterResponse> => {
      const response = await fetch('/api/openrouter/models-by-provider');
      if (!response.ok) {
        throw new Error(`Failed to fetch: ${response.status} ${response.statusText}`);
      }
      const body: unknown = await response.json();
      const { NormalizedOpenRouterResponse: normalizedResponseSchema } =
        await import('@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types');
      const parsedResponse = normalizedResponseSchema.safeParse(body);
      if (!parsedResponse.success) {
        throw new Error('Failed to parse response:\n' + z.prettifyError(parsedResponse.error));
      }
      return parsedResponse.data;
    },
  });

  // The parsed catalog already carries canonical provider records.
  const providers = query.data?.providers ?? NO_PROVIDERS;

  // Extract all models from all providers for backward compatibility (only models with endpoints)
  const models = useMemo((): OpenRouterModel[] => {
    if (!query.data) return [];

    // A model can be offered by multiple providers. For consumers that just want a list of
    // selectable model ids, dedupe by model slug.
    // BYOK-only providers copy models other providers list, with no Kilo pricing, so they are skipped.
    const modelBySlug = new Map<string, OpenRouterModel>();
    for (const provider of query.data.providers) {
      if (provider.byokOnly) continue;
      for (const model of provider.models) {
        if (!model.endpoint) continue;
        if (!modelBySlug.has(model.slug)) {
          modelBySlug.set(model.slug, model);
        }
      }
    }

    const modelsWithEndpoints = [...modelBySlug.values()];
    return modelsWithEndpoints;
  }, [query.data]);

  return {
    models,
    providers,
    isLoading: query.isLoading,
    refetch: query.refetch,
    error: query.error,
  };
}
