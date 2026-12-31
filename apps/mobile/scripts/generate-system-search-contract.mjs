import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-system-search');
const iosDir = join(moduleDir, 'ios');
const androidDir = join(
  moduleDir,
  'android',
  'src',
  'main',
  'java',
  'expo',
  'modules',
  'kilosystemsearch'
);
const typescriptDir = join(moduleDir, 'src');

/** The single canonical system-search timeout and error contract. */
export const CONTRACT_JSON_PATH = join(moduleDir, 'system-search-contract.json');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'SystemSearchContract.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'SystemSearchContract.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'system-search-contract.ts');
export const KOTLIN_CONSUMER_PATH = join(androidDir, 'KiloSystemSearchModule.kt');
export const SWIFT_CONSUMER_PATH = join(iosDir, 'KiloSystemSearchModule.swift');
export const TELEMETRY_CONSUMER_PATH = join(mobileDir, 'src', 'lib', 'system-search-telemetry.ts');

const CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const ERROR_KEYS = ['timeout', 'unresolved'];
const CONSUMER_PATHS = [KOTLIN_CONSUMER_PATH, SWIFT_CONSUMER_PATH, TELEMETRY_CONSUMER_PATH];

function displayPath(path) {
  return relative(mobileDir, path);
}

function swiftQuoted(value) {
  let out = '"';
  for (const ch of value) {
    const codePoint = ch.codePointAt(0);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (ch === '\0') {
      out += '\\0';
    } else if (codePoint < 0x20 || codePoint === 0x7f) {
      out += `\\u{${codePoint.toString(16).toUpperCase()}}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

function kotlinQuoted(value) {
  let out = '"';
  for (const ch of value) {
    const codePoint = ch.codePointAt(0);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === '$') {
      out += '\\$';
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (ch === '\b') {
      out += '\\b';
    } else if (codePoint < 0x20 || codePoint === 0x7f) {
      out += `\\u${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return `${out}"`;
}

function singleQuoted(value) {
  let out = "'";
  for (const ch of value) {
    const codePoint = ch.codePointAt(0);
    if (ch === '\\') {
      out += '\\\\';
    } else if (ch === "'") {
      out += "\\'";
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\r') {
      out += '\\r';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (ch === '\b') {
      out += '\\b';
    } else if (ch === '\f') {
      out += '\\f';
    } else if (
      codePoint < 0x20 ||
      codePoint === 0x7f ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      out += `\\u${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return `${out}'`;
}

/** Rejects malformed or contradictory timeout/error entries before anything reads them. */
export function validateSystemSearchContract(contract, source = displayPath(CONTRACT_JSON_PATH)) {
  if (contract === null || typeof contract !== 'object' || Array.isArray(contract)) {
    throw new Error(`${source}: expected a JSON object`);
  }
  const { timeoutSeconds, errors } = contract;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error(`${source}: timeoutSeconds must be a positive integer`);
  }
  if (errors === null || typeof errors !== 'object' || Array.isArray(errors)) {
    throw new Error(`${source}: errors must be a JSON object`);
  }
  const keys = Object.keys(errors);
  if (keys.length !== ERROR_KEYS.length || ERROR_KEYS.some(key => !keys.includes(key))) {
    throw new Error(`${source}: errors must contain exactly ${ERROR_KEYS.join(', ')}`);
  }
  const seenCodes = new Set();
  for (const key of ERROR_KEYS) {
    const entry = errors[key];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${source}: errors.${key} must be a JSON object`);
    }
    if (typeof entry.code !== 'string' || !CODE_PATTERN.test(entry.code)) {
      throw new Error(`${source}: errors.${key}.code must be an uppercase identifier`);
    }
    if (typeof entry.message !== 'string' || entry.message.length === 0) {
      throw new Error(`${source}: errors.${key}.message must be a non-empty string`);
    }
    if (seenCodes.has(entry.code)) {
      throw new Error(`${source}: duplicate error code ${JSON.stringify(entry.code)}`);
    }
    seenCodes.add(entry.code);
  }
  return contract;
}

export function readSystemSearchContract() {
  const raw = JSON.parse(readFileSync(CONTRACT_JSON_PATH, 'utf8'));
  return validateSystemSearchContract(raw);
}

export function generateSwiftSource(contract) {
  const { timeoutSeconds, errors } = contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    'enum SystemSearchContract {',
    `  static let timeoutSeconds: Int = ${timeoutSeconds}`,
    `  static let timeoutCode = ${swiftQuoted(errors.timeout.code)}`,
    `  static let timeoutMessage = ${swiftQuoted(errors.timeout.message)}`,
    `  static let unresolvedCode = ${swiftQuoted(errors.unresolved.code)}`,
    `  static let unresolvedMessage = ${swiftQuoted(errors.unresolved.message)}`,
    '}',
    '',
  ].join('\n');
}

export function generateKotlinSource(contract) {
  const { timeoutSeconds, errors } = contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    'package expo.modules.kilosystemsearch',
    '',
    'internal object SystemSearchContract {',
    `  const val TIMEOUT_SECONDS = ${timeoutSeconds}L`,
    `  const val TIMEOUT_CODE = ${kotlinQuoted(errors.timeout.code)}`,
    `  const val TIMEOUT_MESSAGE = ${kotlinQuoted(errors.timeout.message)}`,
    `  const val UNRESOLVED_CODE = ${kotlinQuoted(errors.unresolved.code)}`,
    `  const val UNRESOLVED_MESSAGE = ${kotlinQuoted(errors.unresolved.message)}`,
    '}',
    '',
  ].join('\n');
}

export function generateTypeScriptSource(contract) {
  const { timeoutSeconds, errors } = contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    'export const SYSTEM_SEARCH_CONTRACT = {',
    `  timeoutSeconds: ${timeoutSeconds},`,
    '  errors: {',
    '    timeout: {',
    `      code: ${singleQuoted(errors.timeout.code)},`,
    `      message: ${singleQuoted(errors.timeout.message)},`,
    '    },',
    '    unresolved: {',
    `      code: ${singleQuoted(errors.unresolved.code)},`,
    `      message: ${singleQuoted(errors.unresolved.message)},`,
    '    },',
    '  },',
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
    errors.push(`${displayPath(path)}: drifted from ${displayPath(CONTRACT_JSON_PATH)}`);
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

function checkConsumerSources(contract, errors) {
  const literals = [
    contract.errors.timeout.code,
    contract.errors.timeout.message,
    contract.errors.unresolved.code,
    contract.errors.unresolved.message,
  ];
  for (const path of CONSUMER_PATHS) {
    const source = readSource(path, errors);
    if (source === null) {
      continue;
    }
    for (const literal of literals) {
      if (source.includes(`"${literal}"`) || source.includes(`'${literal}'`)) {
        errors.push(
          `${displayPath(path)}: contains hardcoded contract literal ${JSON.stringify(literal)}`
        );
      }
    }
  }

  for (const path of [KOTLIN_CONSUMER_PATH, SWIFT_CONSUMER_PATH]) {
    const source = readSource(path, errors);
    if (source === null) {
      continue;
    }
    if (
      /\.seconds\(\s*\d+\s*\)/.test(source) ||
      /await\(\s*\d+L?[\s,]/.test(source) ||
      /get\(\s*\d+L?\s*,/.test(source) ||
      /TIMEOUT_SECONDS\s*=\s*\d+L?\b/.test(source)
    ) {
      errors.push(`${displayPath(path)}: contains hardcoded timeout duration`);
    }
  }
}

/** Returns every drift between the canonical contract and its generated/handwritten consumers. */
export function checkSystemSearchContract() {
  let contract;
  try {
    contract = readSystemSearchContract();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(contract), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract), errors);
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract), errors);
  checkConsumerSources(contract, errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkSystemSearchContract();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error(
          'System search contract drifted. Run "node scripts/generate-system-search-contract.mjs".'
        );
        process.exit(1);
      }
      console.log('System search contract in sync with system-search-contract.json');
      process.exit(0);
    }

    const contract = readSystemSearchContract();
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(contract));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract));
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract));
    console.log(
      `Wrote ${displayPath(SWIFT_OUTPUT_PATH)}, ${displayPath(KOTLIN_OUTPUT_PATH)} ` +
        `and ${displayPath(TYPESCRIPT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
