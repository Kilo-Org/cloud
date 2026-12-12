import { getModelVariants } from '@kilocode/app-shared/model-variants';
import {
  type OrganizationModelAudience,
  organizationModelsPath,
} from '@kilocode/app-shared/organizations';
import { type Effort } from '@kilocode/harness-sdk';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import * as z from 'zod';

import { WEB_BASE_URL } from '@/lib/config';
import { i18n } from '@/i18n';
import { collator } from '@/lib/intl-cache';
import { formatShortModelDisplayName } from '@/lib/model-display-name';
import { catalogVariantEfforts } from '@/lib/chat/effort';
import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { TELEMETRY_DESCRIPTION_KEY, type TelemetryDescription } from '@/lib/telemetry/error-sink';
import { isExpectedHttpStatus } from '@/lib/telemetry/network-errors';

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

/** Looks up a possibly-unknown key in a literal dictionary without widening its type. */
function lookup<V>(dictionary: Readonly<Record<string, V>>, key: string): V | undefined {
  return (dictionary as Readonly<Record<string, V | undefined>>)[key];
}

// ── Types ─────────────────────────────────────────────────────────────

/** US dollars per token, as decimal strings, the way the catalog sends them. */
export type ModelPricing = {
  prompt?: string;
  completion?: string;
  input_cache_read?: string;
  input_cache_write?: string;
};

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
  /** The `yyyy-MM-dd` the model retires, when the catalog entry dates it. */
  retires_on?: string;
};

type ModelResponse = {
  data: {
    id: string;
    name: string;
    isFree?: boolean;
    mayTrainOnYourPrompts?: boolean;
    hasUserByokAvailable?: boolean;
    context_length?: number | null;
    preferredIndex?: number;
    pricing?: ModelPricing;
    architecture?: { input_modalities?: string[] };
    opencode?: {
      variants?: Record<string, unknown>;
      reasoning_options?: unknown[];
      ai_sdk_provider?: string | null;
    };
    retires_on?: string;
  }[];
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

export function toModelOptions(data: ModelResponse | undefined, language: string): ModelOption[] {
  if (!data?.data) {
    return [];
  }

  const projected = data.data.map(
    (model): ModelOption & { isPreferred: boolean; preferredIndex?: number } => {
      const variants = getModelVariants(model.opencode, model.id) ?? {};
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
        context_length: model.context_length ?? null,
        supportsImages: model.architecture?.input_modalities?.includes('image') === true,
        retires_on: retirementDay(model.retires_on),
        ...(model.preferredIndex === undefined ? {} : { preferredIndex: model.preferredIndex }),
      };
    }
  );

  // `sortModelOptions` orders preferred rows first and the rest by `name`;
  // the projection carries every field the option exposes, so the sorted
  // array is the answer. `preferredIndex` stays on the rows past the declared
  // `ModelOption` shape on purpose: the declared interface is what callers
  // read, and the index is the comparator's private ordering input — adding
  // it to the interface would invite re-sorting by it outside this helper.
  return sortModelOptions(projected, language);
}

export function thinkingEffortLabel(variant: string): string {
  const key = lookup(THINKING_EFFORT_KEYS, variant);
  return key ? i18n.t(key) : variant;
}

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Wire contract for the openrouter / org models endpoints. The response is a
 * `data` array of model descriptors matching the `ModelResponse` fields.
 */
export const OpenRouterModelsResponseSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      isFree: z.boolean().optional(),
      mayTrainOnYourPrompts: z.boolean().optional(),
      hasUserByokAvailable: z.boolean().optional(),
      context_length: z.number().nullable().optional(),
      preferredIndex: z.number().optional(),
      pricing: z
        .object({
          prompt: z.string().optional(),
          completion: z.string().optional(),
          input_cache_read: z.string().optional(),
          input_cache_write: z.string().optional(),
        })
        .optional(),
      opencode: z
        .object({
          variants: z.record(z.string(), z.unknown()).optional(),
          // Either field off the contract reads as absent instead of rejecting the catalog.
          reasoning_options: z
            .array(z.unknown())
            .optional()
            .or(z.unknown().transform(() => undefined)),
          ai_sdk_provider: z
            .string()
            .nullable()
            .optional()
            .or(z.unknown().transform(() => undefined)),
        })
        .optional(),
      architecture: z.object({ input_modalities: z.array(z.string()).optional() }).optional(),
      // A value off the contract drops only the note, never the catalog body: any non-string reads
      // as absent here, and `toModelOptions` keeps only the date-only shape.
      retires_on: z
        .string()
        .optional()
        .or(z.unknown().transform(() => undefined)),
    })
  ),
});

/**
 * Wire contract for the organization defaults endpoint.
 */
export const OrganizationDefaultsResponseSchema = z.object({ defaultModel: z.string() });

/** The model-catalog endpoints this module reads. */
type ModelCatalogEndpoint = 'models' | 'org-defaults';

/**
 * A non-ok answer from a model-catalog read.
 *
 * It declares its own telemetry so the failure is attributed to this read
 * instead of the app-wide catch-all `app-error` grouping: the expected statuses
 * the shared network policy treats as answers (a locked keychain or a
 * sign-out teardown, no credits, a stale id, a rate limit) are warnings, every
 * other status is an error, and the fingerprint names the endpoint, the status
 * and, for the models list, the audience. The global fetch wrapper already owns
 * every error-status response (one event for a status that names a defect, a
 * breadcrumb for an expected one), so this declares `report: 'none'`: a second
 * record here would duplicate it.
 */
class ModelCatalogFetchError extends Error {
  readonly [TELEMETRY_DESCRIPTION_KEY]: TelemetryDescription;
  /** The answer's HTTP status, so failure classifiers can name the server answer. */
  readonly status: number;

  constructor(args: {
    endpoint: ModelCatalogEndpoint;
    status: number;
    statusText: string;
    audience?: OrganizationModelAudience;
    message: string;
  }) {
    super(args.message);
    this.name = 'ModelCatalogFetchError';
    this.status = args.status;
    const expected = isExpectedHttpStatus(args.status);
    this[TELEMETRY_DESCRIPTION_KEY] = {
      level: expected ? 'warning' : 'error',
      report: 'none',
      fingerprint: [
        'models-fetch',
        args.endpoint,
        `http.${args.status}`,
        ...(args.audience === undefined ? [] : [args.audience]),
      ],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': args.endpoint,
        'http.status': args.status,
      },
    };
  }
}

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
): Promise<ModelResponse> {
  const response = organizationId
    ? await fetchOrganizationModels(organizationId, audience)
    : await fetchPersonalModels();
  if (!response.ok) {
    throw new ModelCatalogFetchError({
      endpoint: 'models',
      status: response.status,
      statusText: response.statusText,
      audience,
      message: `Failed to fetch models: ${response.status} ${response.statusText}`,
    });
  }

  return OpenRouterModelsResponseSchema.parse(await response.json());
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

export async function fetchOrgDefaults(organizationId: string): Promise<{ defaultModel: string }> {
  const { kiloApiAccessToken } = await import('@/lib/auth/uts-api');
  const { ORGANIZATIONS_SCOPE } = await import('@/lib/auth/uts-config');
  const token = await kiloApiAccessToken(ORGANIZATIONS_SCOPE);
  const response = await fetch(`${WEB_BASE_URL}/api/organizations/${organizationId}/defaults`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new ModelCatalogFetchError({
      endpoint: 'org-defaults',
      status: response.status,
      statusText: response.statusText,
      message: `Failed to fetch org defaults: ${response.status} ${response.statusText}`,
    });
  }
  return OrganizationDefaultsResponseSchema.parse(await response.json());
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
  const { data, isLoading, isError, isFetching, fetchStatus, isFetched, error, refetch } = useQuery(
    {
      queryKey: ['available-models', organizationId, audience] as const,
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
