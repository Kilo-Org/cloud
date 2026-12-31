import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'kilo-ssh');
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

/** The single canonical ordered list of SSH bridge event names. */
export const CATALOG_JSON_PATH = join(moduleDir, 'ssh-events.json');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'SshEventNames.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'SshEventNames.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'ssh-event-names.ts');
export const SWIFT_MODULE_PATH = join(iosDir, 'ReactNativeSshModule.swift');
export const SWIFT_SINKS_PATH = join(iosDir, 'SshEventSinks.swift');
export const KOTLIN_MODULE_PATH = join(androidDir, 'ReactNativeSshModule.kt');
export const TYPESCRIPT_TYPES_PATH = join(typescriptDir, 'ReactNativeSsh.types.ts');

const EVENT_PATTERN = /^on[A-Z][A-Za-z0-9]*$/;
const TYPESCRIPT_IMPORT_PATTERN =
  /import\s*\{[^}]*\bSSH_EVENT_NAMES\b[^}]*\}\s*from\s*['"]\.\/ssh-event-names['"]/;

function displayPath(path) {
  return relative(mobileDir, path);
}

function toScreamingSnake(name) {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toUpperCase();
}

function kotlinConstantName(name) {
  return `EVENT_${toScreamingSnake(name.slice(2))}`;
}

/** Rejects missing, duplicate, malformed, or identifier-colliding event names before anything reads them. */
export function validateSshEvents(catalog, source = displayPath(CATALOG_JSON_PATH)) {
  if (!Array.isArray(catalog)) {
    throw new Error(`${source}: expected an array of event names`);
  }
  if (catalog.length === 0) {
    throw new Error(`${source}: expected at least one event name`);
  }
  const seen = new Set();
  const kotlinIdentifiers = new Map();
  for (const [index, name] of catalog.entries()) {
    if (typeof name !== 'string' || !EVENT_PATTERN.test(name)) {
      throw new Error(
        `${source}: entry ${index} must be an on-prefixed lowerCamelCase event name, received ${JSON.stringify(name)}`
      );
    }
    if (seen.has(name)) {
      throw new Error(`${source}: duplicate event name ${JSON.stringify(name)}`);
    }
    seen.add(name);
    const identifier = kotlinConstantName(name);
    const existing = kotlinIdentifiers.get(identifier);
    if (existing !== undefined) {
      throw new Error(
        `${source}: event names ${JSON.stringify(existing)} and ${JSON.stringify(name)} both derive the Kotlin identifier ${JSON.stringify(identifier)}`
      );
    }
    kotlinIdentifiers.set(identifier, name);
  }
  return catalog;
}

export function readSshEvents() {
  const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
  return validateSshEvents(raw);
}

export function generateSwiftSource(catalog) {
  return [
    '// generated from ssh-events.json; do not edit by hand.',
    '',
    'enum SshEventNames {',
    ...catalog.map(name => `  static let ${name} = "${name}"`),
    '}',
    '',
  ].join('\n');
}

export function generateKotlinSource(catalog) {
  return [
    '// generated from ssh-events.json; do not edit by hand.',
    '',
    'package ai.kilo.reactnativessh',
    '',
    ...catalog.map(name => `internal const val ${kotlinConstantName(name)} = "${name}"`),
    '',
  ].join('\n');
}

export function generateTypeScriptSource(catalog) {
  return [
    '// generated from ssh-events.json; do not edit by hand.',
    '',
    'export const SSH_EVENT_NAMES = [',
    ...catalog.map(name => `  '${name}',`),
    '] as const;',
    '',
    'export type SshEventName = (typeof SSH_EVENT_NAMES)[number];',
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

function checkHardcodedEventNames(catalog, source, path, errors) {
  for (const name of catalog) {
    if (source.includes(`"${name}"`) || source.includes(`'${name}'`)) {
      errors.push(`${displayPath(path)}: contains hardcoded event name ${JSON.stringify(name)}`);
    }
  }
}

function checkSwiftModuleSource(catalog, errors) {
  const source = readSource(SWIFT_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('Events(');
  const end = start >= 0 ? source.indexOf('\n    )', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(SWIFT_MODULE_PATH)}: missing Events(...) declaration`);
  } else {
    const body = source.slice(start, end);
    const references = [...body.matchAll(/SshEventNames\.(\w+)/g)].map(match => match[1] ?? '');
    const expected = catalog;
    if (JSON.stringify(references) !== JSON.stringify(expected)) {
      errors.push(
        `${displayPath(SWIFT_MODULE_PATH)}: Events(...) must reference generated SshEventNames constants in order`
      );
    }
  }
  for (const match of source.matchAll(/sendEvent\(\s*([^,\n]+)/g)) {
    const argument = match[1]?.trim() ?? '';
    if (!/^(?:SshEventNames\.\w+|[A-Za-z_]\w*)$/.test(argument)) {
      errors.push(
        `${displayPath(SWIFT_MODULE_PATH)}: sendEvent must use a generated SshEventNames constant, received ${JSON.stringify(argument)}`
      );
    }
  }
  checkHardcodedEventNames(catalog, source, SWIFT_MODULE_PATH, errors);
}

function checkSwiftSinksSource(catalog, errors) {
  const source = readSource(SWIFT_SINKS_PATH, errors);
  if (source === null) {
    return;
  }
  for (const match of source.matchAll(/\bemit\(\s*([^,\n]+)/g)) {
    const argument = match[1]?.trim() ?? '';
    if (!/^SshEventNames\.\w+$/.test(argument)) {
      errors.push(
        `${displayPath(SWIFT_SINKS_PATH)}: emit must use a generated SshEventNames constant, received ${JSON.stringify(argument)}`
      );
    }
  }
  checkHardcodedEventNames(catalog, source, SWIFT_SINKS_PATH, errors);
}

function listKotlinSources(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listKotlinSources(path));
    } else if (entry.isFile() && entry.name.endsWith('.kt') && path !== KOTLIN_OUTPUT_PATH) {
      files.push(path);
    }
  }
  return files;
}

function checkKotlinEmitterArguments(source, path, errors, { checkEmit = true } = {}) {
  const pattern = checkEmit
    ? /(?<!fun\s+)(?<!\bFlow\.)\b(sendEvent|emit)\(\s*([^,\n)]+)/g
    : /(?<!fun\s+)\b(sendEvent)\(\s*([^,\n)]+)/g;
  for (const match of source.matchAll(pattern)) {
    const method = match[1] ?? 'emit';
    const argument = match[2]?.trim() ?? '';
    if (!/^(?:EVENT_[A-Z0-9_]+|[A-Za-z_]\w*)$/.test(argument)) {
      errors.push(
        `${displayPath(path)}: ${method} must use a generated EVENT_* constant, received ${JSON.stringify(argument)}`
      );
    }
  }
}

function checkKotlinSources(catalog, errors) {
  let files;
  try {
    files = listKotlinSources(androidDir);
  } catch {
    errors.push(`${displayPath(androidDir)}: missing Android source directory`);
    return;
  }
  const sources = new Map();
  for (const path of files) {
    const source = readSource(path, errors);
    if (source === null) {
      continue;
    }
    sources.set(path, source);
    if (/\bconst\s+val\s+EVENT_[A-Z0-9_]+\s*(?::\s*[\w.]+\s*)?=/.test(source)) {
      errors.push(`${displayPath(path)}: must not declare handwritten EVENT_* constants`);
    }
    checkHardcodedEventNames(catalog, source, path, errors);
    // Terminal views emit their own view-event names outside the SSH bridge catalog.
    const isTerminalSource = relative(androidDir, path).startsWith(`terminal${sep}`);
    checkKotlinEmitterArguments(source, path, errors, { checkEmit: !isTerminalSource });
  }
  const moduleSource = sources.get(KOTLIN_MODULE_PATH);
  if (moduleSource === undefined) {
    errors.push(`${displayPath(KOTLIN_MODULE_PATH)}: missing source file`);
    return;
  }
  const start = moduleSource.indexOf('Events(');
  const end = start >= 0 ? moduleSource.indexOf('\n    )', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(KOTLIN_MODULE_PATH)}: missing Events(...) declaration`);
  } else {
    const body = moduleSource.slice(start, end);
    const references = [...body.matchAll(/EVENT_[A-Z0-9_]+/g)].map(match => match[0]);
    const expected = catalog.map(kotlinConstantName);
    if (JSON.stringify(references) !== JSON.stringify(expected)) {
      errors.push(
        `${displayPath(KOTLIN_MODULE_PATH)}: Events(...) must reference generated EVENT_* constants in order`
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
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: must import SSH_EVENT_NAMES from ./ssh-event-names`
    );
  }
  if (/export const SSH_EVENT_NAMES\s*=/.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: must re-export generated SSH_EVENT_NAMES instead of defining it`
    );
  }
  if (!/export\s*\{[^}]*\bSSH_EVENT_NAMES\b[^}]*\}/.test(source)) {
    errors.push(`${displayPath(TYPESCRIPT_TYPES_PATH)}: must export SSH_EVENT_NAMES`);
  }
  if (!/export\s+type\s*\{[^}]*\bSshEventName\b[^}]*\}/.test(source)) {
    errors.push(`${displayPath(TYPESCRIPT_TYPES_PATH)}: must export SshEventName`);
  }
  const start = source.indexOf('export type SshEvents = {');
  const end = start >= 0 ? source.indexOf('\n};', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(TYPESCRIPT_TYPES_PATH)}: missing SshEvents type`);
    return;
  }
  const body = source.slice(start, end);
  const keys = [...body.matchAll(/^ {2}(\w+):/gm)].map(match => match[1] ?? '');
  if (JSON.stringify(keys) !== JSON.stringify(catalog)) {
    errors.push(
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: SshEvents keys must match ssh-events.json in order`
    );
  }
  checkHardcodedEventNames(catalog, source, TYPESCRIPT_TYPES_PATH, errors);
}

/** Returns every drift between the canonical catalog and its generated consumers. */
export function checkSshEvents() {
  let catalog;
  try {
    catalog = readSshEvents();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog), errors);
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog), errors);
  checkSwiftModuleSource(catalog, errors);
  checkSwiftSinksSource(catalog, errors);
  checkKotlinSources(catalog, errors);
  checkTypeScriptTypesSource(catalog, errors);
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkSshEvents();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error('SSH event names drifted. Run "node scripts/generate-ssh-events.mjs".');
        process.exit(1);
      }
      console.log('SSH event names in sync with ssh-events.json');
      process.exit(0);
    }

    const catalog = readSshEvents();
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(catalog));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(catalog));
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(catalog));
    console.log(
      `Wrote ${displayPath(SWIFT_OUTPUT_PATH)}, ${displayPath(KOTLIN_OUTPUT_PATH)} and ${displayPath(TYPESCRIPT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
