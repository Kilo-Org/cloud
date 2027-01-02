export interface ContiguousPrefixSplit<T> {
  staticItems: T[];
  dynamicItems: T[];
}

export interface ContiguousPrefixSplitHint<T> {
  previous: ContiguousPrefixSplit<T>;
  /** First index that may differ from the previous split's input array. */
  changedFrom: number;
}

/**
 * Splits an array into a "static" contiguous prefix and a "dynamic" tail.
 *
 * When a hint is supplied, the caller guarantees that every index below
 * `changedFrom` still holds the same item reference as the previous split's
 * input. The previous static prefix is then reused without rescanning it or
 * copying it; only a newly completed boundary row extends the prefix.
 */
export function splitByContiguousPrefix<T>(
  items: readonly T[],
  isComplete: (item: T) => boolean,
  hint?: ContiguousPrefixSplitHint<T> | null
): ContiguousPrefixSplit<T> {
  const previousStatic = hint?.previous.staticItems;
  if (
    hint &&
    previousStatic !== undefined &&
    hint.changedFrom >= previousStatic.length &&
    hint.changedFrom <= items.length
  ) {
    const staticLength = previousStatic.length;
    let lastCompleteIndex = staticLength - 1;
    if (hint.changedFrom === staticLength) {
      for (let i = staticLength; i < items.length; i++) {
        const item = items[i];
        if (item === undefined || !isComplete(item)) break;
        lastCompleteIndex = i;
      }
    }
    if (lastCompleteIndex + 1 === staticLength) {
      return {
        staticItems: previousStatic,
        dynamicItems: items.slice(staticLength),
      };
    }
    const staticItems = previousStatic.slice();
    for (let i = staticLength; i <= lastCompleteIndex; i++) {
      const item = items[i];
      if (item === undefined) break;
      staticItems.push(item);
    }
    return {
      staticItems,
      dynamicItems: items.slice(lastCompleteIndex + 1),
    };
  }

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
