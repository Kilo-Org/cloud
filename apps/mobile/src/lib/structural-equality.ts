/**
 * Recursive structural equality over every field present in either value:
 * arrays compare by length and element order, plain objects compare by the
 * union of their keys, and an absent key matches an explicitly `undefined`
 * value. Key order never decides equality, and inputs are never mutated or
 * serialized.
 */
export function areStructuredValuesEqual(current: unknown, next: unknown): boolean {
  if (Object.is(current, next)) {
    return true;
  }
  // oxlint-disable anti-slop/no-runtime-typeof -- generic structural walker over decoded payloads; no static shape to narrow against at each depth
  if (
    current === null ||
    next === null ||
    typeof current !== 'object' ||
    typeof next !== 'object'
  ) {
    // oxlint-enable anti-slop/no-runtime-typeof
    return false;
  }
  if (Array.isArray(current) || Array.isArray(next)) {
    if (!Array.isArray(current) || !Array.isArray(next) || current.length !== next.length) {
      return false;
    }
    for (let index = 0; index < current.length; index += 1) {
      if (!areStructuredValuesEqual(current[index], next[index])) {
        return false;
      }
    }
    return true;
  }
  const currentRecord = current as Record<string, unknown>;
  const nextRecord = next as Record<string, unknown>;
  const keys = new Set([...Object.keys(currentRecord), ...Object.keys(nextRecord)]);
  for (const key of keys) {
    if (!areStructuredValuesEqual(currentRecord[key], nextRecord[key])) {
      return false;
    }
  }
  return true;
}
