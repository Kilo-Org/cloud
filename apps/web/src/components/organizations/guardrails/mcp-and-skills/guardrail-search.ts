export type GuardrailSearchEntry<T> = {
  item: T;
  text: string;
};

export function normalizeGuardrailSearch(search: string): string {
  return search.trim().toLowerCase();
}

export function buildGuardrailSearchIndex<T>(
  items: readonly T[],
  getText: (item: T) => string
): GuardrailSearchEntry<T>[] {
  return items.map(item => ({ item, text: getText(item).toLowerCase() }));
}

export function filterGuardrailSearchIndex<T>(
  index: readonly GuardrailSearchEntry<T>[],
  needle: string,
  items: T[]
): T[] {
  if (needle === '') return items;
  const matches: T[] = [];
  for (const entry of index) {
    if (entry.text.includes(needle)) matches.push(entry.item);
  }
  return matches;
}
