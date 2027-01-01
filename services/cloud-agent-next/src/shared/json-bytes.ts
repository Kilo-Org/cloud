export function jsonStringBytes(value: string): number {
  let bytes = 2;
  const length = value.length;
  for (let index = 0; index < length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 < length) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          index++;
          continue;
        }
      }
      bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function jsonNumberBytes(value: number): number {
  if (!Number.isFinite(value)) return 4;
  return String(value).length;
}

export function jsonValueBytesIn(value: unknown, ancestors: Set<object>): number | undefined {
  if (value === null) return 4;
  if (typeof value === 'string') return jsonStringBytes(value);
  if (typeof value === 'number') return jsonNumberBytes(value);
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (typeof value !== 'object') return undefined;
  if (ancestors.has(value)) throw new TypeError('Converting circular structure to JSON');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      let bytes = 2;
      const length = value.length;
      for (let index = 0; index < length; index++) {
        if (index > 0) bytes += 1;
        bytes += jsonValueBytesIn(value[index], ancestors) ?? 4;
      }
      return bytes;
    }
    return jsonObjectBytes(value as Record<string, unknown>, ancestors);
  } finally {
    ancestors.delete(value);
  }
}

function jsonObjectBytes(value: Record<string, unknown>, ancestors: Set<object>): number {
  let bytes = 2;
  let properties = 0;
  for (const key in value) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const itemBytes = jsonValueBytesIn(value[key], ancestors);
    if (itemBytes === undefined) continue;
    if (properties > 0) bytes += 1;
    bytes += jsonStringBytes(key) + 1 + itemBytes;
    properties++;
  }
  return bytes;
}

export function jsonValueBytes(value: unknown): number {
  return jsonValueBytesIn(value, new Set()) ?? 4;
}
