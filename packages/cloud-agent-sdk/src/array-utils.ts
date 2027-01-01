/**
 * Splits an array into a "static" contiguous prefix and a "dynamic" tail.
 */
export function splitByContiguousPrefix<T>(
  items: readonly T[],
  isComplete: (item: T) => boolean
): { staticItems: T[]; dynamicItems: T[] } {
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

export type ContiguousPrefixSplit<T> = {
  staticItems: T[];
  dynamicItems: T[];
};

/**
 * Updates a contiguous prefix split after `items` changed at or after
 * `firstChangedIndex`. Every index before `firstChangedIndex` is known to hold
 * the same element it held for `previous`, so the scan never asks `isComplete`
 * about those elements again. When the static boundary does not move, the
 * previous `staticItems` array is reused as-is.
 */
export function updateContiguousPrefixSplit<T>(
  items: readonly T[],
  isComplete: (item: T) => boolean,
  previous: ContiguousPrefixSplit<T> | null,
  firstChangedIndex = 0
): ContiguousPrefixSplit<T> {
  if (previous === null) return splitByContiguousPrefix(items, isComplete);

  const previousStaticLength = previous.staticItems.length;
  const changedIndex = Math.max(0, firstChangedIndex);

  if (changedIndex > previousStaticLength) {
    // The boundary row itself is unchanged, and it was known to be incomplete
    // (or absent), so the static prefix cannot move.
    return {
      staticItems: previous.staticItems,
      dynamicItems: items.slice(previousStaticLength),
    };
  }

  let lastCompleteIndex = changedIndex - 1;
  for (let i = changedIndex; i < items.length; i++) {
    const item = items[i];
    if (item === undefined || !isComplete(item)) break;
    lastCompleteIndex = i;
  }
  const nextStaticLength = lastCompleteIndex + 1;

  if (changedIndex >= previousStaticLength && nextStaticLength === previousStaticLength) {
    return {
      staticItems: previous.staticItems,
      dynamicItems: items.slice(previousStaticLength),
    };
  }

  return {
    staticItems: items.slice(0, nextStaticLength),
    dynamicItems: items.slice(nextStaticLength),
  };
}
