type RecommendedThenSourceIndexSortKey = {
  preferredIndex: number | undefined;
  sourceIndex: number;
};

export function compareRecommendedThenSourceIndex(
  a: RecommendedThenSourceIndexSortKey,
  b: RecommendedThenSourceIndexSortKey
): number {
  if (a.preferredIndex !== undefined && b.preferredIndex === undefined) return -1;
  if (a.preferredIndex === undefined && b.preferredIndex !== undefined) return 1;

  if (a.preferredIndex !== undefined && b.preferredIndex !== undefined) {
    return a.preferredIndex - b.preferredIndex;
  }

  return a.sourceIndex - b.sourceIndex;
}
