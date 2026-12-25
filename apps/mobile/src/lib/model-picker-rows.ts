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

type GroupDescriptor = Pick<ModelGroup, 'key' | 'namesProvider' | 'title'>;

type PreparedModel = {
  model: SessionModelOption;
  key: string;
  searchText: string;
  favoriteKeys: string[];
  group: GroupDescriptor;
};

type PreparedCatalog = {
  language: string;
  favoritesTitle: string;
  models: PreparedModel[];
};

type CatalogCacheEntry = {
  catalog: PreparedCatalog;
  expiresAt: number;
};

// The picker derives its rows on every search keystroke and favorite toggle.
// Folding every model's search text, resolving translated Auto names and
// locale-uppercasing provider titles is per-catalog work, so keep a small
// bounded cache of prepared catalogs for the active catalog and language.
const CATALOG_CACHE_TTL_MS = 5 * 60_000;
const CATALOG_CACHE_MAX_ENTRIES = 8;
const catalogCache = new Map<SessionModelOption[], CatalogCacheEntry>();

export function invalidateModelPickerCatalogCache(): void {
  catalogCache.clear();
}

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

export function buildModelPickerRows({
  models,
  search,
  favoriteIds,
}: {
  models: SessionModelOption[];
  search: string;
  favoriteIds: Set<string>;
}): ModelPickerRow[] {
  const catalog = getPreparedCatalog(models);
  const query = foldForSearch(search).trim();

  const favorites: PreparedModel[] = [];
  const groups = new Map<string, { group: GroupDescriptor; models: PreparedModel[] }>();

  for (const prepared of catalog.models) {
    const matches = !query || prepared.searchText.includes(query);
    if (matches) {
      if (prepared.favoriteKeys.some(key => favoriteIds.has(key))) {
        favorites.push(prepared);
      } else {
        const existing = groups.get(prepared.group.key);
        if (existing) {
          existing.models.push(prepared);
        } else {
          groups.set(prepared.group.key, { group: prepared.group, models: [prepared] });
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
    for (const prepared of favorites) {
      rows.push({
        key: prepared.key,
        model: prepared.model,
        isFavorite: true,
        showsProvider: true,
        type: 'model',
      });
    }
  }

  for (const { group, models: groupModels } of groups.values()) {
    rows.push({ key: group.key, title: group.title, type: 'header' });
    for (const prepared of groupModels) {
      rows.push({
        key: prepared.key,
        model: prepared.model,
        isFavorite: false,
        showsProvider: !group.namesProvider,
        type: 'model',
      });
    }
  }

  return rows;
}

function getPreparedCatalog(models: SessionModelOption[]): PreparedCatalog {
  const language = i18n.language;
  const now = Date.now();
  const existing = catalogCache.get(models);
  if (existing) {
    if (existing.expiresAt > now && existing.catalog.language === language) {
      // Refresh the LRU position on a hit.
      catalogCache.delete(models);
      catalogCache.set(models, existing);
      return existing.catalog;
    }
    catalogCache.delete(models);
  }

  const catalog = prepareCatalog(models, language);
  catalogCache.set(models, {
    catalog,
    expiresAt: now + CATALOG_CACHE_TTL_MS,
  });
  while (catalogCache.size > CATALOG_CACHE_MAX_ENTRIES) {
    const oldest = catalogCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    catalogCache.delete(oldest);
  }
  return catalog;
}

function prepareCatalog(models: SessionModelOption[], language: string): PreparedCatalog {
  const titles = new Map<string, string>();
  return {
    language,
    favoritesTitle: i18n.t('agentChat.modelPicker.favorites'),
    models: models.map(model => ({
      model,
      key: `model:${model.id}`,
      searchText: searchableText(model),
      favoriteKeys: favoriteKeysForOption(model),
      group: groupForModel(model, language, titles),
    })),
  };
}

function searchableText(model: SessionModelOption): string {
  const joined = [
    model.name,
    // The row renders an auto model's catalog name (`Auto Efficiente` in
    // Italian), so that translated name must be searchable too; matching only
    // the gateway's English spelling answered "No matches" for the name the
    // user could see.
    model.displayId,
    model.provider?.name,
    model.provider?.id,
    autoModelLabel(model.displayId, model.name),
  ]
    .filter(Boolean)
    .join(' ');

  // Fold case and diacritics so "mistral" still finds a provider named
  // "Mistrál Labs".
  return foldForSearch(joined);
}

function groupForModel(
  model: SessionModelOption,
  language: string,
  titles: Map<string, string>
): GroupDescriptor {
  let key = 'all';
  let namesProvider = false;
  let titleKey = 'all';
  if (model.provider) {
    key = `provider:${model.provider.id}`;
    namesProvider = true;
    // Options sharing a provider id can carry different names, so cache the
    // title per name rather than per provider key.
    titleKey = `provider:${model.provider.name}`;
  } else if (model.isPreferred) {
    key = 'recommended';
    titleKey = 'recommended';
  }

  let title = titles.get(titleKey);
  if (title === undefined) {
    title = groupTitle(model, language);
    titles.set(titleKey, title);
  }
  return { key, namesProvider, title };
}

function groupTitle(model: SessionModelOption, language: string): string {
  if (model.provider) {
    // Locale-aware: a Turkish provider name uppercases `i` to `İ`.
    return model.provider.name.toLocaleUpperCase(language);
  }
  return model.isPreferred ? i18n.t('common.recommended') : i18n.t('common.allModels');
}
