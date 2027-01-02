import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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
export const SWIFT_OUTPUT_PATH = join(iosDir, 'SshEvents.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'SshEvents.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'ssh-events.ts');
export const SWIFT_MODULE_PATH = join(iosDir, 'ReactNativeSshModule.swift');
export const SWIFT_SINKS_PATH = join(iosDir, 'SshEventSinks.swift');
export const KOTLIN_MODULE_PATH = join(androidDir, 'ReactNativeSshModule.kt');
export const KOTLIN_REGISTRY_PATH = join(androidDir, 'SshRegistry.kt');
export const TYPESCRIPT_TYPES_PATH = join(typescriptDir, 'ReactNativeSsh.types.ts');
export const TYPESCRIPT_SFTP_PATH = join(typescriptDir, 'sftp.ts');

const EVENT_PATTERN = /^on[A-Z][A-Za-z0-9]*$/;

function displayPath(path) {
  return relative(mobileDir, path);
}

function stripOn(name) {
  return name.slice(2);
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

export function toKotlinConstant(name) {
  return `EVENT_${toScreamingSnake(stripOn(name))}`;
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
  const derivedIdentifiers = {
    Kotlin: {
      derive: toKotlinConstant,
      names: new Map(),
    },
    Swift: {
      derive: toLowerCamel,
      names: new Map(),
    },
  };
  for (const [index, name] of catalog.entries()) {
    if (typeof name !== 'string' || !EVENT_PATTERN.test(name)) {
      throw new Error(
        `${source}: entry ${index} must be a lowercase-camel event name starting with "on", received ${JSON.stringify(name)}`
      );
    }
    if (seen.has(name)) {
      throw new Error(`${source}: duplicate event name ${JSON.stringify(name)}`);
    }
    seen.add(name);
    for (const [target, { derive, names }] of Object.entries(derivedIdentifiers)) {
      const identifier = derive(name);
      const existing = names.get(identifier);
      if (existing !== undefined) {
        throw new Error(
          `${source}: event names ${JSON.stringify(existing)} and ${JSON.stringify(name)} both derive the ${target} identifier ${JSON.stringify(identifier)}`
        );
      }
      names.set(identifier, name);
    }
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
    'enum SshEvents {',
    ...catalog.map(name => `  static let ${toLowerCamel(name)} = "${name}"`),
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
    ...catalog.map(name => `internal const val ${toKotlinConstant(name)} = "${name}"`),
    '',
  ].join('\n');
}

export function generateTypeScriptSource(catalog) {
  return [
    '// generated from ssh-events.json; do not edit by hand.',
    '',
    'export const SSH_EVENTS = {',
    ...catalog.map(name => `  ${name}: '${name}',`),
    '} as const;',
    '',
    'export type SshEventName = (typeof SSH_EVENTS)[keyof typeof SSH_EVENTS];',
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

function checkSwiftModuleSource(catalog, errors) {
  const source = readSource(SWIFT_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  const eventsStart = source.indexOf('Events(');
  const eventsEnd = eventsStart >= 0 ? source.indexOf('\n    )', eventsStart) : -1;
  if (eventsStart < 0 || eventsEnd < 0) {
    errors.push(`${displayPath(SWIFT_MODULE_PATH)}: missing Events declaration`);
    return;
  }
  const eventsBody = source.slice(eventsStart, eventsEnd);
  const mappings = [...eventsBody.matchAll(/SshEvents\.(\w+)/g)].map(match => match[1] ?? '');
  const expected = catalog.map(name => toLowerCamel(name));
  if (JSON.stringify(mappings) !== JSON.stringify(expected)) {
    errors.push(
      `${displayPath(SWIFT_MODULE_PATH)}: Events must reference generated SshEvents constants in catalog order`
    );
  }
  for (const name of catalog) {
    if (source.includes(`"${name}"`)) {
      errors.push(`${displayPath(SWIFT_MODULE_PATH)}: contains hardcoded event name "${name}"`);
    }
  }
  if (/\bsendEvent\(\s*"/.test(source)) {
    errors.push(
      `${displayPath(SWIFT_MODULE_PATH)}: sendEvent must reference generated SshEvents constants`
    );
  }
}

function checkSwiftSinksSource(catalog, errors) {
  const source = readSource(SWIFT_SINKS_PATH, errors);
  if (source === null) {
    return;
  }
  for (const name of catalog) {
    if (source.includes(`"${name}"`)) {
      errors.push(`${displayPath(SWIFT_SINKS_PATH)}: contains hardcoded event name "${name}"`);
    }
  }
  if (/\bemit\(\s*"/.test(source)) {
    errors.push(
      `${displayPath(SWIFT_SINKS_PATH)}: emit must reference generated SshEvents constants`
    );
  }
  for (const name of ['onTransferProgress', 'onForwardError']) {
    if (catalog.includes(name) && !source.includes(`SshEvents.${toLowerCamel(name)}`)) {
      errors.push(`${displayPath(SWIFT_SINKS_PATH)}: must emit SshEvents.${toLowerCamel(name)}`);
    }
  }
}

function checkKotlinModuleSource(catalog, errors) {
  const source = readSource(KOTLIN_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  for (const name of catalog) {
    if (source.includes(`"${name}"`)) {
      errors.push(`${displayPath(KOTLIN_MODULE_PATH)}: contains hardcoded event name "${name}"`);
    }
    const constant = toKotlinConstant(name);
    if (!new RegExp(`\\b${constant}\\b`).test(source)) {
      errors.push(
        `${displayPath(KOTLIN_MODULE_PATH)}: must reference generated ${constant} constant`
      );
    }
    if (new RegExp(`\\b(?:internal\\s+)?const\\s+val\\s+${constant}\\b`).test(source)) {
      errors.push(
        `${displayPath(KOTLIN_MODULE_PATH)}: must not redeclare ${constant}; use SshEvents.kt`
      );
    }
  }
}

function checkKotlinRegistrySource(catalog, errors) {
  const source = readSource(KOTLIN_REGISTRY_PATH, errors);
  if (source === null) {
    return;
  }
  for (const name of catalog) {
    if (source.includes(`"${name}"`)) {
      errors.push(`${displayPath(KOTLIN_REGISTRY_PATH)}: contains hardcoded event name "${name}"`);
    }
    const constant = toKotlinConstant(name);
    if (new RegExp(`\\b(?:internal\\s+)?const\\s+val\\s+${constant}\\b`).test(source)) {
      errors.push(
        `${displayPath(KOTLIN_REGISTRY_PATH)}: must not redeclare ${constant}; use SshEvents.kt`
      );
    }
  }
  if (/\bemit\(\s*"/.test(source)) {
    errors.push(
      `${displayPath(KOTLIN_REGISTRY_PATH)}: emit must reference generated event constants`
    );
  }
  for (const name of ['onCommandFinished', 'onDisconnectAll', 'onSessionsChanged']) {
    const constant = toKotlinConstant(name);
    if (catalog.includes(name) && !new RegExp(`\\b${constant}\\b`).test(source)) {
      errors.push(`${displayPath(KOTLIN_REGISTRY_PATH)}: must emit ${constant}`);
    }
  }
}

function checkTypeScriptTypesSource(catalog, errors) {
  const source = readSource(TYPESCRIPT_TYPES_PATH, errors);
  if (source === null) {
    return;
  }
  const start = source.indexOf('export type SshEvents = {');
  const end = start >= 0 ? source.indexOf('\n};', start) : -1;
  if (start < 0 || end < 0) {
    errors.push(`${displayPath(TYPESCRIPT_TYPES_PATH)}: missing SshEvents type`);
    return;
  }
  const body = source.slice(start, end);
  const keys = [...body.matchAll(/^\s{2}(\w+):/gm)].map(match => match[1] ?? '');
  if (JSON.stringify(keys) !== JSON.stringify(catalog)) {
    errors.push(
      `${displayPath(TYPESCRIPT_TYPES_PATH)}: SshEvents keys must match ${displayPath(CATALOG_JSON_PATH)} in order`
    );
  }
}

function checkTypeScriptSftpSource(catalog, errors) {
  const source = readSource(TYPESCRIPT_SFTP_PATH, errors);
  if (source === null) {
    return;
  }
  if (!/import\s*\{[^}]*\bSSH_EVENTS\b[^}]*\}\s*from\s*['"]\.\/ssh-events['"]/.test(source)) {
    errors.push(`${displayPath(TYPESCRIPT_SFTP_PATH)}: must import SSH_EVENTS from ./ssh-events`);
  }
  if (!source.includes('SSH_EVENTS.onTransferProgress')) {
    errors.push(
      `${displayPath(TYPESCRIPT_SFTP_PATH)}: listener must reference SSH_EVENTS.onTransferProgress`
    );
  }
  for (const name of catalog) {
    if (source.includes(`'${name}'`) || source.includes(`"${name}"`)) {
      errors.push(`${displayPath(TYPESCRIPT_SFTP_PATH)}: contains hardcoded event name "${name}"`);
    }
  }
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
  checkKotlinModuleSource(catalog, errors);
  checkKotlinRegistrySource(catalog, errors);
  checkTypeScriptTypesSource(catalog, errors);
  checkTypeScriptSftpSource(catalog, errors);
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
        console.error('SSH events drifted. Run "node scripts/generate-ssh-events.mjs".');
        process.exit(1);
      }
      console.log('SSH events in sync with ssh-events.json');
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
