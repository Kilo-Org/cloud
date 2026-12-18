type SortableRemoteModel = {
  id: string;
  name?: string;
  recommendedIndex?: number;
  isFree?: boolean;
  mayTrainOnYourPrompts?: boolean;
  hasUserByokAvailable?: boolean;
};

type SortableRemoteProvider = {
  id: string;
  name?: string;
  models: readonly SortableRemoteModel[];
};

const nameCollator = new Intl.Collator();
const nameCompareCache = new Map<string, Map<string, number>>();
const NAME_COMPARE_CACHE_MAX_ENTRIES = 4096;
const NAME_COMPARE_CACHE_TTL_MS = 5 * 60_000;
const NAME_COMPARE_CACHE_TTL_CHECK_INTERVAL = 256;
let nameCompareCacheEntries = 0;
let nameCompareCacheCheckCounter = 0;
let nameCompareCacheExpiresAt = Date.now() + NAME_COMPARE_CACHE_TTL_MS;

function resetNameCompareCache(): void {
  nameCompareCache.clear();
  nameCompareCacheEntries = 0;
  nameCompareCacheExpiresAt = Date.now() + NAME_COMPARE_CACHE_TTL_MS;
}

function compareNameValues(left: string, right: string): number {
  if (++nameCompareCacheCheckCounter >= NAME_COMPARE_CACHE_TTL_CHECK_INTERVAL) {
    nameCompareCacheCheckCounter = 0;
    if (Date.now() >= nameCompareCacheExpiresAt) resetNameCompareCache();
  }
  let rightEntries = nameCompareCache.get(left);
  const cached = rightEntries?.get(right);
  if (cached !== undefined) return cached;
  if (nameCompareCacheEntries >= NAME_COMPARE_CACHE_MAX_ENTRIES) {
    resetNameCompareCache();
    rightEntries = undefined;
  }
  const value = nameCollator.compare(left, right);
  if (!rightEntries) {
    rightEntries = new Map();
    nameCompareCache.set(left, rightEntries);
  }
  rightEntries.set(right, value);
  nameCompareCacheEntries++;
  return value;
}

function providerName(provider: { id: string; name?: string }): string {
  return provider.name ?? provider.id;
}

function modelName(model: SortableRemoteModel): string {
  return model.name ?? model.id;
}

export function getRemoteModelRecommendedRank(
  providerId: string,
  model: SortableRemoteModel
): number {
  if (providerId !== 'kilo') return 0;
  return model.recommendedIndex ?? Number.POSITIVE_INFINITY;
}

export function isRemoteModelRecommended(providerId: string, model: SortableRemoteModel): boolean {
  return Number.isFinite(getRemoteModelRecommendedRank(providerId, model));
}

function hasTuiFooter(providerId: string, model: SortableRemoteModel): boolean {
  return (
    (providerId === 'kilo' &&
      (model.hasUserByokAvailable === true || model.mayTrainOnYourPrompts === true)) ||
    (providerId === 'opencode' && model.isFree === true)
  );
}

function compareProvider(left: SortableRemoteProvider, right: SortableRemoteProvider): number {
  const leftOpenCode = left.id === 'opencode' ? 0 : 1;
  const rightOpenCode = right.id === 'opencode' ? 0 : 1;
  return leftOpenCode - rightOpenCode || compareNameValues(providerName(left), providerName(right));
}

function compareModel(
  providerId: string,
  left: SortableRemoteModel,
  right: SortableRemoteModel
): number {
  if (providerId !== 'kilo' && providerId !== 'opencode') {
    return compareNameValues(modelName(left), modelName(right));
  }
  return (
    getRemoteModelRecommendedRank(providerId, left) -
      getRemoteModelRecommendedRank(providerId, right) ||
    Number(!hasTuiFooter(providerId, left)) - Number(!hasTuiFooter(providerId, right)) ||
    compareNameValues(modelName(left), modelName(right))
  );
}

function isProviderListSorted(providers: readonly SortableRemoteProvider[]): boolean {
  let previous = providers[0];
  if (!previous) return true;
  for (let index = 1; index < providers.length; index++) {
    const current = providers[index];
    if (!current) return false;
    if (compareProvider(previous, current) > 0) return false;
    previous = current;
  }
  return true;
}

function isModelListSorted(providerId: string, models: readonly SortableRemoteModel[]): boolean {
  let previous = models[0];
  if (!previous) return true;
  for (let index = 1; index < models.length; index++) {
    const current = models[index];
    if (!current) return false;
    if (compareModel(providerId, previous, current) > 0) return false;
    previous = current;
  }
  return true;
}

function orderedModelList<TModel extends SortableRemoteModel>(
  providerId: string,
  models: readonly TModel[]
): TModel[] {
  const copy = [...models];
  if (isModelListSorted(providerId, models)) return copy;
  return copy.sort((left, right) => compareModel(providerId, left, right));
}

export function sortRemoteModelCatalogProviders<
  TProvider extends { id: string; name?: string; models: readonly SortableRemoteModel[] },
>(
  providers: readonly TProvider[]
): Array<Omit<TProvider, 'models'> & { models: Array<TProvider['models'][number]> }> {
  type Result = Omit<TProvider, 'models'> & { models: Array<TProvider['models'][number]> };

  if (isProviderListSorted(providers)) {
    return providers.map(
      provider =>
        ({
          ...provider,
          models: orderedModelList(provider.id, provider.models),
        }) as unknown as Result
    );
  }

  const entries = providers.map(provider => ({
    provider,
    models: orderedModelList(provider.id, provider.models),
  }));
  entries.sort((left, right) => compareProvider(left.provider, right.provider));

  return entries.map(({ provider, models }) => ({ ...provider, models }) as unknown as Result);
}
