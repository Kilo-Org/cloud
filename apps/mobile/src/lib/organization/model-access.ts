import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { i18n } from '@/i18n';
import { formatDate } from '@/lib/format';
import { type TFunction } from 'i18next';
import * as z from 'zod';

import { foldForSearch } from '@/i18n/fold-for-search';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The one model as `organizations.settings.listAvailableModels` answers it. */
export type AvailableModel =
  RouterOutputs['organizations']['settings']['listAvailableModels']['data'][number];

/**
 * What the allow and deny lists need from a catalog entry. The catalog entry
 * carries the rest of the gateway's model descriptor, which these helpers never
 * read.
 */
export type CatalogModel = Readonly<{
  id: string;
  name: string;
  inference_provider_ids?: readonly string[];
  /** The `yyyy-MM-dd` the model retires, when the catalog entry dates it. */
  retires_on?: string;
}>;

export type ModelAccessDraft = {
  /** Every provider that may serve the organization; the server stores it sorted. */
  providerAllowList: readonly string[];
  /** Models no member may use, whichever provider serves them. */
  modelDenyList: readonly string[];
};

const modelAccessDraftSchema = z.object({
  providerAllowList: z.array(z.string()),
  modelDenyList: z.array(z.string()),
});

/**
 * Runtime shape guard for a stored model-access draft: two lists of model and
 * provider ids. It checks the shape only — which providers a catalog holds, and
 * whether a list leaves a route open, is the form's own question.
 */
export function isModelAccessFormDraft(value: unknown): value is ModelAccessDraft {
  return modelAccessDraftSchema.safeParse(value).success;
}

/**
 * The gateway's own normalisation (`normalizeModelId` in web-shared): a variant
 * suffix such as `:free` names the same model. The allow and deny lists are
 * stored against the bare id, so a toggle has to compare the same value.
 */
export function normalizeModelId(modelId: string): string {
  const colonIndex = modelId.indexOf(':');
  return colonIndex === -1 ? modelId : modelId.slice(0, colonIndex);
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/**
 * Every provider that can serve at least one model in this catalog. The model
 * catalog carries the inference providers per model in the same slug namespace
 * as `provider_allow_list`, which is the only provider list a mobile client can
 * read without the web's provider snapshot endpoint.
 */
export function catalogProviderSlugs(models: readonly CatalogModel[]): string[] {
  const slugs = models.flatMap(model => model.inference_provider_ids ?? []);
  return sortedUnique(normalizeInferenceProviderIds(slugs));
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

/** One row of the deny list: a model an admin may allow or deny, by its bare id. */
export type DenyListModel = Readonly<{ id: string; name: string; retiresOn?: string }>;

/**
 * The row's localized retirement note — `Retires Nov 20` alone, worded in the
 * app language from `retires_on` — and absent when the entry carries no date.
 * It renders on its own line under the model name, never inside it.
 */
export function denyListRowNote(item: DenyListModel, t: TFunction): string | undefined {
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
 * The two entry shapes the lists read: a `CatalogModel` (whose date is
 * `retires_on`) and a built row.
 */
type DenyListEntry = Pick<CatalogModel, 'id' | 'name'> &
  Partial<Pick<CatalogModel, 'retires_on' | 'inference_provider_ids'>>;

/** The row a deny list renders from a catalog or available entry. */
function denyRow(model: DenyListEntry): DenyListModel {
  return {
    id: normalizeModelId(model.id),
    name: model.name,
    ...(model.retires_on ? { retiresOn: model.retires_on } : {}),
  };
}

/**
 * Every model the deny list can show, one row per bare id — the same list the
 * web editor's Models tab shows. The organization's own catalog omits the
 * models its policy denies, so the gateway's whole catalog supplies them; the
 * organization's list adds the entries only it serves (custom LLMs, BYOK, the
 * auto model); and an id the saved deny list names that neither carries still
 * gets a row, so a stale entry can be allowed again.
 */
export function denyListModels(params: {
  catalog: readonly DenyListEntry[];
  available: readonly DenyListEntry[] | undefined;
  denyList: readonly string[];
}): DenyListModel[] {
  const rowById = new Map<string, DenyListModel>();
  for (const model of [...params.catalog, ...(params.available ?? [])]) {
    const row = denyRow(model);
    if (!rowById.has(row.id)) {
      rowById.set(row.id, row);
    }
  }
  for (const id of params.denyList) {
    if (!rowById.has(normalizeModelId(id))) {
      rowById.set(normalizeModelId(id), { id: normalizeModelId(id), name: id });
    }
  }
  return [...rowById.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The draft a saved configuration starts from. An absent `provider_allow_list`
 * means every provider is allowed, so it starts from the provider rows the
 * admin can name. Those rows cannot hold a BYOK-only provider the organization
 * reads from the web snapshot, so this draft's list is a view of the policy, not
 * the list a save writes: see `modelAccessSave`.
 */
export function initialDraft(
  settings: {
    provider_allow_list?: readonly string[];
    model_deny_list?: readonly string[];
  },
  catalogProviders: readonly string[]
): ModelAccessDraft {
  const denied = (settings.model_deny_list ?? []).map(modelId => normalizeModelId(modelId));
  return {
    providerAllowList: sortedUnique(
      normalizeInferenceProviderIds(settings.provider_allow_list ?? catalogProviders)
    ),
    modelDenyList: sortedUnique(denied),
  };
}

/**
 * The draft with every provider slug in the gateway's canonical form. A draft
 * the encrypted form store persisted was written by an earlier build, and
 * `isModelAccessFormDraft` checks the shape only, so it can hold a slug the
 * current writers no longer store. The rows the Providers tab renders are
 * canonical, so restoring that draft verbatim would leave its provider off and
 * its models unusable. The deny list is unaffected: `normalizeModelId` already
 * ran when the draft was written.
 */
export function canonicalDraft(draft: ModelAccessDraft): ModelAccessDraft {
  return {
    providerAllowList: sortedUnique(normalizeInferenceProviderIds(draft.providerAllowList)),
    modelDenyList: sortedUnique(draft.modelDenyList.map(modelId => normalizeModelId(modelId))),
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
  const denied = new Set(draft.modelDenyList);
  if (nextAllowed) {
    denied.delete(normalizeModelId(modelId));
  } else {
    denied.add(normalizeModelId(modelId));
  }
  return { ...draft, modelDenyList: sortedUnique([...denied]) };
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
  const denied = new Set(draft.modelDenyList);
  for (const modelId of modelIds) {
    const normalized = normalizeModelId(modelId);
    if (nextAllowed) {
      denied.delete(normalized);
    } else {
      denied.add(normalized);
    }
  }
  return { ...draft, modelDenyList: sortedUnique([...denied]) };
}

export function draftsEqual(a: ModelAccessDraft, b: ModelAccessDraft): boolean {
  return (
    a.providerAllowList.join('\n') === b.providerAllowList.join('\n') &&
    a.modelDenyList.join('\n') === b.modelDenyList.join('\n')
  );
}

/**
 * The models a draft leaves a member able to use: every model the editor knows
 * whose id the deny list does not name, and that a permitted provider serves. A
 * model that names no inference provider is not gated by the provider allow
 * list, so only a denial removes it.
 */
export function usableModelIds(params: {
  models: readonly CatalogModel[];
  draft: ModelAccessDraft;
}): string[] {
  // A draft restored from the form's encrypted store was written before writers
  // stored the canonical form, and `isModelAccessFormDraft` checks the shape
  // only, so the comparison set is built from the same canonical form as the
  // catalog's slugs.
  const allowedProviders = new Set(normalizeInferenceProviderIds(params.draft.providerAllowList));
  const denied = new Set(params.draft.modelDenyList);
  const usable = new Set<string>();
  for (const model of params.models) {
    const id = normalizeModelId(model.id);
    const providers = normalizeInferenceProviderIds(model.inference_provider_ids ?? []);
    const servedByAllowedProvider =
      providers.length === 0 || providers.some(slug => allowedProviders.has(slug));
    if (!denied.has(id) && servedByAllowedProvider) {
      usable.add(id);
    }
  }
  return [...usable].sort((a, b) => a.localeCompare(b));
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
      /** The full draft deny list, sent beside `modelChanges` for servers that predate it. */
      modelDenyList: readonly string[];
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
 * do by accident. A deny list that covers every model is refused the same way:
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
  /**
   * Whether the draft's provider list is the admin's own choice, away from the
   * baseline it started from, rather than the server's list as it arrived.
   */
  providerListEdited: boolean;
  /**
   * Every model the form knows: the gateway catalog plus the organization's own
   * list. Empty while the catalog is unavailable, which leaves the model guard
   * inert instead of refusing a save it cannot judge.
   */
  models: readonly CatalogModel[];
}): ModelAccessSave {
  const providersChanged =
    params.draft.providerAllowList.join('\n') !== params.baseline.providerAllowList.join('\n');
  // An unloaded catalog cannot judge or reproduce the edit: the rows behind it
  // are a policy-filtered subset, so writing them would narrow the policy and
  // dropping the edit would report it as saved. Refuse instead.
  if (!params.providerCatalogLoaded && providersChanged && params.providerListEdited) {
    return { kind: 'provider-catalog-unavailable' };
  }
  const providerAllowList =
    !params.providerCatalogLoaded || (params.savedAllowList === undefined && !providersChanged)
      ? undefined
      : [...params.draft.providerAllowList];
  if (providerAllowList?.length === 0 && params.baseline.providerAllowList.length > 0) {
    return { kind: 'empty-provider-list' };
  }
  if (
    usableModelIds({ models: params.models, draft: params.draft }).length === 0 &&
    usableModelIds({ models: params.models, draft: params.baseline }).length > 0
  ) {
    return { kind: 'empty-model-list' };
  }
  return {
    kind: 'ready',
    providerAllowList,
    modelDenyList: [...params.draft.modelDenyList],
    modelChanges: modelChanges(params.baseline, params.draft),
  };
}

/** The models the draft denies that the baseline did not, and the reverse. */
function modelChanges(
  baseline: ModelAccessDraft,
  draft: ModelAccessDraft
): { enable: string[]; disable: string[] } | undefined {
  const before = new Set(baseline.modelDenyList.map(modelId => normalizeModelId(modelId)));
  const after = new Set(draft.modelDenyList.map(modelId => normalizeModelId(modelId)));
  const enable = sortedUnique([...before].filter(id => !after.has(id)));
  const disable = sortedUnique([...after].filter(id => !before.has(id)));
  return enable.length === 0 && disable.length === 0 ? undefined : { enable, disable };
}

/** Whether any of a row's searchable fields contains the query, case-insensitively. */
export function matchesSearch(fields: readonly (string | undefined)[], query: string): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  if (normalized.length === 0) {
    return true;
  }
  const folded = foldForSearch(query).trim();
  return fields.some(field => {
    if (field === undefined) {
      return false;
    }
    if (field.toLocaleLowerCase().includes(normalized)) {
      return true;
    }
    // Extra match, never a replacement: a row the locale-aware lowercase
    // already found keeps matching, and folding adds "mistral" for "Mistrál".
    return folded.length > 0 && foldForSearch(field).includes(folded);
  });
}
