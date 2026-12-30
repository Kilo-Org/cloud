/**
 * Organization group and default model-access policy rules, kept apart from the
 * editor so they can be tested without a renderer: the policy serialization,
 * the dirty-change decision, allow-list toggles and the catalog rows.
 */
import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The model-access policy the group and default-policy procedures read and write. */
export type OrgGroupModelAccessPolicy =
  RouterOutputs['organizations']['groups']['getPolicySettings']['defaultPolicies'][number];

type PolicyData = OrgGroupModelAccessPolicy['data'];

/** The editor's mode union: `default` means no policy on the target. */
export type GroupModelAccessMode = 'default' | PolicyData['mode'];

/** The editor's draft of one model-access policy. */
export type GroupModelAccessDraft = Readonly<{
  mode: GroupModelAccessMode;
  modelAllowList: readonly string[];
  providerAllowList: readonly string[];
}>;

/** The catalog subset the editor reads: providers and their endpoint-backed models. */
type ModelAccessCatalogModel = Readonly<{
  slug: string;
  name: string;
  endpoint?: unknown;
}>;

type ModelAccessCatalogProvider = Readonly<{
  slug: string;
  displayName: string;
  models: readonly ModelAccessCatalogModel[];
}>;

export type ModelAccessCatalog = Readonly<{
  providers: readonly ModelAccessCatalogProvider[];
}>;

export type ModelAccessModelRow = Readonly<{ id: string; name: string }>;
export type ModelAccessProviderRow = Readonly<{ slug: string; name: string }>;

const VIRTUAL_PROVIDER_SLUG = 'virtual';

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/** Normalize, deduplicate and sort the model ids a policy stores. */
export function normalizeModelAllowList(ids: readonly string[]): string[] {
  return sortedUnique(ids.map(id => normalizeModelId(id)).filter(id => id.length > 0));
}

/** Normalize, deduplicate and sort the provider slugs a policy stores. */
export function normalizeProviderAllowList(slugs: readonly string[]): string[] {
  return sortedUnique(
    slugs.map(slug => normalizeInferenceProviderId(slug)).filter(slug => slug.length > 0)
  );
}

/** Find the model-access policy in a policy list. */
export function findModelAccessPolicy(
  policies: readonly OrgGroupModelAccessPolicy[] | undefined
): OrgGroupModelAccessPolicy | undefined {
  return policies?.[0];
}

/** The editor draft a saved policy opens with. */
export function groupModelAccessDraft(
  policy: OrgGroupModelAccessPolicy | undefined
): GroupModelAccessDraft {
  if (policy === undefined) {
    return { mode: 'default', modelAllowList: [], providerAllowList: [] };
  }
  if (policy.data.mode === 'selected') {
    return {
      mode: 'selected',
      modelAllowList: policy.data.model_allow_list,
      providerAllowList: policy.data.provider_allow_list,
    };
  }
  return { mode: policy.data.mode, modelAllowList: [], providerAllowList: [] };
}

/**
 * The policy a draft serializes to: `null` removes the policy, and a selected
 * policy carries the normalized allow lists.
 */
export function buildGroupModelAccessPolicy(
  draft: GroupModelAccessDraft
): OrgGroupModelAccessPolicy | null {
  if (draft.mode === 'default') {
    return null;
  }
  if (draft.mode === 'selected') {
    return {
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: normalizeModelAllowList(draft.modelAllowList),
        provider_allow_list: normalizeProviderAllowList(draft.providerAllowList),
      },
    };
  }
  if (draft.mode === 'all') {
    return { type: 'model_access', data: { mode: 'all' } };
  }
  return { type: 'model_access', data: { mode: 'none' } };
}

function listsEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function policiesEqual(
  a: OrgGroupModelAccessPolicy | null,
  b: OrgGroupModelAccessPolicy | null
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  if (a.data.mode !== b.data.mode) {
    return false;
  }
  if (a.data.mode !== 'selected') {
    return true;
  }
  if (b.data.mode !== 'selected') {
    return false;
  }
  return (
    listsEqual(
      normalizeModelAllowList(a.data.model_allow_list),
      normalizeModelAllowList(b.data.model_allow_list)
    ) &&
    listsEqual(
      normalizeProviderAllowList(a.data.provider_allow_list),
      normalizeProviderAllowList(b.data.provider_allow_list)
    )
  );
}

/**
 * What a save should send for a model-access draft: `undefined` when the draft
 * still matches the saved policy (omit the field), `null` when the target
 * should have no policy, and the normalized policy otherwise.
 */
export function groupModelPolicyChange(
  saved: OrgGroupModelAccessPolicy | undefined,
  draft: GroupModelAccessDraft
): OrgGroupModelAccessPolicy | null | undefined {
  const next = buildGroupModelAccessPolicy(draft);
  const initial =
    saved === undefined ? null : buildGroupModelAccessPolicy(groupModelAccessDraft(saved));
  return policiesEqual(initial, next) ? undefined : next;
}

export function toggleGroupModelAllowList(
  draft: GroupModelAccessDraft,
  modelId: string,
  allowed: boolean
): GroupModelAccessDraft {
  const normalized = normalizeModelId(modelId);
  if (normalized.length === 0) {
    return draft;
  }
  const current = new Set(draft.modelAllowList.map(normalizeModelId));
  if (allowed) {
    current.add(normalized);
  } else {
    current.delete(normalized);
  }
  return {
    ...draft,
    modelAllowList: sortedUnique([...current].filter(id => id.length > 0)),
  };
}

export function toggleGroupProviderAllowList(
  draft: GroupModelAccessDraft,
  providerSlug: string,
  allowed: boolean
): GroupModelAccessDraft {
  const normalized = normalizeInferenceProviderId(providerSlug);
  if (normalized.length === 0) {
    return draft;
  }
  const current = new Set(draft.providerAllowList.map(normalizeInferenceProviderId));
  if (allowed) {
    current.add(normalized);
  } else {
    current.delete(normalized);
  }
  return {
    ...draft,
    providerAllowList: sortedUnique([...current].filter(slug => slug.length > 0)),
  };
}

/** The unique active models in a catalog snapshot, sorted by normalized id. */
export function catalogModelRows(catalog: ModelAccessCatalog): ModelAccessModelRow[] {
  const rows = new Map<string, ModelAccessModelRow>();
  for (const provider of catalog.providers) {
    for (const model of provider.models) {
      const id = normalizeModelId(model.slug);
      if (model.endpoint != null && id.length > 0 && !rows.has(id)) {
        rows.set(id, { id, name: model.name });
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** The unique providers in a catalog snapshot, sorted by normalized slug. */
export function catalogProviderRows(catalog: ModelAccessCatalog): ModelAccessProviderRow[] {
  const rows = new Map<string, ModelAccessProviderRow>();
  for (const provider of catalog.providers) {
    const slug = normalizeInferenceProviderId(provider.slug);
    if (slug.length > 0 && !rows.has(slug)) {
      const displayName = provider.displayName.trim();
      rows.set(slug, { slug, name: displayName.length > 0 ? displayName : slug });
    }
  }
  return [...rows.values()].sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Saved selections that the current catalog no longer lists stay in the policy. */
export function unlistedSelectionCounts(draft: GroupModelAccessDraft, catalog: ModelAccessCatalog) {
  const listedModels = new Set(catalogModelRows(catalog).map(row => row.id));
  const listedProviders = new Set(catalogProviderRows(catalog).map(row => row.slug));
  const selectedModels = new Set(normalizeModelAllowList(draft.modelAllowList));
  const selectedProviders = new Set(normalizeProviderAllowList(draft.providerAllowList));
  return {
    models: [...selectedModels].filter(id => !listedModels.has(id)).length,
    providers: [...selectedProviders].filter(slug => !listedProviders.has(slug)).length,
  };
}

/** The virtual provider only routes through other providers, so it grants nothing alone. */
export function isVirtualProviderAlone(providerSlugs: readonly string[]): boolean {
  const normalized = new Set(
    providerSlugs.map(slug => normalizeInferenceProviderId(slug)).filter(slug => slug.length > 0)
  );
  return normalized.size === 1 && normalized.has(VIRTUAL_PROVIDER_SLUG);
}
