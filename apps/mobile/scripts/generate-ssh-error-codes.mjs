import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-ssh');
const rustDir = join(moduleDir, 'rust', 'ssh-core', 'src');
const iosDir = join(moduleDir, 'ios');
const androidDir = join(
  moduleDir,
  'android',
  'src',
  'main',
  'java',
  'ai',
  'kilo',
  'reactnativessh'
);
const typescriptDir = join(moduleDir, 'src');

/** The single canonical ordered list of SSH error category names. */
export const CATALOG_JSON_PATH = join(moduleDir, 'ssh-error-codes.json');
export const RUST_OUTPUT_PATH = join(rustDir, 'error_codes.rs');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'SshErrorCodes.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'SshErrorCodes.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'ssh-error-codes.ts');
export const RUST_ERROR_PATH = join(rustDir, 'error.rs');
export const SWIFT_ERROR_PATH = join(iosDir, 'SshErrors.swift');
export const SWIFT_MODULE_PATH = join(iosDir, 'ReactNativeSshModule.swift');
export const KOTLIN_ERROR_PATH = join(androidDir, 'SshErrors.kt');
export const TYPESCRIPT_TYPES_PATH = join(typescriptDir, 'ReactNativeSsh.types.ts');

const CATEGORY_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
const SWIFT_KEYWORDS = new Set([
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
const TYPESCRIPT_IMPORT_PATTERN =
  /import\s*\{[^}]*\bSSH_ERROR_CODES\b[^}]*\}\s*from\s*['"]\.\/ssh-error-codes['"]/;

function displayPath(path) {
  return relative(mobileDir, path);
}

function toScreamingSnake(name) {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

function toLowerCamel(name) {
  return name.charAt(0).toLowerCase() + name.slice(1);
}

function escapeSwiftIdentifier(name) {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/** Rejects missing, duplicate, malformed, or identifier-colliding category names before anything reads them. */
export function validateSshErrorCodes(catalog, source = displayPath(CATALOG_JSON_PATH)) {
  if (!Array.isArray(catalog)) {
    throw new Error(`${source}: expected an array of category names`);
  }
  if (catalog.length === 0) {
    throw new Error(`${source}: expected at least one category name`);
  }
  const seen = new Set();
  const derivedIdentifiers = {
    Rust: {
      derive: toScreamingSnake,
      names: new Map(),
    },
    Kotlin: {
      derive: toScreamingSnake,
      names: new Map(),
    },
    Swift: {
      derive: toLowerCamel,
      names: new Map(),
    },
  };
  for (const [index, name] of catalog.entries()) {
    if (typeof name !== 'string' || !CATEGORY_PATTERN.test(name)) {
      throw new Error(
        `${source}: entry ${index} must be a PascalCase category name, received ${JSON.stringify(name)}`
      );
    }
    if (seen.has(name)) {
      throw new Error(`${source}: duplicate category name ${JSON.stringify(name)}`);
    }
    seen.add(name);
    for (const [target, { derive, names }] of Object.entries(derivedIdentifiers)) {
      const identifier = derive(name);
      const existing = names.get(identifier);
      if (existing !== undefined) {
        throw new Error(
          `${source}: category names ${JSON.stringify(existing)} and ${JSON.stringify(name)} both derive the ${target} identifier ${JSON.stringify(identifier)}`
        );
      }
      names.set(identifier, name);
    }
  }
  return catalog;
}

export function readSshErrorCodes() {
  const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
  return validateSshErrorCodes(raw);
}

export function generateRustSource(catalog) {
  return [
    '// generated from ssh-error-codes.json; do not edit by hand.',
    '',
    ...catalog.map(name => `pub(crate) const ${toScreamingSnake(name)}: &str = "${name}";`),
    '',
  ].join('\n');
}

export function generateSwiftSource(catalog) {
  return [
    '// generated from ssh-error-codes.json; do not edit by hand.',
    '',
    'enum SshErrorCodes {',
    ...catalog.map(name => `  static let ${escapeSwiftIdentifier(toLowerCamel(name))} = "${name}"`),
    '}',
    '',
  ].join('\n');
}

export function generateKotlinSource(catalog) {
  return [
    '// generated from ssh-error-codes.json; do not edit by hand.',
    '',
    'package ai.kilo.reactnativessh',
    '',
    'internal object SshErrorCodes {',
    ...catalog.map(name => `  const val ${toScreamingSnake(name)} = "${name}"`),
    '}',
    '',
  ].join('\n');
}

export function generateTypeScriptSource(catalog) {
  return [
    '// generated from ssh-error-codes.json; do not edit by hand.',
    '',
    'export const SSH_ERROR_CODES = [',
    ...catalog.map(name => `  '${name}',`),
    '] as const;',
    '',
  ].join('\n');
}

function checkFileMatches(path, expected, errors) {
  let actual;
  try {
    actual = readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing generated file`);
    return;
  }
  if (actual !== expected) {
    errors.push(`${displayPath(path)}: drifted from ${displayPath(CATALOG_JSON_PATH)}`);
  }
}

function readSource(path, errors) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    errors.push(`${displayPath(path)}: missing source file`);
    return null;
  }
}

function checkRustErrorSource(catalog, errors) {
  const source = readSource(RUST_ERROR_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('pub fn category(&self)');
  const end = start >= 0 ? source.indexOf('\n    }', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(RUST_ERROR_PATH)}: missing SshError::category`);
    return;
  }
  const body = source.slice(start, end);
  const mappings = [...body.matchAll(/Self::(\w+)[^=]*=>\s*([\w:]+)/g)].map(match => [
    match[1] ?? '',
    match[2] ?? '',
  ]);
  const expected = catalog.map(name => [name, `crate::error_codes::${toScreamingSnake(name)}`]);
  if (JSON.stringify(mappings) !== JSON.stringify(expected)) {
    errors.push(
      `${displayPath(RUST_ERROR_PATH)}: SshError::category must reference generated error_codes constants`
    );
  }
  for (const category of catalog) {
    if (body.includes(`"${category}"`)) {
      errors.push(
        `${displayPath(RUST_ERROR_PATH)}: SshError::category contains hardcoded "${category}"`
      );
    }
  }
  for (const [name, pattern, closing] of [
    ['SshError::retryable', 'pub fn retryable(&self)', '\n    }'],
    ['category_is_retryable', 'pub fn category_is_retryable(', '\n}'],
  ]) {
    const functionStart = source.indexOf(pattern);
    const functionEnd = functionStart >= 0 ? source.indexOf(closing, functionStart) : -1;
    if (functionStart < 0 || functionEnd < 0) {
      errors.push(`${displayPath(RUST_ERROR_PATH)}: missing ${name}`);
      continue;
    }
    const functionBody = source.slice(functionStart, functionEnd);
    for (const category of catalog) {
      if (functionBody.includes(`"${category}"`)) {
        errors.push(`${displayPath(RUST_ERROR_PATH)}: ${name} contains hardcoded "${category}"`);
      }
    }
  }
}

function checkSwiftErrorSource(catalog, errors) {
  const source = readSource(SWIFT_ERROR_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('var category: String {');
  const end = start >= 0 ? source.indexOf('\n  }', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(SWIFT_ERROR_PATH)}: missing SshError.category`);
    return;
  }
  const body = source.slice(start, end);
  const mappings = [...body.matchAll(/case \.(\w+):\s*\n\s*return SshErrorCodes\.(`?\w+`?)/g)].map(
    match => [match[1] ?? '', match[2] ?? '']
  );
  const expected = catalog.map(name => [name, escapeSwiftIdentifier(toLowerCamel(name))]);
  if (JSON.stringify(mappings) !== JSON.stringify(expected)) {
    errors.push(
      `${displayPath(SWIFT_ERROR_PATH)}: SshError.category must reference generated SshErrorCodes constants`
    );
  }
  for (const category of catalog) {
    if (body.includes(`"${category}"`)) {
      errors.push(
        `${displayPath(SWIFT_ERROR_PATH)}: SshError.category contains hardcoded "${category}"`
      );
    }
  }
}

function checkSwiftModuleSource(catalog, errors) {
  const source = readSource(SWIFT_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('private func channelClosed(');
  const end = start >= 0 ? source.indexOf('\n}', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(SWIFT_MODULE_PATH)}: missing channelClosed helper`);
    return;
  }
  const body = source.slice(start, end);
  if (!/SshError\.ChannelClosed\(message:[^\n]*\)\.codedException/.test(body)) {
    errors.push(
      `${displayPath(SWIFT_MODULE_PATH)}: channelClosed must derive its error from SshError.ChannelClosed`
    );
  }
  for (const category of catalog) {
    if (body.includes(`"${category}"`)) {
      errors.push(
        `${displayPath(SWIFT_MODULE_PATH)}: channelClosed contains hardcoded "${category}"`
      );
    }
  }
}

function checkKotlinErrorSource(catalog, errors) {
  const source = readSource(KOTLIN_ERROR_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('private fun SshException.code(): String = when (this) {');
  const end = start >= 0 ? source.indexOf('\n}', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(KOTLIN_ERROR_PATH)}: missing SshException.code`);
    return;
  }
  const body = source.slice(start, end);
  const mappings = [...body.matchAll(/is SshException\.(\w+)\s*->\s*SshErrorCodes\.(\w+)/g)].map(
    match => [match[1] ?? '', match[2] ?? '']
  );
  const expected = catalog.map(name => [name, toScreamingSnake(name)]);
  if (JSON.stringify(mappings) !== JSON.stringify(expected)) {
    errors.push(
      `${displayPath(KOTLIN_ERROR_PATH)}: SshException.code must reference generated SshErrorCodes constants`
    );
  }
  for (const category of catalog) {
    if (body.includes(`"${category}"`)) {
      errors.push(
        `${displayPath(KOTLIN_ERROR_PATH)}: SshException.code contains hardcoded "${category}"`
      );
    }
  }
}

function checkTypeScriptTypesSource(catalog, errors) {
  const source = readSource(TYPESCRIPT_TYPES_PATH, errors);
  if (source === null) {
    return;
  }
  if (!TYPESCRIPT_IMPORT_PATTERN.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: must import SSH_ERROR_CODES from ./ssh-error-codes`
    );
  }
  if (/export const SSH_ERROR_CODES\s*=/.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: must re-export generated SSH_ERROR_CODES instead of defining it`
    );
  }
  const start = source.indexOf('SSH_ERROR_CODES');
  if (start >= 0) {
    for (const category of catalog) {
      if (source.includes(`'${category}'`) || source.includes(`"${category}"`)) {
        errors.push(
          `${displayPath(TYPESCRIPT_TYPES_PATH)}: contains hardcoded category "${category}"`
        );
        break;
      }
    }
  }
}

/** Returns every drift between the canonical catalog and its generated consumers. */
export function checkSshErrorCodes() {
  let catalog;
  try {
    catalog = readSshErrorCodes();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(RUST_OUTPUT_PATH, generateRustSource(catalog), errors);
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog), errors);
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog), errors);
  checkRustErrorSource(catalog, errors);
  checkSwiftErrorSource(catalog, errors);
  checkSwiftModuleSource(catalog, errors);
  checkKotlinErrorSource(catalog, errors);
  checkTypeScriptTypesSource(catalog, errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkSshErrorCodes();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error('SSH error codes drifted. Run "node scripts/generate-ssh-error-codes.mjs".');
        process.exit(1);
      }
      console.log('SSH error codes in sync with ssh-error-codes.json');
      process.exit(0);
    }

    const catalog = readSshErrorCodes();
    writeFileSync(RUST_OUTPUT_PATH, generateRustSource(catalog));
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog));
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog));
    console.log(
      `Wrote ${displayPath(RUST_OUTPUT_PATH)}, ${displayPath(SWIFT_OUTPUT_PATH)}, ${displayPath(KOTLIN_OUTPUT_PATH)} and ${displayPath(TYPESCRIPT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
