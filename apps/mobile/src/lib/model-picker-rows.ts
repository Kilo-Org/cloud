import { favoriteKeysForOption } from '@kilocode/app-shared/model-variants';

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

export {
  canonicalFavoriteId,
  favoriteKeysForOption,
  favoriteToggleAction,
  isFavoriteOption,
  type FavoriteModelOption,
  type FavoriteToggleAction,
} from '@kilocode/app-shared/model-variants';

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
