// Favorite ids are shared between the web and mobile apps through
// user_model_preferences, so the identity scheme lives in one place: CLI catalog
// options are stored by CLI model identity (their selection ids are opaque and
// order-based), Kilo CLI options share the Gateway model id, and Gateway and
// legacy-gateway options keep their id.

export type FavoriteModelOption = {
  id: string;
  modelRef?: { providerID: string; modelID: string };
  overrideSource?: string;
};

export type FavoriteToggleAction =
  | { type: 'add'; model: string }
  | { type: 'remove'; models: string[] };

// A CLI-catalog option is one with a CLI `modelRef` that is not a legacy
// Gateway projection. A Gateway or legacy-gateway option is everything else,
// including an option with no `modelRef`.
function cliCatalogModelRef(model: FavoriteModelOption) {
  if (!model.modelRef || model.overrideSource === 'legacy-gateway') return undefined;
  return model.modelRef;
}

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
// their Gateway id and the historical `remote:kilo:<id>` alias; kilo CLI options
// accept the same pair; other-provider CLI options accept only their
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
