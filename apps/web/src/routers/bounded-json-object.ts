import * as z from 'zod';

function parseEncodedJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Counts JSON-encoded strings as nesting, because consumers decode them recursively. */
function exceedsDepth(value: unknown, depthLeft: number): boolean {
  if (typeof value === 'string') {
    return exceedsDepth(parseEncodedJson(value), depthLeft - 1);
  }
  if (typeof value !== 'object' || value === null) return false;
  if (depthLeft <= 0) return true;
  return Object.values(value).some(child => exceedsDepth(child, depthLeft - 1));
}

/** A JSON object whose serialized size and nesting are bounded before anything walks or stores it. */
export function boundedJsonObject({ maxBytes, maxDepth }: { maxBytes: number; maxDepth: number }) {
  return z
    .record(z.string(), z.unknown())
    .refine(value => !exceedsDepth(value, maxDepth), {
      message: 'JSON is nested too deeply',
      abort: true,
    })
    .refine(value => Buffer.byteLength(JSON.stringify(value)) <= maxBytes, {
      message: `JSON must be at most ${maxBytes} bytes`,
    });
}
