/** Flattens a Drizzle SQL object into text, including bound parameter values. */
export function sqlToText(node: unknown): string {
  const parts: string[] = [];
  collectSqlParts(node, parts);
  return parts.join('');
}

function collectSqlParts(node: unknown, parts: string[]): void {
  if (node == null) return;
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    parts.push(String(node));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectSqlParts(item, parts);
    return;
  }
  if (typeof node === 'object') {
    const record = node as {
      queryChunks?: unknown;
      value?: unknown;
      name?: unknown;
      [key: symbol]: unknown;
    };
    if (Array.isArray(record.queryChunks)) {
      collectSqlParts(record.queryChunks, parts);
      return;
    }
    if (Array.isArray(record.value)) {
      collectSqlParts(record.value, parts);
      return;
    }
    if ('value' in record && (record.value == null || typeof record.value !== 'object')) {
      parts.push(String(record.value));
      return;
    }
    if (typeof record.name === 'string') {
      parts.push(record.name);
    }
    for (const symbol of Object.getOwnPropertySymbols(record)) {
      const value = record[symbol];
      if (typeof value === 'string') parts.push(value);
    }
  }
}
