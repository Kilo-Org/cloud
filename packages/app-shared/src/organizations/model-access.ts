/** Model policy applies to the bare ID, including for variants like `:free` and `:exacto`. */
export function normalizeModelId(modelId: string): string {
  const colonIndex = modelId.indexOf(':');
  return colonIndex >= 0 ? modelId.substring(0, colonIndex) : modelId;
}

function sorted(ids: Set<string>): string[] {
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/** Preserve hidden selections. Only an uninitialized list falls back to catalog minus denials. */
export function modelAllowListFromSettings(
  settings: { model_allow_list?: readonly string[]; model_deny_list?: readonly string[] },
  catalogIds: readonly string[]
): string[] {
  if (settings.model_allow_list !== undefined) {
    return sorted(new Set(settings.model_allow_list.map(normalizeModelId)));
  }
  const allowed = new Set(catalogIds.map(normalizeModelId));
  for (const id of settings.model_deny_list ?? []) allowed.delete(normalizeModelId(id));
  return sorted(allowed);
}

export function setModelsAllowed(params: {
  draftModelAllowList: readonly string[];
  modelIds: readonly string[];
  nextAllowed: boolean;
}): string[] {
  const allowed = new Set(params.draftModelAllowList.map(normalizeModelId));
  for (const id of params.modelIds) {
    if (params.nextAllowed) allowed.add(normalizeModelId(id));
    else allowed.delete(normalizeModelId(id));
  }
  return sorted(allowed);
}

/** Send only local edits so a stale form cannot overwrite concurrent changes. */
export function modelAllowListChanges(
  initialModelAllowList: readonly string[],
  draftModelAllowList: readonly string[]
): { enable: string[]; disable: string[] } | undefined {
  const initial = new Set(initialModelAllowList.map(normalizeModelId));
  const draft = new Set(draftModelAllowList.map(normalizeModelId));
  const enable = [...draft].filter(id => !initial.has(id)).sort((a, b) => a.localeCompare(b));
  const disable = [...initial].filter(id => !draft.has(id)).sort((a, b) => a.localeCompare(b));
  return enable.length === 0 && disable.length === 0 ? undefined : { enable, disable };
}
