/**
 * Shared parsing primitives for structured review markers embedded in assistant output.
 * Dependency-free so both the web and worker review modules can use one implementation.
 */

/** Constant-time string equality for fixed-shape provenance tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Balanced-brace scan from `open`, honoring JSON string literals and escapes, returning
 * the JSON object substring (inclusive of its braces) or null if never balanced. The scan
 * aborts once it has traversed more than `maxChars` characters so oversized untrusted
 * content cannot cause unbounded scanning or materialize an oversized slice.
 */
export function scanBalancedJson(text: string, open: number, maxChars: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = open; i < text.length; i++) {
    if (i - open > maxChars) return null;
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(open, i + 1);
  }
  return null;
}

/** Whether `index` falls inside any inclusive-start/exclusive-end range in `ranges`. */
export function isInFencedCode(
  index: number,
  ranges: readonly { start: number; end: number }[]
): boolean {
  return ranges.some(range => index >= range.start && index < range.end);
}
