/**
 * Gives a caller that reads one scope's keys and values the value-bearing list
 * shape even when the encrypted-KV module only exposes the keys-only read and
 * the batched value read.
 */
export type EntryValueRow = { readonly k: string; readonly v: string };

type EntryValueKv = {
  listEntries: (scope: string) => Promise<readonly { readonly k: string }[]>;
  getItems: (scope: string, keys: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  listEntryValues?: (scope: string) => Promise<readonly EntryValueRow[]>;
};

export function withListEntryValues<T extends EntryValueKv>(
  kv: T
): T & { listEntryValues: (scope: string) => Promise<readonly EntryValueRow[]> } {
  const existing = 'listEntryValues' in kv ? kv.listEntryValues : undefined;
  if (existing !== undefined) {
    return { ...kv, listEntryValues: existing };
  }
  return {
    ...kv,
    listEntryValues: async (scope: string) => {
      const entries = await kv.listEntries(scope);
      const values = await kv.getItems(
        scope,
        entries.map(entry => entry.k)
      );
      const rows: EntryValueRow[] = [];
      for (const entry of entries) {
        const value = values.get(entry.k);
        if (value !== undefined) {
          rows.push({ k: entry.k, v: value });
        }
      }
      return rows;
    },
  };
}
