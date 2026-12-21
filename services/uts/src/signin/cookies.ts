export function* cookies(header: string | null): IterableIterator<[string, string]> {
  if (header === null) return;
  for (const part of header.split(';')) {
    const cookie = part.trim();
    const equals = cookie.indexOf('=');
    if (equals > 0) yield [cookie.slice(0, equals), cookie.slice(equals + 1)];
  }
}

/** A repeated name is ambiguous, even if its values match. */
export function uniqueCookie(header: string | null, name: string): string | null {
  let value: string | null = null;
  for (const [key, candidate] of cookies(header)) {
    if (key !== name) continue;
    if (value !== null) return null;
    value = candidate;
  }
  return value;
}
