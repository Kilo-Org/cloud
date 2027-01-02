/* eslint-disable max-lines -- the gateway catalog observer keeps its source-identity cache beside the hook that owns it. */
import {
  getModelVariants,
  type OpenRouterCatalogPricing,
  type OpenRouterClientCatalogModel,
  type OpenRouterClientModelsResponse,
  OpenRouterClientModelsResponseSchema,
} from '@kilocode/app-shared/model-variants';
import {
  encodeOrganizationPathSegment,
  ORGANIZATION_MODEL_AUDIENCES,
  type OrganizationDefaultsResponse,
  OrganizationDefaultsResponseSchema,
  type OrganizationModelAudience,
  organizationModelsPath,
} from '@kilocode/app-shared/organizations';
import { type Effort } from '@kilocode/harness-sdk';
import { type QueryCache, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

import { WEB_BASE_URL } from '@/lib/config';
import { i18n } from '@/i18n';
import { collator } from '@/lib/intl-cache';
import { formatShortModelDisplayName } from '@/lib/model-display-name';
import { catalogVariantEfforts } from '@/lib/chat/effort';
import {
  gatewayModelFields,
  gatewayModelInput,
  type GatewayModelInput,
  replaceGatewayModelCatalog,
} from '@/lib/chat/gateway-model-catalog';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { lookup } from '@/lib/utils';
import { ModelCatalogFetchError, parseCatalogResponse } from './model-catalog-read';

const THINKING_EFFORT_KEYS = {
  none: 'models.thinkingEffort.none',
  minimal: 'models.thinkingEffort.minimal',
  low: 'models.thinkingEffort.low',
  medium: 'models.thinkingEffort.medium',
  high: 'models.thinkingEffort.high',
  xhigh: 'models.thinkingEffort.xhigh',
  max: 'models.thinkingEffort.max',
  off: 'common.off',
  on: 'securityAgent.settingsOverview.on',
} satisfies Record<string, string>;

// ── Types ─────────────────────────────────────────────────────────────

/** US dollars per token, as decimal strings, the way the catalog sends them. */
export type ModelPricing = OpenRouterCatalogPricing;

export type ModelOption = {
  id: string;
  name: string;
  variants: string[];
  /** The effort each variant asks for, as the catalog's variant settings say. */
  variantEfforts?: Record<string, Effort>;
  isPreferred: boolean;
  isFree?: boolean;
  mayTrainOnYourPrompts?: boolean;
  hasUserByokAvailable?: boolean;
  context_length?: number | null;
  pricing?: ModelPricing;
  /** The catalog lists image input for this model. */
  supportsImages?: boolean;
  /** The catalog lists the `tools` parameter for this model; absent when it omits the list. */
  supportsTools?: boolean;
  /** The `yyyy-MM-dd` the model retires, when the catalog entry dates it. */
  retires_on?: string;
};

// ── Pure model-option helpers ─────────────────────────────────────────

/**
 * Preferred rows first — in the server's own `preferredIndex` order, which is
 * meaningful — then the rest in the locale's base-collation order. One shared
 * comparator for every picker surface that re-sorts cached options on a
 * language change: a catalog read served from the query cache keeps the order
 * of the language that fetched it, so each memo re-runs the sort with the
 * language that renders now. Sorts a copy; call it over a cached array.
 */
export function sortModelOptions<
  V extends { name: string; isPreferred?: boolean; preferredIndex?: number },
>(options: V[], language: string): V[] {
  return [...options].sort((a, b) => {
    if (a.isPreferred !== b.isPreferred) {
      return a.isPreferred ? -1 : 1;
    }
    if (a.isPreferred) {
      return (a.preferredIndex ?? 0) - (b.preferredIndex ?? 0);
    }
    return collator(language, { sensitivity: 'base' }).compare(a.name, b.name);
  });
}

/**
 * The `yyyy-MM-dd` a catalog value names, or `undefined` when it is not one. A value off the
 * contract (`2026-11-22T00:00:00Z`, say) loses only its note: the row and the catalog stay.
 */
function retirementDay(value: string | undefined): string | undefined {
  return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

type ProjectedModelOption = ModelOption & {
  isPreferred: boolean;
  preferredIndex?: number;
};

function projectModel(model: OpenRouterClientCatalogModel): ProjectedModelOption {
  const variants = getModelVariants(model.opencode, model.id) ?? {};
  const fields = gatewayModelFields(model);
  return {
    id: model.id,
    name: formatShortModelDisplayName(model.name),
    variants: Object.keys(variants),
    variantEfforts: catalogVariantEfforts(variants),
    isPreferred: model.preferredIndex !== undefined,
    isFree: model.isFree,
    mayTrainOnYourPrompts: model.mayTrainOnYourPrompts,
    hasUserByokAvailable: model.hasUserByokAvailable,
    pricing: model.pricing,
    context_length: fields.context_length,
    supportsImages: fields.supportsImages,
    supportsTools: fields.supportsTools,
    retires_on: retirementDay(model.retires_on),
    ...(model.preferredIndex === undefined ? {} : { preferredIndex: model.preferredIndex }),
  };
}

export function toModelOptions(
  data: OpenRouterClientModelsResponse | undefined,
  language: string
): ModelOption[] {
  if (!data?.data) {
    return [];
  }

  // `sortModelOptions` orders preferred rows first and the rest by `name`;
  // the projection carries every field the option exposes, so the sorted
  // array is the answer. `preferredIndex` stays on the rows past the declared
  // `ModelOption` shape on purpose: the declared interface is what callers
  // read, and the index is the comparator's private ordering input — adding
  // it to the interface would invite re-sorting by it outside this helper.
  return sortModelOptions(data.data.map(projectModel), language);
}

export function thinkingEffortLabel(variant: string): string {
  const key = lookup(THINKING_EFFORT_KEYS, variant);
  return key ? i18n.t(key) : variant;
}

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Wire contract for the openrouter / org models endpoints, shared with the gateway
 * through `@kilocode/app-shared/model-variants`.
 */
export const OpenRouterModelsResponseSchema = OpenRouterClientModelsResponseSchema;

/**
 * The catalogue is a small static list from our own API, and the row that
 * consumes it shows a loading caption while the request is pending. A wall-clock
 * abort turned a slow-but-alive backend into a hard "could not load models"
 * error before the list could arrive, so the fetch has no client timeout: a
 * refused or reset connection still rejects and surfaces the error + Retry,
 * while a stalled response resolves when the backend answers.
 */
export async function fetchModels(
  organizationId: string | undefined,
  audience: OrganizationModelAudience
): Promise<OpenRouterClientModelsResponse> {
  const response = organizationId
    ? await fetchOrganizationModels(organizationId, audience)
    : await fetchPersonalModels();
  if (!response.ok) {
    const error = new ModelCatalogFetchError({
      endpoint: 'models',
      status: response.status,
      statusText: response.statusText,
      audience,
      message: `Failed to fetch models: ${response.status} ${response.statusText}`,
    });
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }

  return parseCatalogResponse({
    response,
    schema: OpenRouterModelsResponseSchema,
    endpoint: 'models',
    audience,
  });
}

/** The personal catalog on the AI gateway origin, under the gateway inference scope. */
async function fetchPersonalModels(): Promise<Response> {
  // Loading the gateway adapter also loads the native UTS credential store.
  const { fetchPersonalGatewayModels } = await import('@/lib/auth/uts-gateway');
  return fetchPersonalGatewayModels();
}

/** The organization catalog on the Kilo API origin, under the caller's organization read scope. */
async function fetchOrganizationModels(
  organizationId: string,
  audience: OrganizationModelAudience
): Promise<Response> {
  const { kiloApiAccessToken } = await import('@/lib/auth/uts-api');
  const { ORGANIZATIONS_SCOPE } = await import('@/lib/auth/uts-config');
  // The personal token serves the organization route: the receiver decides by
  // membership, as it does for the organization tRPC procedures.
  const token = await kiloApiAccessToken(ORGANIZATIONS_SCOPE);
  return fetch(`${WEB_BASE_URL}${organizationModelsPath(organizationId, audience)}`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
}

export async function fetchOrgDefaults(
  organizationId: string
): Promise<OrganizationDefaultsResponse> {
  const { kiloApiAccessToken } = await import('@/lib/auth/uts-api');
  const { ORGANIZATIONS_SCOPE } = await import('@/lib/auth/uts-config');
  const token = await kiloApiAccessToken(ORGANIZATIONS_SCOPE);
  const response = await fetch(
    `${WEB_BASE_URL}/api/organizations/${encodeOrganizationPathSegment(organizationId)}/defaults`,
    {
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    }
  );
  if (!response.ok) {
    const error = new ModelCatalogFetchError({
      endpoint: 'org-defaults',
      status: response.status,
      statusText: response.statusText,
      message: `Failed to fetch org defaults: ${response.status} ${response.statusText}`,
    });
    await response.body?.cancel().catch(() => undefined);
    throw error;
  }
  const defaults = await parseCatalogResponse({
    response,
    schema: OrganizationDefaultsResponseSchema,
    endpoint: 'org-defaults',
  });
  return defaults;
}

// ── Gateway catalog ──────────────────────────────────────────────────

export const AVAILABLE_MODELS_QUERY_PREFIX = ['available-models'] as const;

export function availableModelsQueryKey(
  organizationId: string | undefined,
  audience: OrganizationModelAudience = 'member'
) {
  return [...AVAILABLE_MODELS_QUERY_PREFIX, organizationId, audience] as const;
}

const availableModelsScopeSchema = z.string().nullable().optional();
const availableModelsAudienceSchema = z.enum(ORGANIZATION_MODEL_AUDIENCES);

type AvailableModelsScope = {
  readonly organizationId: string | undefined;
  readonly audience: OrganizationModelAudience;
};

function availableModelsScope(key: unknown): AvailableModelsScope | undefined {
  if (!Array.isArray(key) || key[0] !== 'available-models') {
    return undefined;
  }
  const organizationId = availableModelsScopeSchema.safeParse(key[1]);
  const audience = availableModelsAudienceSchema.safeParse(key[2]);
  return organizationId.success && audience.success
    ? { organizationId: organizationId.data ?? undefined, audience: audience.data }
    : undefined;
}

const observedModelCatalogs = new WeakSet<QueryCache>();

type ProjectedModels = {
  source: OpenRouterClientModelsResponse['data'];
  projected: readonly GatewayModelInput[];
};

export function ensureAvailableModelsCatalogObserver(queryCache: QueryCache): void {
  if (observedModelCatalogs.has(queryCache)) {
    return;
  }
  observedModelCatalogs.add(queryCache);
  observeAvailableModelsCatalog(queryCache);
}

/**
 * Keeps the gateway capability catalog in step with the `available-models`
 * query cache. One observer per QueryCache hydrates whatever is already cached,
 * follows every update (including manual setState writes), and drops a scope
 * when its query is removed or the cache is cleared.
 */
export function observeAvailableModelsCatalog(queryCache: QueryCache): () => void {
  let projectedByScope = new Map<string | undefined, ProjectedModels>();
  const sync = () => {
    const modelsByOrganization = new Map<string | undefined, readonly GatewayModelInput[]>();
    const nextProjected = new Map<string | undefined, ProjectedModels>();
    for (const query of queryCache.getAll()) {
      const scope = availableModelsScope(query.queryKey);
      const data = query.state.data as OpenRouterClientModelsResponse | undefined;
      // Gateway capabilities describe chat runs, which read the `member` catalog.
      // The `shared_services` catalog tags BYOK models differently and must not
      // replace the member list for the same organization.
      if (scope?.audience === 'member' && data?.data !== undefined) {
        const cached = projectedByScope.get(scope.organizationId);
        const projected =
          cached?.source === data.data ? cached.projected : data.data.map(gatewayModelInput);
        nextProjected.set(scope.organizationId, { source: data.data, projected });
        modelsByOrganization.set(scope.organizationId, projected);
      }
    }
    projectedByScope = nextProjected;
    replaceGatewayModelCatalog(modelsByOrganization);
  };
  const unsubscribe = queryCache.subscribe(event => {
    if (event.type !== 'added' && event.type !== 'updated' && event.type !== 'removed') {
      return;
    }
    if (availableModelsScope(event.query.queryKey)?.audience !== 'member') {
      return;
    }
    sync();
  });
  sync();
  return unsubscribe;
}

// ── Hooks ────────────────────────────────────────────────────────────

export function useOrgDefaultModel(organizationId: string | undefined) {
  const enabled = Boolean(organizationId);
  const { data, isPending, isError, isFetching, isFetched, refetch } = useQuery({
    queryKey: ['org-default-model', organizationId] as const,
    queryFn: async () => {
      if (!organizationId) {
        throw new Error('Missing organizationId');
      }
      const defaults = await fetchOrgDefaults(organizationId);
      return defaults;
    },
    enabled,
    staleTime: 60_000,
    // The model picker's auto-selection waits on this value.
    ...SETTLE_WHILE_OFFLINE,
  });
  // v5 runs a no-data refetch as `pending` and clears `error`, so the failure
  // has to survive the retry the model row offers — the same rule as
  // `resolveGatewayModelsReadFailed`. `isFetched` is also true after a read
  // that answered, so only a missing payload may claim the failure.
  const failed = isError || (isPending && isFetched);
  return {
    defaultModel: data?.defaultModel,
    // A disabled query stays `pending` for good in v5, so the wait is gated on
    // `enabled`: a personal account has no organization default to read.
    isPending: enabled && isPending,
    isError: enabled && data === undefined && failed,
    isFetching,
    refetch,
  };
}

/**
 * `audience` is `shared_services` for a picker whose model a platform service
 * runs for the organization, such as the Code Reviewer: its BYOK badge then
 * counts only keys that run can use.
 *
 * `enabled: false` holds the catalog read until the caller's scope is resolved,
 * so a screen that is still resolving its organization does not list the
 * organization-less catalog as if it were that session's.
 */
export function useAvailableModels(
  organizationId: string | undefined,
  audience: OrganizationModelAudience = 'member',
  options: { enabled?: boolean } = {}
) {
  const queryClient = useQueryClient();
  useEffect(() => {
    ensureAvailableModelsCatalogObserver(queryClient.getQueryCache());
  }, [queryClient]);
  const { data, isLoading, isError, isFetching, fetchStatus, isFetched, error, refetch } = useQuery(
    {
      queryKey: availableModelsQueryKey(organizationId, audience),
      queryFn: fetchModels.bind(null, organizationId, audience),
      enabled: options.enabled ?? true,
      staleTime: 60_000,
      // A paused catalogue read leaves the picker with no model to list, so
      // auto-selection never resolves.
      ...SETTLE_WHILE_OFFLINE,
    }
  );

  // `toModelOptions` orders the catalog rows with the active language's
  // collator, so the memo follows the language as well as the payload:
  // `applyLanguagePreference`'s LTR switch calls `i18n.changeLanguage` in
  // place (no remount) and leaves the cached `data` identity unchanged.
  const { i18n: translation } = useTranslation();
  const language = translation.language;
  const models = useMemo(() => toModelOptions(data, language), [data, language]);

  // `isFetching` covers every in-flight request; `isLoading` is only the first
  // load (it turns true again during a no-data refetch, so it cannot tell a
  // retry from the initial load). `isFetched` records that the query settled at
  // least once, letting a caller keep the error state through a retry: v5
  // downgrades a no-data refetch back to pending and clears `error`, so
  // `isError` alone would drop the error block. See `use-current-user-id`.
  //
  // `hasDeliveredData` is the different question a body classifier asks: has
  // the catalogue ever answered with a list? `isFetched` is true after a failed
  // read too, so only `data !== undefined` may claim the list is empty.
  return {
    models,
    isLoading,
    isError,
    isFetching,
    fetchStatus,
    isFetched,
    hasDeliveredData: data !== undefined,
    error,
    refetch,
  };
}
