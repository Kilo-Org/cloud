/**
 * Canonical JSON: object keys sorted with no insignificant whitespace. Changing this format
 * would change content-addressed keys and must not happen without an archive migration.
 */
export function canonicalJson(value: unknown): string {
  const chunks: string[] = [];
  writeCanonicalJson(value, chunks);
  return chunks.join('');
}

function writeCanonicalJson(value: unknown, chunks: string[]): void {
  if (value === null) {
    chunks.push('null');
    return;
  }
  if (typeof value === 'string') {
    chunks.push(JSON.stringify(value));
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
    chunks.push(JSON.stringify(value));
    return;
  }
  if (typeof value === 'boolean') {
    chunks.push(value ? 'true' : 'false');
    return;
  }
  if (Array.isArray(value)) {
    chunks.push('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) chunks.push(',');
      if (index in value) writeCanonicalJson(value[index], chunks);
    }
    chunks.push(']');
    return;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    keys.sort();
    chunks.push('{');
    let first = true;
    for (const key of keys) {
      const item = record[key];
      if (item === undefined) continue;
      if (first) first = false;
      else chunks.push(',');
      chunks.push(JSON.stringify(key));
      chunks.push(':');
      writeCanonicalJson(item, chunks);
    }
    chunks.push('}');
    return;
  }
  throw new TypeError(`canonicalJson: unsupported value of type ${typeof value}`);
}
