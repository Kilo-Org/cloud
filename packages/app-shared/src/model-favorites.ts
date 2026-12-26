/**
 * Model favorite identity helpers shared by the web and mobile clients.
 *
 * Favorite ids are persisted server-side in `user_model_preferences`, so both
 * clients must agree on which stored keys identify a picker option.
 */

export type FavoriteToggleAction =
  | { type: 'add'; model: string }
  | { type: 'remove'; models: string[] };

/**
 * The structural subset of a picker option that favorite identity depends on.
 * Both the web `ModelOption` and mobile `SessionModelOption` satisfy it.
 */
export type FavoriteModelOption = {
  readonly id: string;
  readonly modelRef?: { readonly providerID: string; readonly modelID: string };
  readonly overrideSource?: string;
};

function cliCatalogModelRef(model: FavoriteModelOption) {
  if (!model.modelRef || model.overrideSource === 'legacy-gateway') return undefined;
  return model.modelRef;
}

// CLI catalog options get opaque order-based selection ids (`remote-model-N`),
// so favorite them by their CLI model identity instead. Kilo CLI options share
// the Gateway model id; other providers get a `remote:<provider>:<model>` key.
// Gateway and legacy-gateway options keep `id` — the Gateway model id shared
// with regular Gateway favorites.
export function canonicalFavoriteId(model: FavoriteModelOption): string {
  const modelRef = cliCatalogModelRef(model);
  if (modelRef) {
    return modelRef.providerID === 'kilo'
      ? modelRef.modelID
      : `remote:${modelRef.providerID}:${modelRef.modelID}`;
  }
  return model.id;
}

// Every stored string that marks this option starred. Gateway options accept
// their Gateway id and the historical `remote:kilo:<id>` alias; Kilo CLI
// options accept the same pair; other-provider CLI options accept only their
// `remote:<provider>:<model>` key.
export function favoriteKeysForOption(model: FavoriteModelOption): string[] {
  const modelRef = cliCatalogModelRef(model);
  if (modelRef) {
    if (modelRef.providerID === 'kilo') {
      return [modelRef.modelID, `remote:kilo:${modelRef.modelID}`];
    }
    return [`remote:${modelRef.providerID}:${modelRef.modelID}`];
  }
  return [model.id, `remote:kilo:${model.id}`];
}

export function isFavoriteOption(
  model: FavoriteModelOption,
  favoriteIds: ReadonlySet<string>
): boolean {
  return favoriteKeysForOption(model).some(key => favoriteIds.has(key));
}

export function favoriteToggleAction(
  model: FavoriteModelOption,
  storedFavorites: readonly string[]
): FavoriteToggleAction {
  const stored = new Set(storedFavorites);
  const matching = favoriteKeysForOption(model).filter(key => stored.has(key));
  if (matching.length > 0) {
    return { type: 'remove', models: matching };
  }
  return { type: 'add', model: canonicalFavoriteId(model) };
}
