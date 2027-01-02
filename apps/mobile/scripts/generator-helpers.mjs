// Shared identifier helpers for the code-generation scripts in this directory.
//
// Each generator validates a catalog of names and derives identifiers for more
// than one target platform. Keeping the casing rules, Swift keyword escaping,
// and collision checks in one place keeps the generated Swift, Kotlin, and Rust
// output consistent across generators.

export const SWIFT_KEYWORDS = new Set([
  'Any',
  'Self',
  'actor',
  'any',
  'as',
  'associatedtype',
  'async',
  'await',
  'borrowing',
  'break',
  'case',
  'catch',
  'class',
  'consuming',
  'continue',
  'default',
  'defer',
  'deinit',
  'distributed',
  'do',
  'each',
  'else',
  'enum',
  'extension',
  'fallthrough',
  'false',
  'fileprivate',
  'for',
  'func',
  'guard',
  'if',
  'import',
  'in',
  'init',
  'inout',
  'internal',
  'is',
  'isolated',
  'let',
  'macro',
  'nil',
  'nonisolated',
  'open',
  'operator',
  'package',
  'precedencegroup',
  'private',
  'protocol',
  'public',
  'repeat',
  'rethrows',
  'return',
  'self',
  'sending',
  'some',
  'static',
  'struct',
  'subscript',
  'super',
  'switch',
  'throw',
  'throws',
  'true',
  'try',
  'typealias',
  'var',
  'where',
  'while',
]);

export function toScreamingSnake(name) {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

export function toLowerCamel(name) {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

export function escapeSwiftIdentifier(name) {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/** Rejects missing, duplicate, malformed, or identifier-colliding catalog names. */
export function validateIdentifierCatalog(
  catalog,
  { source, noun, pattern, patternDescription, derivedIdentifiers }
) {
  if (!Array.isArray(catalog)) {
    throw new Error(`${source}: expected an array of ${noun} names`);
  }
  if (catalog.length === 0) {
    throw new Error(`${source}: expected at least one ${noun} name`);
  }
  const seen = new Set();
  const targets = Object.fromEntries(
    Object.entries(derivedIdentifiers).map(([target, derive]) => [
      target,
      { derive, names: new Map() },
    ])
  );
  for (const [index, name] of catalog.entries()) {
    if (typeof name !== 'string' || !pattern.test(name)) {
      throw new Error(
        `${source}: entry ${index} must be a ${patternDescription}, received ${JSON.stringify(name)}`
      );
    }
    if (seen.has(name)) {
      throw new Error(`${source}: duplicate ${noun} name ${JSON.stringify(name)}`);
    }
    seen.add(name);
    for (const [target, { derive, names }] of Object.entries(targets)) {
      const identifier = derive(name);
      const existing = names.get(identifier);
      if (existing !== undefined) {
        throw new Error(
          `${source}: ${noun} names ${JSON.stringify(existing)} and ${JSON.stringify(name)} both derive the ${target} identifier ${JSON.stringify(identifier)}`
        );
      }
      names.set(identifier, name);
    }
  }
  return catalog;
}
