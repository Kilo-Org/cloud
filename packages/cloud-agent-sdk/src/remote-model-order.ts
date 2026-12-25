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

function providerName(provider: { id: string; name?: string }): string {
  return provider.name ?? provider.id;
}

function modelName(model: SortableRemoteModel): string {
  return model.name ?? model.id;
}

/**
 * Returns the recommendation sort rank for a remote model.
 *
 * Non-`kilo` providers always receive rank `0`, so every model they expose is
 * treated as recommended regardless of `recommendedIndex`. For `kilo`, the rank
 * is `model.recommendedIndex` when present and `Number.POSITIVE_INFINITY`
 * otherwise.
 */
export function getRemoteModelRecommendedRank(
  providerId: string,
  model: SortableRemoteModel
): number {
  if (providerId !== 'kilo') return 0;
  return model.recommendedIndex ?? Number.POSITIVE_INFINITY;
}

/**
 * Reports whether a remote model is recommended.
 *
 * This is `true` for every model from a non-`kilo` provider, regardless of
 * `recommendedIndex`, and for `kilo` models only when their recommendation rank
 * is finite.
 */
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

let pickerNameCollator: Intl.Collator | undefined;

function comparePickerNames(left: string, right: string): number {
  if (pickerNameCollator === undefined) pickerNameCollator = new Intl.Collator();
  return pickerNameCollator.compare(left, right);
}

function isSorted<T extends object>(
  items: readonly T[],
  compare: (left: T, right: T) => number
): boolean {
  for (let index = 1; index < items.length; index += 1) {
    const previous = items[index - 1];
    const current = items[index];
    if (previous !== undefined && current !== undefined && compare(previous, current) > 0)
      return false;
  }
  return true;
}

function compareProvider(left: SortableRemoteProvider, right: SortableRemoteProvider): number {
  const leftOpenCode = left.id === 'opencode' ? 0 : 1;
  const rightOpenCode = right.id === 'opencode' ? 0 : 1;
  return (
    leftOpenCode - rightOpenCode || comparePickerNames(providerName(left), providerName(right))
  );
}

function compareModel(
  providerId: string,
  left: SortableRemoteModel,
  right: SortableRemoteModel
): number {
  return (
    getRemoteModelRecommendedRank(providerId, left) -
      getRemoteModelRecommendedRank(providerId, right) ||
    Number(!hasTuiFooter(providerId, left)) - Number(!hasTuiFooter(providerId, right)) ||
    comparePickerNames(modelName(left), modelName(right))
  );
}

export function sortRemoteModelCatalogProviders<
  TProvider extends { id: string; name?: string; models: readonly SortableRemoteModel[] },
>(
  providers: readonly TProvider[]
): Array<Omit<TProvider, 'models'> & { models: Array<TProvider['models'][number]> }> {
  const providerItems = providers.map(provider => {
    const compare = (left: SortableRemoteModel, right: SortableRemoteModel) =>
      compareModel(provider.id, left, right);
    const models = [...provider.models];
    if (!isSorted(models, compare)) models.sort(compare);
    return { ...provider, models };
  });

  return isSorted(providerItems, compareProvider)
    ? providerItems
    : providerItems.sort(compareProvider);
}
