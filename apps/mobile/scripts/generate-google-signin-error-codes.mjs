import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-google-signin');
const iosDir = join(moduleDir, 'ios');
const androidDir = join(
  moduleDir,
  'android',
  'src',
  'main',
  'java',
  'expo',
  'modules',
  'kilogooglesignin'
);
const typescriptDir = join(moduleDir, 'src');
const authDir = join(mobileDir, 'src', 'lib', 'auth');

/** The single canonical ordered list of Google Sign-In error category names. */
export const CATALOG_JSON_PATH = join(moduleDir, 'google-signin-error-codes.json');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'GoogleSignInErrorCodes.kt');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'GoogleSignInErrorCodes.swift');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'google-signin-error-codes.ts');
export const KOTLIN_MODULE_PATH = join(androidDir, 'KiloGoogleSignInModule.kt');
export const SWIFT_MODULE_PATH = join(iosDir, 'KiloGoogleSignInModule.swift');
export const TYPESCRIPT_CLIENT_PATH = join(authDir, 'google-signin-client.ts');

const ERROR_CODE_PREFIX = 'ERR_GOOGLE_SIGN_IN_';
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
  /import\s*\{[^}]*\bGOOGLE_SIGN_IN_ERROR_CODES\b[^}]*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/modules\/kilo-google-signin\/src\/google-signin-error-codes['"]/;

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

function toWireErrorCode(name) {
  return `${ERROR_CODE_PREFIX}${toScreamingSnake(name)}`;
}

function escapeSwiftIdentifier(name) {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/** Rejects missing, duplicate, malformed, or identifier-colliding category names before anything reads them. */
export function validateGoogleSignInErrorCodes(catalog, source = displayPath(CATALOG_JSON_PATH)) {
  if (!Array.isArray(catalog)) {
    throw new Error(`${source}: expected an array of category names`);
  }
  if (catalog.length === 0) {
    throw new Error(`${source}: expected at least one category name`);
  }
  const seen = new Set();
  const derivedIdentifiers = {
    SCREAMING_SNAKE: {
      derive: toScreamingSnake,
      names: new Map(),
    },
    lowerCamel: {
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

export function readGoogleSignInErrorCodes() {
  const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
  return validateGoogleSignInErrorCodes(raw);
}

export function generateKotlinSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'package expo.modules.kilogooglesignin',
    '',
    'internal object GoogleSignInErrorCodes {',
    ...catalog.map(name => `  const val ${toScreamingSnake(name)} = "${toWireErrorCode(name)}"`),
    '}',
    '',
  ].join('\n');
}

export function generateSwiftSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'enum GoogleSignInErrorCodes {',
    ...catalog.map(
      name =>
        `  static let ${escapeSwiftIdentifier(toLowerCamel(name))} = "${toWireErrorCode(name)}"`
    ),
    '}',
    '',
  ].join('\n');
}

export function generateTypeScriptSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'export const GOOGLE_SIGN_IN_ERROR_CODES = {',
    ...catalog.map(name => `  ${toScreamingSnake(name)}: '${toWireErrorCode(name)}',`),
    '} as const;',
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

function checkNativeModuleSource(path, generatedObject, errors) {
  const source = readSource(path, errors);
  if (source === null) {
    return;
  }
  if (!source.includes(`${generatedObject}.`)) {
    errors.push(
      `${displayPath(path)}: must reference generated ${generatedObject} constants instead of hardcoded error codes`
    );
  }
  if (source.includes(ERROR_CODE_PREFIX)) {
    errors.push(`${displayPath(path)}: contains hardcoded ${ERROR_CODE_PREFIX}* literal`);
  }
}

function checkTypeScriptClientSource(errors) {
  const source = readSource(TYPESCRIPT_CLIENT_PATH, errors);
  if (source === null) {
    return;
  }
  if (!TYPESCRIPT_IMPORT_PATTERN.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_CLIENT_PATH)}: must import GOOGLE_SIGN_IN_ERROR_CODES from ../../../modules/kilo-google-signin/src/google-signin-error-codes`
    );
  }
  if (!source.includes('GOOGLE_SIGN_IN_ERROR_CODES.')) {
    errors.push(
      `${displayPath(TYPESCRIPT_CLIENT_PATH)}: must reference generated GOOGLE_SIGN_IN_ERROR_CODES constants`
    );
  }
  if (source.includes(ERROR_CODE_PREFIX)) {
    errors.push(
      `${displayPath(TYPESCRIPT_CLIENT_PATH)}: contains hardcoded ${ERROR_CODE_PREFIX}* literal`
    );
  }
}

/** Returns every drift between the canonical catalog and its generated consumers. */
export function checkGoogleSignInErrorCodes() {
  let catalog;
  try {
    catalog = readGoogleSignInErrorCodes();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog), errors);
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog), errors);
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog), errors);
  checkNativeModuleSource(KOTLIN_MODULE_PATH, 'GoogleSignInErrorCodes', errors);
  checkNativeModuleSource(SWIFT_MODULE_PATH, 'GoogleSignInErrorCodes', errors);
  checkTypeScriptClientSource(errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkGoogleSignInErrorCodes();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error(
          'Google Sign-In error codes drifted. Run "node scripts/generate-google-signin-error-codes.mjs".'
        );
        process.exit(1);
      }
      console.log('Google Sign-In error codes in sync with google-signin-error-codes.json');
      process.exit(0);
    }

    const catalog = readGoogleSignInErrorCodes();
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog));
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog));
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog));
    console.log(
      `Wrote ${displayPath(KOTLIN_OUTPUT_PATH)}, ${displayPath(SWIFT_OUTPUT_PATH)} and ${displayPath(TYPESCRIPT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
