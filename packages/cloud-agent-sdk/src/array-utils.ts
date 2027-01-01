/**
 * Splits an array into a "static" contiguous prefix and a "dynamic" tail.
 */
export type ContiguousPrefixSplit<T> = {
  staticItems: T[];
  dynamicItems: T[];
};

export function splitByContiguousPrefix<T>(
  items: readonly T[],
  isComplete: (item: T) => boolean
): ContiguousPrefixSplit<T> {
  let lastCompleteIndex = -1;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || !isComplete(item)) break;
    lastCompleteIndex = i;
  }
  return {
    staticItems: items.slice(0, lastCompleteIndex + 1),
    dynamicItems: items.slice(lastCompleteIndex + 1),
  };
}

/**
 * Incremental variant of `splitByContiguousPrefix`.
 *
 * `unchangedLeadingCount` is the number of leading `items` entries the caller
 * proves are the same entries as in the list that produced `previous`. The
 * completed prefix is trusted only up to that proof and up to the previous
 * static prefix length; anything else is rescanned from the first unproven
 * entry, so the result always matches `splitByContiguousPrefix`. When the whole
 * previous static prefix is proven unchanged and its length is unchanged, the
 * previous `staticItems` array is returned by identity instead of copied.
 */
export function splitByContiguousPrefixIncremental<T>(
  items: readonly T[],
  isComplete: (item: T) => boolean,
  previous: ContiguousPrefixSplit<T> | null,
  unchangedLeadingCount: number
): ContiguousPrefixSplit<T> {
  if (previous === null || unchangedLeadingCount <= 0) {
    return splitByContiguousPrefix(items, isComplete);
  }
  const previousStaticCount = previous.staticItems.length;
  const trustedPrefix = Math.min(unchangedLeadingCount, previousStaticCount, items.length);
  let lastCompleteIndex = trustedPrefix - 1;
  for (let i = trustedPrefix; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || !isComplete(item)) break;
    lastCompleteIndex = i;
  }
  const staticCount = lastCompleteIndex + 1;
  const reusePreviousStatic =
    trustedPrefix === previousStaticCount && staticCount === previousStaticCount;
  return {
    staticItems: reusePreviousStatic ? previous.staticItems : items.slice(0, staticCount),
    dynamicItems: items.slice(staticCount),
  };
}
