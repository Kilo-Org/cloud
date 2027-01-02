/**
 * The body one Swift `... {` header opens, matched by brace depth so a struct
 * nested inside another (`File` inside `Session` inside `ArtifactManifest`) or
 * a closure inside a function ends at its own closing brace.
 */
export function swiftBlockBodyIn(source: string, sourceName: string, header: string): string {
  const start = source.indexOf(header);
  if (start === -1) {
    throw new Error(`${sourceName} declares no "${header}"`);
  }
  let depth = 0;
  for (let index = start + header.length - 1; index < source.length; index += 1) {
    const character = source[index];
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start + header.length, index);
      }
    }
  }
  throw new Error(`unterminated ${header}`);
}
