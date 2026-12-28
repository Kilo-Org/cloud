import * as z from 'zod';

function parseEncodedJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Serializing overflows the stack on extreme nesting, which is out of bounds as well. */
function fitsBytes(value: unknown, maxBytes: number): boolean {
  try {
    return Buffer.byteLength(JSON.stringify(value)) <= maxBytes;
  } catch {
    return false;
  }
}

/** Counts JSON-encoded strings as nesting, because consumers decode them recursively. */
function exceedsDepth(value: unknown, depthLeft: number): boolean {
  if (typeof value === 'string') {
    const decoded = parseEncodedJson(value);
    if (typeof decoded !== 'string' && typeof decoded !== 'object') return false;
    if (decoded === null) return false;
    return depthLeft <= 0 || exceedsDepth(decoded, depthLeft - 1);
  }
  if (typeof value !== 'object' || value === null) return false;
  if (depthLeft <= 0) return true;
  return Object.values(value).some(child => exceedsDepth(child, depthLeft - 1));
}

/**
 * A JSON object whose serialized size and nesting are bounded before anything stores it. Size is
 * checked first, so the depth walk never decodes an oversized payload.
 */
export function boundedJsonObject({ maxBytes, maxDepth }: { maxBytes: number; maxDepth: number }) {
  return z
    .record(z.string(), z.unknown())
    .refine(value => fitsBytes(value, maxBytes), {
      message: `JSON must be at most ${maxBytes} bytes`,
      abort: true,
    })
    .refine(value => !exceedsDepth(value, maxDepth), {
      message: 'JSON is nested too deeply',
    });
}
