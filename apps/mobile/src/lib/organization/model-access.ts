/* eslint-disable max-lines -- catalog derivation, policy toggles, save decisions and search helpers share one model-access contract */
import {
  modelAllowListChanges,
  type ModelSelection,
  modelSelectionFromSettings,
  normalizeModelId,
  setModelsAllowed as setModelIdsAllowed,
} from '@kilocode/app-shared/organizations/model-access';
import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { type TFunction } from 'i18next';

import { foldForSearch } from '@/i18n/fold-for-search';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The one model as `organizations.settings.listAvailableModels` answers it. */
export type AvailableModel =
  RouterOutputs['organizations']['settings']['listAvailableModels']['data'][number];

/** The fields shared by the gateway and organization catalog entries. */
export type CatalogModel = Readonly<
  Pick<AvailableModel, 'id' | 'name' | 'retires_on' | 'isCustomLlm' | 'hasUserByokAvailable'> & {
    inference_provider_ids?: readonly string[];
  }
>;

export type ModelAccessDraft = ModelSelection & {
  /** Every provider that may serve the organization; the server stores it sorted. */
  providerAllowList: readonly string[];
};

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

export function canonicalProviders(ids: readonly string[]): string[] {
  return sortedUnique(normalizeInferenceProviderIds(ids));
}

/**
 * Every provider that can serve at least one model in this catalog. The model
 * catalog carries the inference providers per model in the same slug namespace
 * as `provider_allow_list`, which is the only provider list a mobile client can
 * read without the web's provider snapshot endpoint.
 */
export function catalogProviderSlugs(models: readonly CatalogModel[]): string[] {
  const slugs = models.flatMap(model => model.inference_provider_ids ?? []);
  return canonicalProviders(slugs);
}

/**
 * Whether the catalog names at least one inference provider. Exits on the first
 * non-empty normalized slug instead of collecting, deduplicating and sorting
 * every slug in the catalog.
 */
export function hasCatalogProviders(models: readonly CatalogModel[]): boolean {
  for (const model of models) {
    for (const providerId of model.inference_provider_ids ?? []) {
      if (normalizeInferenceProviderId(providerId).length > 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * The provider rows the Providers tab shows, and the set an absent
 * `provider_allow_list` expands to on its first save. The rows come from the
 * whole gateway catalog, never the organization's own usable models alone: that
 * list drops every model of a provider the organization may not use, so a
 * provider an admin turned off would lose its row and could never be turned
 * back on. The organization's models only add the providers that serve a model
 * the whole catalog lacks, and a saved slug no model serves any more still gates
 * routing, so it stays visible and removable.
 */
export function providerRows(params: {
  catalog: readonly CatalogModel[];
  available: readonly CatalogModel[];
  savedAllowList: readonly string[] | undefined;
}): string[] {
  return sortedUnique(
    normalizeInferenceProviderIds([
      ...catalogProviderSlugs([...params.catalog, ...params.available]),
      ...(params.savedAllowList ?? []),
    ])
  );
}

export type ModelRow = Readonly<{ id: string; name: string; retiresOn?: string; exempt?: boolean }>;

function isVirtualRouter(id: string): boolean {
  return /^kilo-auto\//i.test(id.trim());
}

/**
 * The row's localized retirement note — `Retires Nov 20` alone, worded in the
 * app language from `retires_on` — and absent when the entry carries no date.
 * It renders on its own line under the model name, never inside it.
 */
export function modelRowNote(item: ModelRow, t: TFunction): string | undefined {
  if (!item.retiresOn) {
    return undefined;
  }
  const date = formatDate(new Date(`${item.retiresOn}T00:00:00Z`), i18n.language, {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });
  return t('common.modelRetires', { date });
}

/**
 * Keep a row for each configured id even if the catalogs omit it. The gateway
 * catalog takes precedence: a public custom model or one with an optional BYOK
 * route still follows policy, unlike a dedicated organization-only entry.
 */
export function modelRows(params: {
  catalog: readonly CatalogModel[];
  available: readonly CatalogModel[];
  configuredIds: readonly string[];
}): ModelRow[] {
  const rowById = new Map<string, ModelRow>();
  function add(model: CatalogModel, organizationOnly: boolean) {
    const id = normalizeModelId(model.id);
    if (rowById.has(id)) {
      return;
    }
    const exempt =
      isVirtualRouter(id) ||
      (organizationOnly && (model.isCustomLlm === true || model.hasUserByokAvailable === true));
    rowById.set(id, {
      id,
      name: model.name,
      ...(model.retires_on ? { retiresOn: model.retires_on } : {}),
      ...(exempt ? { exempt: true } : {}),
    });
  }
  for (const model of params.catalog) {
    add(model, false);
  }
  for (const model of params.available) {
    // A matching public row already won by bare id. A catalog outage must
    // not turn dedicated routes into editable policy entries.
    add(model, true);
  }
  for (const id of params.configuredIds) {
    add({ id, name: normalizeModelId(id) }, false);
  }
  return [...rowById.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The draft a saved configuration starts from. An absent `provider_allow_list`
 * means every provider is allowed, so it starts from the provider rows the
 * admin can name. Those rows cannot hold a BYOK-only provider the organization
 * reads from the web snapshot, so this draft's list is a view of the policy, not
 * the list a save writes: see `modelAccessSave`. Only a missing model allow
 * list falls back to the catalog minus the legacy deny list; [] allows none.
 */
export function initialDraft(
  settings: {
    provider_allow_list?: readonly string[];
    model_allow_list?: readonly string[];
    model_deny_list?: readonly string[];
    disable_new_models?: boolean;
  },
  catalogProviders: readonly string[],
  catalogModelIds: readonly string[]
): ModelAccessDraft {
  return {
    providerAllowList: canonicalProviders(settings.provider_allow_list ?? catalogProviders),
    ...modelSelectionFromSettings(settings, catalogModelIds),
  };
}

export function toggleProvider(
  draft: ModelAccessDraft,
  providerSlug: string,
  nextAllowed: boolean
): ModelAccessDraft {
  const allowed = new Set(normalizeInferenceProviderIds(draft.providerAllowList));
  const canonical = normalizeInferenceProviderId(providerSlug);
  if (nextAllowed) {
    allowed.add(canonical);
  } else {
    allowed.delete(canonical);
  }
  return { ...draft, providerAllowList: sortedUnique([...allowed]) };
}

export function toggleModel(
  draft: ModelAccessDraft,
  modelId: string,
  nextAllowed: boolean
): ModelAccessDraft {
  return setModelsAllowed(draft, [modelId], nextAllowed);
}

/** Applies one decision to every listed provider, as the web's bulk action does. */
export function setProvidersAllowed(
  draft: ModelAccessDraft,
  providerSlugs: readonly string[],
  nextAllowed: boolean
): ModelAccessDraft {
  const allowed = new Set(normalizeInferenceProviderIds(draft.providerAllowList));
  for (const slug of providerSlugs) {
    const canonical = normalizeInferenceProviderId(slug);
    if (nextAllowed) {
      allowed.add(canonical);
    } else {
      allowed.delete(canonical);
    }
  }
  return { ...draft, providerAllowList: sortedUnique([...allowed]) };
}

export function setModelsAllowed(
  draft: ModelAccessDraft,
  modelIds: readonly string[],
  nextAllowed: boolean
): ModelAccessDraft {
  return {
    providerAllowList: draft.providerAllowList,
    ...setModelIdsAllowed(draft, modelIds, nextAllowed),
  };
}

export function draftsEqual(a: ModelAccessDraft, b: ModelAccessDraft): boolean {
  return (
    a.providerAllowList.join('\n') === b.providerAllowList.join('\n') &&
    a.modelAllowList.join('\n') === b.modelAllowList.join('\n') &&
    (a.pendingAutoEnable ?? []).join('\n') === (b.pendingAutoEnable ?? []).join('\n')
  );
}

function isServedByAllowedProvider(
  providerIds: readonly string[] | undefined,
  allowedProviders: ReadonlySet<string>
): boolean {
  if (providerIds === undefined || providerIds.length === 0) {
    return true;
  }
  let hasProvider = false;
  for (const providerId of providerIds) {
    const slug = normalizeInferenceProviderId(providerId);
    if (slug.length > 0) {
      hasProvider = true;
      if (allowedProviders.has(slug)) {
        return true;
      }
    }
  }
  // A model that names no provider is only gated by the model allow list.
  return !hasProvider;
}

/**
 * Dedicated routes bypass both policy lists. A virtual router still needs a
 * target, so it cannot keep a route open by itself, even when explicitly listed.
 */
export function usableModelIds(params: {
  models: readonly CatalogModel[];
  draft: ModelAccessDraft;
  exemptModelIds?: ReadonlySet<string>;
}): string[] {
  const allowedProviders = new Set(normalizeInferenceProviderIds(params.draft.providerAllowList));
  const allowed = new Set(params.draft.modelAllowList.map(normalizeModelId));
  const usable = new Set<string>();
  for (const model of params.models) {
    const id = normalizeModelId(model.id);
    const servedByAllowedProvider = isServedByAllowedProvider(
      model.inference_provider_ids,
      allowedProviders
    );
    const permitted =
      params.exemptModelIds?.has(id) === true || (allowed.has(id) && servedByAllowedProvider);
    if (permitted && !isVirtualRouter(id)) {
      usable.add(id);
    }
  }
  return [...usable].sort((a, b) => a.localeCompare(b));
}

/** One catalog model with the policy-independent work already done. */
type PreparedUsableModel = Readonly<{
  id: string;
  exempt: boolean;
  providerSlugs: readonly string[];
}>;

type PreparedUsableModels = readonly PreparedUsableModel[];

/**
 * Normalizes the catalog once for repeated policy checks: model ids, virtual
 * router exclusion, exemption lookups, and provider slugs. The result only
 * changes when the catalog or the exemption set changes.
 */
export function prepareUsableModels(
  models: readonly CatalogModel[],
  exemptModelIds?: ReadonlySet<string>
): PreparedUsableModels {
  const prepared: PreparedUsableModel[] = [];
  for (const model of models) {
    const id = normalizeModelId(model.id);
    if (!isVirtualRouter(id)) {
      prepared.push({
        id,
        exempt: exemptModelIds?.has(id) === true,
        providerSlugs: normalizeInferenceProviderIds(model.inference_provider_ids ?? []),
      });
    }
  }
  return prepared;
}

type PreparedModelSource =
  | { models: readonly CatalogModel[]; preparedModels?: PreparedUsableModels }
  | { models?: undefined; preparedModels: PreparedUsableModels };

/**
 * Whether the draft leaves at least one model usable. Exits on the first one
 * instead of collecting, deduplicating and sorting the whole usable set.
 */
export function hasUsableModel(
  params: PreparedModelSource & {
    draft: ModelAccessDraft;
    exemptModelIds?: ReadonlySet<string>;
  }
): boolean {
  const allowedProviders = new Set(normalizeInferenceProviderIds(params.draft.providerAllowList));
  const allowed = new Set(params.draft.modelAllowList.map(normalizeModelId));
  if (params.preparedModels !== undefined) {
    for (const model of params.preparedModels) {
      if (model.exempt) {
        return true;
      }
      if (
        allowed.has(model.id) &&
        (model.providerSlugs.length === 0 ||
          model.providerSlugs.some(slug => allowedProviders.has(slug)))
      ) {
        return true;
      }
    }
    return false;
  }
  for (const model of params.models ?? []) {
    const id = normalizeModelId(model.id);
    if (
      !isVirtualRouter(id) &&
      (params.exemptModelIds?.has(id) === true ||
        (allowed.has(id) &&
          isServedByAllowedProvider(model.inference_provider_ids, allowedProviders)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * What a save writes. `providerAllowList` is absent when the save leaves the
 * saved list alone: `updateAllowLists` treats an omitted list as unchanged
 * (`provider_allow_list !== undefined` in
 * `apps/web/src/routers/organizations/organization-settings-router.ts`).
 */
export type ModelAccessSave =
  | {
      kind: 'ready';
      providerAllowList: readonly string[] | undefined;
      /**
       * The models the draft turned on or off against the baseline, by bare id,
       * sorted. The save sends exactly these, so a form that went stale cannot
       * undo a change another admin made after it loaded. Absent when no model
       * moved, which leaves the server's model lists untouched.
       */
      modelChanges: { enable: readonly string[]; disable: readonly string[] } | undefined;
    }
  /** The provider list moved, but the catalog's provider data has not loaded. */
  | { kind: 'provider-catalog-unavailable' }
  /** The organization would be left with no allowed provider, blocking every route. */
  | { kind: 'empty-provider-list' }
  /** The organization would be left with no model any member could route to. */
  | { kind: 'empty-model-list' };

/**
 * The two lists a save writes, or the refusal that keeps it from writing them.
 *
 * An organization with no saved provider list allows every provider, including
 * BYOK-only and direct-BYOK providers that no mobile catalog row names
 * (`getKiloRouteProviders` in
 * `packages/web-shared/src/lib/ai-gateway/providers/openrouter/models-by-provider-index.server.ts`
 * leaves them out). Writing the rows as they first render would persist a
 * narrower list than the policy the phone read, so a save that did not move the
 * Providers tab omits the list and leaves it unset. The rows behind an edit
 * include every saved slug (`providerRows`), so an explicit write keeps them.
 *
 * The rows also need the whole gateway catalog: without it they are only the
 * organization's own policy-filtered models plus the saved slugs, so a write
 * would drop every provider that serves a denied model. A save that did not
 * move the provider list therefore leaves the stored list alone, exactly like
 * an untouched Providers tab. A draft that did move it cannot be saved at all
 * while the catalog's provider data is missing: writing the rows would narrow
 * the policy, and dropping the edit would report it as saved, so the save is
 * refused until the catalog arrives.
 *
 * An empty provider list is refused unless the organization's saved list was
 * already empty: it stops every Kilo route, which no toggle on this form should
 * do by accident. Disabling every model is refused the same way:
 * the members would have a permitted provider and nothing to route to.
 */
export function modelAccessSave(params: {
  savedAllowList: readonly string[] | undefined;
  baseline: ModelAccessDraft;
  draft: ModelAccessDraft;
  /**
   * Whether the gateway catalog loaded. While it has not, the provider rows
   * are a policy-filtered subset, so no save may write them.
   */
  providerCatalogLoaded: boolean;
  /** Bare ids classified by modelRows, where public catalog rows take precedence. */
  exemptModelIds?: ReadonlySet<string>;
  /** Precomputed by `prepareUsableModels`; when absent, prepared once here. */
  preparedModels?: PreparedUsableModels;
  /** The gateway catalog plus the organization's available models. */
  models?: readonly CatalogModel[];
}): ModelAccessSave {
  const providersChanged =
    params.draft.providerAllowList.join('\n') !== params.baseline.providerAllowList.join('\n');
  // An unloaded catalog cannot judge or reproduce the edit: the rows behind it
  // are a policy-filtered subset, so writing them would narrow the policy and
  // dropping the edit would report it as saved. Refuse instead.
  if (!params.providerCatalogLoaded && providersChanged) {
    return { kind: 'provider-catalog-unavailable' };
  }
  const providerAllowList =
    !params.providerCatalogLoaded || (params.savedAllowList === undefined && !providersChanged)
      ? undefined
      : [...params.draft.providerAllowList];
  if (providerAllowList?.length === 0 && params.baseline.providerAllowList.length > 0) {
    return { kind: 'empty-provider-list' };
  }
  const hasUsable = (draft: ModelAccessDraft) =>
    params.preparedModels
      ? hasUsableModel({ draft, preparedModels: params.preparedModels })
      : hasUsableModel({
          draft,
          models: params.models ?? [],
          exemptModelIds: params.exemptModelIds,
        });
  if (!hasUsable(params.draft) && hasUsable(params.baseline)) {
    return { kind: 'empty-model-list' };
  }
  return {
    kind: 'ready',
    providerAllowList,
    modelChanges: modelAllowListChanges(params.baseline, params.draft),
  };
}

export type PreparedSearchQuery = Readonly<{ normalized: string; folded: string }>;

export type PreparedSearchField = Readonly<{ lowered: string; folded: string }>;

/** Folds a query once so every row in a list can reuse it. */
export function prepareSearchQuery(
  query: string,
  locale: string = i18n.language
): PreparedSearchQuery {
  return {
    normalized: query.trim().toLocaleLowerCase(locale),
    folded: foldForSearch(query).trim(),
  };
}

/** Precomputes the lowercase and folded forms of a row's defined search fields. */
export function prepareSearchFields(
  fields: readonly (string | undefined)[],
  locale: string = i18n.language
): PreparedSearchField[] {
  const prepared: PreparedSearchField[] = [];
  for (const field of fields) {
    if (field !== undefined) {
      prepared.push({
        lowered: field.toLocaleLowerCase(locale),
        folded: foldForSearch(field),
      });
    }
  }
  return prepared;
}

/** Matches a row against a query prepared once for the whole list. */
export function matchesPreparedSearch(
  fields: readonly PreparedSearchField[],
  query: PreparedSearchQuery
): boolean {
  if (query.normalized.length === 0) {
    return true;
  }
  // Extra match, never a replacement: a row the locale-aware lowercase
  // already found keeps matching, and folding adds "mistral" for "Mistrál".
  return fields.some(
    field =>
      field.lowered.includes(query.normalized) ||
      (query.folded.length > 0 && field.folded.includes(query.folded))
  );
}

/** Whether any of a row's searchable fields contains the query, case-insensitively. */
export function matchesSearch(
  fields: readonly (string | undefined)[],
  query: string,
  locale: string = i18n.language
): boolean {
  return matchesPreparedSearch(
    prepareSearchFields(fields, locale),
    prepareSearchQuery(query, locale)
  );
}
