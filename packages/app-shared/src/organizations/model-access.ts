export {
  CUSTOM_ROUTER_MODEL_PREFIX,
  KILO_AUTO_MODEL_NAMESPACE_PREFIX,
  KILO_AUTO_MODEL_TIERS,
  KILO_AUTO_MODEL_PREFIX,
  KILOCODE_KILO_PROVIDER_PREFIX,
  KILOCLAW_KILO_PROVIDER_PREFIX,
  LATEST_ALIAS_PREFIX,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
  RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES,
  RESERVED_USER_CUSTOM_ROUTER_SLUG,
} from '../model-namespaces';

/** Model policy applies to the bare ID, including for variants like `:free` and `:exacto`. */
export function normalizeModelId(modelId: string): string {
  const colonIndex = modelId.indexOf(':');
  return colonIndex >= 0 ? modelId.substring(0, colonIndex) : modelId;
}

function sorted(ids: Iterable<string>): string[] {
  return [...ids].sort((a, b) => a.localeCompare(b));
}

export type ModelSelection = {
  modelAllowList: readonly string[];
  /** Off now, but the next sync or model edit will enable them unless explicitly disabled. */
  pendingAutoEnable?: readonly string[];
};

/**
 * An empty stored list keeps every model off until an administrator enables one. Turning
 * every model off also records individual denials, so they do not weaken it.
 */
export function hasExplicitDenyAll(settings: { model_allow_list?: readonly string[] }): boolean {
  return settings.model_allow_list?.length === 0;
}

/** Preserve hidden selections. An omitted list inherits the catalog minus any legacy denials. */
export function modelSelectionFromSettings(
  settings: {
    model_allow_list?: readonly string[];
    model_deny_list?: readonly string[];
    disable_new_models?: boolean;
  },
  catalogIds: readonly string[]
): ModelSelection {
  const candidates = new Set(catalogIds.map(normalizeModelId));
  for (const id of settings.model_deny_list ?? []) candidates.delete(normalizeModelId(id));
  if (settings.model_allow_list === undefined) return { modelAllowList: sorted(candidates) };
  if (hasExplicitDenyAll(settings)) return { modelAllowList: [] };

  const allowed = new Set(settings.model_allow_list.map(normalizeModelId));
  for (const id of allowed) candidates.delete(id);
  return {
    modelAllowList: sorted(allowed),
    ...(!settings.disable_new_models &&
      candidates.size > 0 && { pendingAutoEnable: sorted(candidates) }),
  };
}

export function setModelsAllowed(
  selection: ModelSelection,
  modelIds: readonly string[],
  nextAllowed: boolean
): ModelSelection {
  const allowed = new Set(selection.modelAllowList.map(normalizeModelId));
  const pending = new Set(selection.pendingAutoEnable?.map(normalizeModelId));
  for (const id of modelIds.map(normalizeModelId)) {
    pending.delete(id);
    if (nextAllowed) allowed.add(id);
    else allowed.delete(id);
  }
  return {
    modelAllowList: sorted(allowed),
    ...(pending.size > 0 && { pendingAutoEnable: sorted(pending) }),
  };
}

/** Send only local edits so a stale form cannot overwrite concurrent changes. */
export function modelAllowListChanges(
  initial: ModelSelection,
  draft: ModelSelection
): { enable: string[]; disable: string[] } | undefined {
  const before = new Set(initial.modelAllowList.map(normalizeModelId));
  const after = new Set(draft.modelAllowList.map(normalizeModelId));
  const enable = sorted([...after].filter(id => !before.has(id)));
  const pending = new Set(draft.pendingAutoEnable?.map(normalizeModelId));
  // A bulk disable can target a pending (already unchecked) model. Untouched pending models
  // stay out of the request, so the server remains responsible for classifying them.
  const disableCandidates = new Set([
    ...before,
    ...(initial.pendingAutoEnable ?? []).map(normalizeModelId),
  ]);
  const disable = sorted([...disableCandidates].filter(id => !after.has(id) && !pending.has(id)));
  return enable.length === 0 && disable.length === 0 ? undefined : { enable, disable };
}
