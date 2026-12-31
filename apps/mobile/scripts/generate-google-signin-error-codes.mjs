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

/** The single canonical ordered list of Google Sign-In wire error codes. */
export const CATALOG_JSON_PATH = join(moduleDir, 'google-signin-error-codes.json');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'GoogleSignInErrorCodes.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'GoogleSignInErrorCodes.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'google-signin-error-codes.ts');
export const SWIFT_MODULE_PATH = join(iosDir, 'KiloGoogleSignInModule.swift');
export const KOTLIN_MODULE_PATH = join(androidDir, 'KiloGoogleSignInModule.kt');
export const TYPESCRIPT_CLIENT_PATH = join(
  mobileDir,
  'src',
  'lib',
  'auth',
  'google-signin-client.ts'
);

const WIRE_CODE_PREFIX = 'ERR_GOOGLE_SIGN_IN_';
const WIRE_CODE_PATTERN = /^ERR_GOOGLE_SIGN_IN_[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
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
  /import\s*\{[^}]*\bGOOGLE_SIGN_IN_ERROR_CODES\b[^}]*\}\s*from\s*['"][^'"]*modules\/kilo-google-signin\/src\/google-signin-error-codes['"]/;

function displayPath(path) {
  return relative(mobileDir, path);
}

function wireCodeSuffix(code) {
  return code.slice(WIRE_CODE_PREFIX.length);
}

function toScreamingSnake(code) {
  return wireCodeSuffix(code);
}

function toLowerCamel(code) {
  const parts = wireCodeSuffix(code).toLowerCase().split('_');
  return parts
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('');
}

function escapeSwiftIdentifier(name) {
  return SWIFT_KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/** Rejects missing, duplicate, malformed, or identifier-colliding wire codes before anything reads them. */
export function validateGoogleSignInErrorCodes(catalog, source = displayPath(CATALOG_JSON_PATH)) {
  if (!Array.isArray(catalog)) {
    throw new Error(`${source}: expected an array of Google Sign-In error codes`);
  }
  if (catalog.length === 0) {
    throw new Error(`${source}: expected at least one Google Sign-In error code`);
  }
  const seen = new Set();
  const derivedIdentifiers = {
    Kotlin: {
      derive: toScreamingSnake,
      names: new Map(),
    },
    Swift: {
      derive: toLowerCamel,
      names: new Map(),
    },
    TypeScript: {
      derive: toLowerCamel,
      names: new Map(),
    },
  };
  for (const [index, code] of catalog.entries()) {
    if (typeof code !== 'string' || !WIRE_CODE_PATTERN.test(code)) {
      throw new Error(
        `${source}: entry ${index} must be an ERR_GOOGLE_SIGN_IN_<SCREAMING_SNAKE> code, received ${JSON.stringify(code)}`
      );
    }
    if (seen.has(code)) {
      throw new Error(`${source}: duplicate Google Sign-In error code ${JSON.stringify(code)}`);
    }
    seen.add(code);
    for (const [target, { derive, names }] of Object.entries(derivedIdentifiers)) {
      const identifier = derive(code);
      const existing = names.get(identifier);
      if (existing !== undefined) {
        throw new Error(
          `${source}: entries ${JSON.stringify(existing)} and ${JSON.stringify(code)} both derive the ${target} identifier ${JSON.stringify(identifier)}`
        );
      }
      names.set(identifier, code);
    }
  }
  return catalog;
}

export function readGoogleSignInErrorCodes() {
  const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
  return validateGoogleSignInErrorCodes(raw);
}

export function generateSwiftSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'enum GoogleSignInErrorCodes {',
    ...catalog.map(code => `  static let ${escapeSwiftIdentifier(toLowerCamel(code))} = "${code}"`),
    '}',
    '',
  ].join('\n');
}

export function generateKotlinSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'package expo.modules.kilogooglesignin',
    '',
    'internal object GoogleSignInErrorCodes {',
    ...catalog.map(code => `  const val ${toScreamingSnake(code)} = "${code}"`),
    '}',
    '',
  ].join('\n');
}

export function generateTypeScriptSource(catalog) {
  return [
    '// generated from google-signin-error-codes.json; do not edit by hand.',
    '',
    'export const GOOGLE_SIGN_IN_ERROR_CODES = {',
    ...catalog.map(code => `  ${toLowerCamel(code)}: '${code}',`),
    '} as const;',
    '',
    'export type GoogleSignInErrorCode =',
    '  (typeof GOOGLE_SIGN_IN_ERROR_CODES)[keyof typeof GOOGLE_SIGN_IN_ERROR_CODES];',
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

function checkNativeModuleSource(catalog, errors) {
  const kotlinSource = readSource(KOTLIN_MODULE_PATH, errors);
  if (kotlinSource !== null) {
    if (kotlinSource.includes(`"${WIRE_CODE_PREFIX}`)) {
      errors.push(
        `${displayPath(KOTLIN_MODULE_PATH)}: contains hardcoded ${WIRE_CODE_PREFIX} string literals`
      );
    }
  }
  const swiftSource = readSource(SWIFT_MODULE_PATH, errors);
  if (swiftSource !== null) {
    if (swiftSource.includes(`"${WIRE_CODE_PREFIX}`)) {
      errors.push(
        `${displayPath(SWIFT_MODULE_PATH)}: contains hardcoded ${WIRE_CODE_PREFIX} string literals`
      );
    }
  }
  if (kotlinSource === null || swiftSource === null) {
    return;
  }
  for (const code of catalog) {
    const kotlinReference = `GoogleSignInErrorCodes.${toScreamingSnake(code)}`;
    const swiftReference = `GoogleSignInErrorCodes.${escapeSwiftIdentifier(toLowerCamel(code))}`;
    if (!kotlinSource.includes(kotlinReference) && !swiftSource.includes(swiftReference)) {
      errors.push(
        `${displayPath(CATALOG_JSON_PATH)}: ${code} is not referenced by the Kotlin or Swift module sources`
      );
    }
  }
}

function checkTypeScriptClientSource(catalog, errors) {
  const source = readSource(TYPESCRIPT_CLIENT_PATH, errors);
  if (source === null) {
    return;
  }
  if (!TYPESCRIPT_IMPORT_PATTERN.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_CLIENT_PATH)}: must import GOOGLE_SIGN_IN_ERROR_CODES from ../../../modules/kilo-google-signin/src/google-signin-error-codes`
    );
  }
  if (source.includes(`'${WIRE_CODE_PREFIX}`) || source.includes(`"${WIRE_CODE_PREFIX}`)) {
    errors.push(
      `${displayPath(TYPESCRIPT_CLIENT_PATH)}: contains hardcoded ${WIRE_CODE_PREFIX} string literals`
    );
  }
  for (const code of catalog) {
    if (source.includes(`'${code}'`) || source.includes(`"${code}"`)) {
      errors.push(`${displayPath(TYPESCRIPT_CLIENT_PATH)}: contains hardcoded "${code}"`);
    }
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
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog), errors);
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog), errors);
  checkNativeModuleSource(catalog, errors);
  checkTypeScriptClientSource(catalog, errors);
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
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog));
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog));
    console.log(
      `Wrote ${displayPath(SWIFT_OUTPUT_PATH)}, ${displayPath(KOTLIN_OUTPUT_PATH)} and ${displayPath(TYPESCRIPT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
