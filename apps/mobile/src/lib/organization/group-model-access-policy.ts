import { normalizeModelId } from '@kilocode/app-shared/organizations/model-access';
import { normalizeInferenceProviderId } from '@kilocode/app-shared/organizations/model-access-providers';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type ModelRow } from '@/lib/organization/model-access';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type PolicySettings = RouterOutputs['organizations']['groups']['getPolicySettings'];
type PolicyEditorData = RouterOutputs['organizations']['groups']['getPolicyEditorData'];
type CatalogProvider = PolicyEditorData['catalog']['providers'][number];
type CatalogModel = CatalogProvider['models'][number];

/** The persisted model-access policy shape the router returns. */
export type ModelAccessPolicy = PolicySettings['defaultPolicies'][number];

/** A catalog provider narrowed to the fields the policy editor reads. */
type PolicyCatalogProvider = Readonly<{
  slug: CatalogProvider['slug'];
  displayName?: CatalogProvider['displayName'];
  name?: CatalogProvider['name'];
  models: readonly Readonly<Pick<CatalogModel, 'slug' | 'name' | 'endpoint'>>[];
}>;

/** The policy editor's catalog, narrowed to the fields its rows derive from. */
export type PolicyCatalog = Readonly<{ providers: readonly PolicyCatalogProvider[] }>;

/**
 * The mode the policy editor edits. `default` means the policy is absent from
 * the stored list (the group or organization falls back to its defaults);
 * `selected` owns the two allow lists.
 */
export type GroupModelAccessPolicyDraft =
  | Readonly<{ mode: 'default' }>
  | Readonly<{ mode: 'all' }>
  | Readonly<{ mode: 'none' }>
  | Readonly<{
      mode: 'selected';
      modelAllowList: readonly string[];
      providerAllowList: readonly string[];
    }>;

export type GroupModelAccessPolicyMode = GroupModelAccessPolicyDraft['mode'];

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function canonicalPolicyModelIds(ids: readonly string[]): string[] {
  return sortedUnique(ids.map(id => normalizeModelId(id.trim())).filter(id => id.length > 0));
}

function canonicalPolicyProviderSlugs(ids: readonly string[]): string[] {
  return sortedUnique(
    ids.map(id => normalizeInferenceProviderId(id.trim())).filter(id => id.length > 0)
  );
}

/** The draft the editor starts from for a saved policy, or for no policy. */
export function policyDraftFromPolicy(
  policy: ModelAccessPolicy | undefined
): GroupModelAccessPolicyDraft {
  if (policy === undefined) {
    return { mode: 'default' };
  }
  if (policy.data.mode === 'all') {
    return { mode: 'all' };
  }
  if (policy.data.mode === 'none') {
    return { mode: 'none' };
  }
  return {
    mode: 'selected',
    modelAllowList: canonicalPolicyModelIds(policy.data.model_allow_list),
    providerAllowList: canonicalPolicyProviderSlugs(policy.data.provider_allow_list),
  };
}

/** The policy a save writes, or null when the policy is removed. */
export function policyFromDraft(draft: GroupModelAccessPolicyDraft): ModelAccessPolicy | null {
  if (draft.mode === 'default') {
    return null;
  }
  if (draft.mode === 'all') {
    return { type: 'model_access', data: { mode: 'all' } };
  }
  if (draft.mode === 'none') {
    return { type: 'model_access', data: { mode: 'none' } };
  }
  return {
    type: 'model_access',
    data: {
      mode: 'selected',
      model_allow_list: [...draft.modelAllowList],
      provider_allow_list: [...draft.providerAllowList],
    },
  };
}

/** Switches modes without dropping the selected lists when they are available. */
export function changePolicyMode(
  draft: GroupModelAccessPolicyDraft,
  mode: GroupModelAccessPolicyMode,
  fallbackSelected?: GroupModelAccessPolicyDraft
): GroupModelAccessPolicyDraft {
  if (mode !== 'selected') {
    return { mode };
  }
  if (draft.mode === 'selected') {
    return draft;
  }
  if (fallbackSelected?.mode === 'selected') {
    return fallbackSelected;
  }
  return { mode: 'selected', modelAllowList: [], providerAllowList: [] };
}

/** Applies the two list switches' next allow lists to a selected policy draft. */
export function applyPolicyListDraft(
  draft: GroupModelAccessPolicyDraft,
  next: Readonly<{ modelAllowList: readonly string[]; providerAllowList: readonly string[] }>
): GroupModelAccessPolicyDraft {
  if (draft.mode !== 'selected') {
    return draft;
  }
  return {
    mode: 'selected',
    modelAllowList: canonicalPolicyModelIds(next.modelAllowList),
    providerAllowList: canonicalPolicyProviderSlugs(next.providerAllowList),
  };
}

export function policyDraftsEqual(
  left: GroupModelAccessPolicyDraft,
  right: GroupModelAccessPolicyDraft
): boolean {
  if (left.mode !== right.mode) {
    return false;
  }
  if (left.mode !== 'selected' || right.mode !== 'selected') {
    return true;
  }
  return (
    left.modelAllowList.join('\n') === right.modelAllowList.join('\n') &&
    left.providerAllowList.join('\n') === right.providerAllowList.join('\n')
  );
}

export function policyDraftKey(draft: GroupModelAccessPolicyDraft): string {
  return JSON.stringify(draft);
}

function applySelectionEdits(
  nextBaseline: readonly string[],
  previousBaseline: readonly string[],
  draft: readonly string[]
): string[] {
  const previousBaselineSet = new Set(previousBaseline);
  const draftSet = new Set(draft);
  const next = new Set(nextBaseline);
  for (const entry of previousBaseline) {
    if (!draftSet.has(entry)) {
      next.delete(entry);
    }
  }
  for (const entry of draft) {
    if (!previousBaselineSet.has(entry)) {
      next.add(entry);
    }
  }
  return sortedUnique([...next]);
}

/**
 * Rebases the editor onto a saved policy that changed underneath it. A clean
 * draft adopts the new baseline; a dirty draft keeps its edits, replaying the
 * selected-list additions and removals onto the new baseline when both are in
 * selected mode.
 */
export function rebasePolicyDraft(
  previousBaseline: GroupModelAccessPolicyDraft,
  draft: GroupModelAccessPolicyDraft,
  nextBaseline: GroupModelAccessPolicyDraft
): GroupModelAccessPolicyDraft {
  if (policyDraftsEqual(draft, previousBaseline)) {
    return nextBaseline;
  }
  if (
    previousBaseline.mode !== 'selected' ||
    draft.mode !== 'selected' ||
    nextBaseline.mode !== 'selected'
  ) {
    return draft;
  }
  return {
    mode: 'selected',
    modelAllowList: applySelectionEdits(
      nextBaseline.modelAllowList,
      previousBaseline.modelAllowList,
      draft.modelAllowList
    ),
    providerAllowList: applySelectionEdits(
      nextBaseline.providerAllowList,
      previousBaseline.providerAllowList,
      draft.providerAllowList
    ),
  };
}

/** The rows the Models and Providers lists show, including saved entries the catalog omits. */
export function policyCatalogRows(
  catalog: PolicyCatalog,
  selected?: Extract<GroupModelAccessPolicyDraft, { mode: 'selected' }>
) {
  const providerSet = new Set<string>();
  const providerNames: Record<string, string> = {};
  const modelById = new Map<string, ModelRow>();
  for (const provider of catalog.providers) {
    const routableModels = provider.models.filter(model => model.endpoint != null);
    if (routableModels.length > 0) {
      for (const model of routableModels) {
        const id = normalizeModelId(model.slug.trim());
        if (id.length > 0 && !modelById.has(id)) {
          const name = model.name.trim();
          modelById.set(id, { id, name: name.length > 0 ? name : id });
        }
      }
      const slug = normalizeInferenceProviderId(provider.slug);
      if (slug.length > 0) {
        providerSet.add(slug);
        const displayName = provider.displayName?.trim() ?? '';
        const name = displayName.length > 0 ? displayName : provider.name?.trim();
        if (name) {
          providerNames[slug] = name;
        }
      }
    }
  }
  for (const slug of selected?.providerAllowList ?? []) {
    if (slug.length > 0) {
      providerSet.add(slug);
    }
  }
  for (const id of selected?.modelAllowList ?? []) {
    if (id.length > 0 && !modelById.has(id)) {
      modelById.set(id, { id, name: id });
    }
  }
  return {
    providers: sortedUnique([...providerSet]),
    providerNames,
    models: [...modelById.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/** How many saved entries the current catalog does not list. */
export function unlistedPolicyCounts(catalog: PolicyCatalog, draft: GroupModelAccessPolicyDraft) {
  if (draft.mode !== 'selected') {
    return { models: 0, providers: 0 };
  }
  const catalogRows = policyCatalogRows(catalog);
  const catalogModelIds = new Set(catalogRows.models.map(model => model.id));
  const catalogProviders = new Set(catalogRows.providers);
  return {
    models: draft.modelAllowList.filter(id => !catalogModelIds.has(id)).length,
    providers: draft.providerAllowList.filter(slug => !catalogProviders.has(slug)).length,
  };
}

/** Whether the selected provider list names the virtual router alone. */
export function isVirtualProviderAlone(draft: GroupModelAccessPolicyDraft): boolean {
  if (draft.mode !== 'selected') {
    return false;
  }
  return draft.providerAllowList.length === 1 && draft.providerAllowList[0] === 'virtual';
}

/** Whether the catalog has neither a model nor a provider to choose from. */
export function isPolicyCatalogEmpty(catalog: PolicyCatalog): boolean {
  const rows = policyCatalogRows(catalog);
  return rows.models.length === 0 && rows.providers.length === 0;
}
