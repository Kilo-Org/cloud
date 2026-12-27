/**
 * Parses JSONC (comments and trailing commas) without altering string contents.
 */
export function parseJsonc(source: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source.charAt(i);
    if (inString) {
      out += char;
      if (char === '\\') {
        out += source[i + 1] ?? '';
        i += 1;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (char === ',') {
      let next = i + 1;
      while (next < source.length && /\s/.test(source.charAt(next))) next += 1;
      if (source[next] === '}' || source[next] === ']') continue;
    }
    out += char;
  }
  return JSON.parse(out);
}
