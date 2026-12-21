/**
 * A last-value memo for a policy list validated from a Worker var. A Worker re-reads its env on
 * every request, and an isolate sees one scope registry and one var value, so the last answer is
 * the hit. Another registry or value (a test fixture's own) replaces the entry rather than sharing
 * it, so no validated policy leaks across them.
 */
export function memoizePolicy<Scopes, Value>(): (
  scopes: Scopes,
  key: string,
  load: () => Value
) => Value {
  let last: { scopes: Scopes; key: string; value: Value } | null = null;
  return (scopes, key, load) => {
    if (last !== null && last.scopes === scopes && last.key === key) return last.value;
    const value = load();
    last = { scopes, key, value };
    return value;
  };
}
