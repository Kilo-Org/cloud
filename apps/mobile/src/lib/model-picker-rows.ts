import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { i18n } from '@/i18n';
import { foldForSearch } from '@/i18n/fold-for-search';
import { autoModelLabel } from '@/lib/auto-model-name';

export type ModelPickerRow =
  | { key: string; title: string; type: 'header' }
  | {
      key: string;
      model: SessionModelOption;
      isFavorite: boolean;
      /**
       * Whether the row still shows the provider line. A provider group's header
       * already names the provider, so its rows drop the line; the FAVORITES,
       * recommended and all-models sections do not name one, and a favorite list
       * spans providers, so their rows keep it.
       */
      showsProvider: boolean;
      type: 'model';
    };

type ModelGroup = {
  key: string;
  title: string;
  namesProvider: boolean;
  models: SessionModelOption[];
};

type PreparedModelGroup = Pick<ModelGroup, 'key' | 'namesProvider' | 'title'>;

type PreparedModelPickerEntry = {
  model: SessionModelOption;
  rowKey: string;
  searchableText: string;
  favoriteKeys: readonly string[];
  group: PreparedModelGroup;
};

export type ModelPickerCatalog = {
  models: readonly SessionModelOption[];
  language: string;
  favoritesTitle: string;
  entries: readonly PreparedModelPickerEntry[];
  groups: ReadonlyMap<string, PreparedModelGroup>;
};

export type FavoriteToggleAction =
  | { type: 'add'; model: string }
  | { type: 'remove'; models: string[] };

// A CLI-catalog option is one with a CLI `modelRef` that is not a legacy
// Gateway projection. A Gateway or legacy-gateway option is everything else,
// including an option with no `modelRef`.
function isCliCatalogOption(model: SessionModelOption): boolean {
  return Boolean(model.modelRef) && model.overrideSource !== 'legacy-gateway';
}

// The stable write id. Favorites are persisted server-side by this key, so it
// must be stable across sessions and catalog refreshes. CLI catalog options get
// opaque order-based `id`s (`remote-model-N`), so favorite them by their CLI
// model identity instead. Kilo CLI options share the Gateway model id; other
// providers get a `remote:<provider>:<model>` key. Gateway and legacy-gateway
// options keep `id` — the Gateway model id shared with regular Gateway
// favorites.
export function canonicalFavoriteId(model: SessionModelOption): string {
  const modelRef = isCliCatalogOption(model) ? model.modelRef : undefined;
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
export function favoriteKeysForOption(model: SessionModelOption): string[] {
  const modelRef = isCliCatalogOption(model) ? model.modelRef : undefined;
  if (modelRef) {
    if (modelRef.providerID === 'kilo') {
      return [modelRef.modelID, `remote:kilo:${modelRef.modelID}`];
    }
    return [`remote:${modelRef.providerID}:${modelRef.modelID}`];
  }
  return [model.id, `remote:kilo:${model.id}`];
}

export function isFavoriteOption(
  model: SessionModelOption,
  favoriteIds: ReadonlySet<string>
): boolean {
  return favoriteKeysForOption(model).some(key => favoriteIds.has(key));
}

export function favoriteToggleAction(
  option: SessionModelOption,
  storedFavorites: readonly string[]
): FavoriteToggleAction {
  const stored = new Set(storedFavorites);
  const matching = favoriteKeysForOption(option).filter(key => stored.has(key));
  if (matching.length > 0) {
    return { type: 'remove', models: matching };
  }
  return { type: 'add', model: canonicalFavoriteId(option) };
}

// Precomputes everything that depends only on the catalog and active locale:
// each model's folded search text, favorite identity keys and row key, plus each
// distinct group's localized title. Search keystrokes and favorite toggles then
// reuse this catalog instead of repeating Unicode normalization and translation
// for every model.
export function prepareModelPickerCatalog(
  models: readonly SessionModelOption[],
  language: string = i18n.language
): ModelPickerCatalog {
  const groups = new Map<string, PreparedModelGroup>();
  const entries: PreparedModelPickerEntry[] = [];

  for (const model of models) {
    entries.push({
      model,
      rowKey: `model:${model.id}`,
      searchableText: searchableText(model, language),
      favoriteKeys: favoriteKeysForOption(model),
      group: preparedGroupForModel(model, language, groups),
    });
  }

  return {
    models,
    language,
    favoritesTitle: i18n.t('agentChat.modelPicker.favorites', { lng: language }),
    entries,
    groups,
  };
}

export function buildModelPickerRows({
  models,
  search,
  favoriteIds,
  preparedCatalog,
}: {
  models: SessionModelOption[];
  search: string;
  favoriteIds: Set<string>;
  preparedCatalog?: ModelPickerCatalog;
}): ModelPickerRow[] {
  const catalog = matchesCatalog(preparedCatalog, models, i18n.language)
    ? preparedCatalog
    : prepareModelPickerCatalog(models, i18n.language);

  const query = foldForSearch(search).trim();
  const favorites: PreparedModelPickerEntry[] = [];
  const groups = new Map<
    string,
    { group: PreparedModelGroup; entries: PreparedModelPickerEntry[] }
  >();

  for (const entry of catalog.entries) {
    if (!query || entry.searchableText.includes(query)) {
      if (entry.favoriteKeys.some(key => favoriteIds.has(key))) {
        favorites.push(entry);
      } else {
        const existing = groups.get(entry.group.key);
        if (existing) {
          existing.entries.push(entry);
        } else {
          groups.set(entry.group.key, { group: entry.group, entries: [entry] });
        }
      }
    }
  }

  const rows: ModelPickerRow[] = [];

  if (favorites.length > 0) {
    rows.push({
      key: 'favorites',
      title: catalog.favoritesTitle,
      type: 'header',
    });
    for (const entry of favorites) {
      rows.push({
        key: entry.rowKey,
        model: entry.model,
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      });
    }
  }

  for (const { group, entries } of groups.values()) {
    rows.push({ key: group.key, title: group.title, type: 'header' });
    for (const entry of entries) {
      rows.push({
        key: entry.rowKey,
        model: entry.model,
        isFavorite: false,
        showsProvider: !group.namesProvider,
        type: 'model',
      });
    }
  }

  return rows;
}

function matchesCatalog(
  catalog: ModelPickerCatalog | undefined,
  models: readonly SessionModelOption[],
  language: string
): catalog is ModelPickerCatalog {
  return catalog?.models === models && catalog.language === language;
}

function searchableText(model: SessionModelOption, language: string): string {
  const joined = [
    model.name,
    // The row renders an auto model's catalog name (`Auto Efficiente` in
    // Italian), so that translated name must be searchable too; matching only
    // the gateway's English spelling answered "No matches" for the name the
    // user could see.
    model.displayId,
    model.provider?.name,
    model.provider?.id,
    autoModelLabel(model.displayId, model.name, language),
  ]
    .filter(Boolean)
    .join(' ');

  // Fold case and diacritics so "mistral" still finds a provider named
  // "Mistrál Labs".
  return foldForSearch(joined);
}

function preparedGroupForModel(
  model: SessionModelOption,
  language: string,
  groups: Map<string, PreparedModelGroup>
): PreparedModelGroup {
  if (model.provider) {
    const key = `provider:${model.provider.id}`;
    const existing = groups.get(key);
    if (existing) {
      return existing;
    }
    const group: PreparedModelGroup = {
      key,
      namesProvider: true,
      // Locale-aware: a Turkish provider name uppercases `i` to `İ`.
      title: model.provider.name.toLocaleUpperCase(language),
    };
    groups.set(key, group);
    return group;
  }
  const key = model.isPreferred ? 'recommended' : 'all';
  const existing = groups.get(key);
  if (existing) {
    return existing;
  }
  const group: PreparedModelGroup = {
    key,
    namesProvider: false,
    title: i18n.t(model.isPreferred ? 'common.recommended' : 'common.allModels', {
      lng: language,
    }),
  };
  groups.set(key, group);
  return group;
}
