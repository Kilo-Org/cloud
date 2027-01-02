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
export const SWIFT_TERMINAL_MODULE_PATH = join(
  iosDir,
  'Terminal',
  'ReactNativeSshTerminalModule.swift'
);
export const SWIFT_TERMINAL_VIEW_PATH = join(
  iosDir,
  'Terminal',
  'ReactNativeSshTerminalView.swift'
);
export const SWIFT_FEED_SOURCE_PATH = join(iosDir, 'Terminal', 'FeedSource.swift');
export const KOTLIN_TERMINAL_MODULE_PATH = join(
  androidDir,
  'terminal',
  'ReactNativeSshTerminalModule.kt'
);
export const KOTLIN_TERMINAL_VIEW_PATH = join(
  androidDir,
  'terminal',
  'ReactNativeSshTerminalView.kt'
);
export const KOTLIN_FEED_SOURCE_PATH = join(androidDir, 'terminal', 'FeedSource.kt');
export const TYPESCRIPT_TERMINAL_MODULE_PATH = join(
  typescriptDir,
  'terminal',
  'ReactNativeSshTerminalModule.ts'
);
export const TYPESCRIPT_FEED_SOURCE_PATH = join(typescriptDir, 'terminal', 'feedSource.ts');
export const TYPESCRIPT_TERMINAL_TYPES_PATH = join(typescriptDir, 'terminal', 'terminal.types.ts');

const TERMINAL_EVENT_SOURCES = {
  swiftModule: SWIFT_TERMINAL_MODULE_PATH,
  swiftView: SWIFT_TERMINAL_VIEW_PATH,
  swiftFeedSource: SWIFT_FEED_SOURCE_PATH,
  kotlinModule: KOTLIN_TERMINAL_MODULE_PATH,
  kotlinView: KOTLIN_TERMINAL_VIEW_PATH,
  kotlinFeedSource: KOTLIN_FEED_SOURCE_PATH,
  typescriptModule: TYPESCRIPT_TERMINAL_MODULE_PATH,
  typescriptFeedSource: TYPESCRIPT_FEED_SOURCE_PATH,
  typescriptTypes: TYPESCRIPT_TERMINAL_TYPES_PATH,
};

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

function skipLineComment(source, index) {
  const end = source.indexOf('\n', index + 2);
  return end < 0 ? source.length : end + 1;
}

function skipBlockComment(source, index) {
  const end = source.indexOf('*/', index + 2);
  return end < 0 ? source.length : end + 2;
}

function skipQuotedText(source, index) {
  const quote = source[index];
  let cursor = index + 1;
  while (cursor < source.length) {
    if (source[cursor] === '\\') {
      cursor += 2;
      continue;
    }
    if (source[cursor] === quote) {
      return cursor + 1;
    }
    cursor += 1;
  }
  return source.length;
}

function extractBraceBlock(source, openIndex) {
  let depth = 0;
  let index = openIndex;
  while (index < source.length) {
    const character = source[index];
    if (character === '/' && source[index + 1] === '/') {
      index = skipLineComment(source, index);
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      index = skipBlockComment(source, index);
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      index = skipQuotedText(source, index);
      continue;
    }
    if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(openIndex + 1, index);
      }
    }
    index += 1;
  }
  return null;
}

function extractBlockEvents(source, anchor, blockLabel, pathLabel, errors) {
  const match = anchor.exec(source);
  if (match === null) {
    errors.push(`${pathLabel}: missing ${blockLabel} declaration`);
    return null;
  }
  const openIndex = match.index + match[0].lastIndexOf('{');
  const block = extractBraceBlock(source, openIndex);
  if (block === null) {
    errors.push(`${pathLabel}: unbalanced ${blockLabel} declaration`);
    return null;
  }
  const eventsMatch = /\bEvents\s*\(([\s\S]*?)\)/.exec(block);
  if (eventsMatch === null) {
    errors.push(`${pathLabel}: ${blockLabel} is missing an Events declaration`);
    return null;
  }
  return [...eventsMatch[1].matchAll(/"([^"]+)"/g)].map(eventsMatch => eventsMatch[1] ?? '');
}

function extractEventNames(source, pattern) {
  return [...source.matchAll(pattern)].map(match => match[1] ?? '');
}

function checkUndeclaredEmitters(declared, emitted, emitterLabel, declarationLabel, errors) {
  if (declared === null || emitted === null) {
    return;
  }
  const declaredSet = new Set(declared);
  const undeclared = [...new Set(emitted)].filter(name => !declaredSet.has(name));
  if (undeclared.length > 0) {
    errors.push(
      `${emitterLabel}: emits undeclared event(s) ${undeclared.map(name => JSON.stringify(name)).join(', ')} not declared by ${declarationLabel}`
    );
  }
}

function verifyEventContract(errors, entries) {
  const normalized = [];
  for (const { label, events, allowDuplicates = false } of entries) {
    const seen = new Set();
    for (const name of events) {
      if (!EVENT_PATTERN.test(name)) {
        errors.push(`${label}: invalid event name ${JSON.stringify(name)}`);
      }
      if (!allowDuplicates && seen.has(name)) {
        errors.push(`${label}: duplicate event name ${JSON.stringify(name)}`);
      }
      seen.add(name);
    }
    const sorted = [...seen].sort();
    if (sorted.length === 0) {
      errors.push(`${label}: no event names found`);
      continue;
    }
    normalized.push({ label, sorted });
  }
  if (normalized.length === 0) {
    return;
  }
  const reference = normalized[0];
  for (const entry of normalized.slice(1)) {
    if (JSON.stringify(entry.sorted) !== JSON.stringify(reference.sorted)) {
      errors.push(
        `${entry.label}: events [${entry.sorted.join(', ')}] must match ${reference.label} [${reference.sorted.join(', ')}]`
      );
    }
  }
}

function findTypeAliasBrace(source, start) {
  let index = start;
  while (index < source.length) {
    const character = source[index];
    if (character === '/' && source[index + 1] === '/') {
      index = skipLineComment(source, index);
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      index = skipBlockComment(source, index);
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      index = skipQuotedText(source, index);
      continue;
    }
    if (character === ';') {
      return -1;
    }
    if (character === '{') {
      return index;
    }
    index += 1;
  }
  return -1;
}

function extractNativeTerminalViewEventKeys(source, pathLabel, errors) {
  const typeStart = source.indexOf('export type NativeTerminalViewProps');
  if (typeStart < 0) {
    errors.push(`${pathLabel}: missing NativeTerminalViewProps type`);
    return null;
  }
  const openIndex = findTypeAliasBrace(source, typeStart);
  if (openIndex < 0) {
    errors.push(`${pathLabel}: missing NativeTerminalViewProps event contract`);
    return null;
  }
  const body = extractBraceBlock(source, openIndex);
  if (body === null) {
    errors.push(`${pathLabel}: unbalanced NativeTerminalViewProps event contract`);
    return null;
  }
  return [...body.matchAll(/^\s{2}(on[A-Z][A-Za-z0-9]*)\??:/gm)].map(match => match[1] ?? '');
}

/**
 * Returns every cross-platform drift in the ReactNativeSshTerminal module's
 * feed-source and view event contracts.
 */
export function checkTerminalEvents(overrides = {}) {
  const errors = [];
  const sources = {};
  for (const [key, path] of Object.entries(TERMINAL_EVENT_SOURCES)) {
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const value = overrides[key];
      if (value === null || value === undefined) {
        errors.push(`${displayPath(path)}: missing source file`);
        sources[key] = null;
      } else {
        sources[key] = value;
      }
    } else {
      sources[key] = readSource(path, errors);
    }
  }

  const swiftModule = sources.swiftModule;
  const kotlinModule = sources.kotlinModule;
  const swiftFeedSource = sources.swiftFeedSource;
  const kotlinFeedSource = sources.kotlinFeedSource;
  const swiftView = sources.swiftView;
  const kotlinView = sources.kotlinView;
  const typescriptModule = sources.typescriptModule;
  const typescriptFeedSource = sources.typescriptFeedSource;
  const typescriptTypes = sources.typescriptTypes;

  const swiftFeedDeclared =
    swiftModule === null
      ? null
      : extractBlockEvents(
          swiftModule,
          /Class\(FeedSource\.self\)\s*\{/,
          'Class(FeedSource.self)',
          displayPath(SWIFT_TERMINAL_MODULE_PATH),
          errors
        );
  const kotlinFeedDeclared =
    kotlinModule === null
      ? null
      : extractBlockEvents(
          kotlinModule,
          /Class\(FeedSource::class\)\s*\{/,
          'Class(FeedSource::class)',
          displayPath(KOTLIN_TERMINAL_MODULE_PATH),
          errors
        );
  const swiftFeedEmitted =
    swiftFeedSource === null
      ? null
      : extractEventNames(swiftFeedSource, /\bemit\(\s*event:\s*"([^"]+)"/g);
  const kotlinFeedEmitted =
    kotlinFeedSource === null ? null : extractEventNames(kotlinFeedSource, /\bemit\(\s*"([^"]+)"/g);
  const typescriptFeedAdded =
    typescriptModule === null
      ? null
      : extractEventNames(typescriptModule, /\baddListener\(\s*event:\s*['"]([^'"]+)['"]/g);
  const typescriptFeedRemoved =
    typescriptModule === null
      ? null
      : extractEventNames(typescriptModule, /\bremoveListener\(\s*event:\s*['"]([^'"]+)['"]/g);
  const typescriptFeedBound =
    typescriptFeedSource === null
      ? null
      : extractEventNames(typescriptFeedSource, /\baddListener\(\s*['"]([^'"]+)['"]/g);

  checkUndeclaredEmitters(
    swiftFeedDeclared,
    swiftFeedEmitted,
    `${displayPath(SWIFT_FEED_SOURCE_PATH)}: emit`,
    displayPath(SWIFT_TERMINAL_MODULE_PATH),
    errors
  );
  checkUndeclaredEmitters(
    kotlinFeedDeclared,
    kotlinFeedEmitted,
    `${displayPath(KOTLIN_FEED_SOURCE_PATH)}: emit`,
    displayPath(KOTLIN_TERMINAL_MODULE_PATH),
    errors
  );

  const swiftViewDeclared =
    swiftModule === null
      ? null
      : extractBlockEvents(
          swiftModule,
          /View\(ReactNativeSshTerminalView\.self\)\s*\{/,
          'View(ReactNativeSshTerminalView.self)',
          displayPath(SWIFT_TERMINAL_MODULE_PATH),
          errors
        );
  const kotlinViewDeclared =
    kotlinModule === null
      ? null
      : extractBlockEvents(
          kotlinModule,
          /View\(ReactNativeSshTerminalView::class\)\s*\{/,
          'View(ReactNativeSshTerminalView::class)',
          displayPath(KOTLIN_TERMINAL_MODULE_PATH),
          errors
        );
  const swiftViewDispatchers =
    swiftView === null
      ? null
      : extractEventNames(
          swiftView,
          /\bpublic\s+let\s+(on[A-Z][A-Za-z0-9]*)\s*=\s*EventDispatcher\(\)/g
        );
  const kotlinViewEmitted =
    kotlinView === null
      ? null
      : extractEventNames(kotlinView, /\bTerminalViewEvents\.emit\(\s*[^,]+,\s*"([^"]+)"/g);
  const typescriptViewKeys =
    typescriptTypes === null
      ? null
      : extractNativeTerminalViewEventKeys(
          typescriptTypes,
          displayPath(TYPESCRIPT_TERMINAL_TYPES_PATH),
          errors
        );

  checkUndeclaredEmitters(
    kotlinViewDeclared,
    kotlinViewEmitted,
    `${displayPath(KOTLIN_TERMINAL_VIEW_PATH)}: TerminalViewEvents.emit`,
    displayPath(KOTLIN_TERMINAL_MODULE_PATH),
    errors
  );

  const feedEntries = [
    {
      label: `${displayPath(SWIFT_TERMINAL_MODULE_PATH)}: FeedSource Events`,
      events: swiftFeedDeclared,
    },
    {
      label: `${displayPath(KOTLIN_TERMINAL_MODULE_PATH)}: FeedSource Events`,
      events: kotlinFeedDeclared,
    },
    {
      label: `${displayPath(SWIFT_FEED_SOURCE_PATH)}: emit events`,
      events: swiftFeedEmitted,
      allowDuplicates: true,
    },
    {
      label: `${displayPath(KOTLIN_FEED_SOURCE_PATH)}: emit events`,
      events: kotlinFeedEmitted,
      allowDuplicates: true,
    },
    {
      label: `${displayPath(TYPESCRIPT_TERMINAL_MODULE_PATH)}: addListener events`,
      events: typescriptFeedAdded,
      allowDuplicates: true,
    },
    {
      label: `${displayPath(TYPESCRIPT_TERMINAL_MODULE_PATH)}: removeListener events`,
      events: typescriptFeedRemoved,
      allowDuplicates: true,
    },
    {
      label: `${displayPath(TYPESCRIPT_FEED_SOURCE_PATH)}: addListener events`,
      events: typescriptFeedBound,
      allowDuplicates: true,
    },
  ].filter(entry => entry.events !== null);
  verifyEventContract(errors, feedEntries);

  const viewEntries = [
    {
      label: `${displayPath(SWIFT_TERMINAL_MODULE_PATH)}: View Events`,
      events: swiftViewDeclared,
    },
    {
      label: `${displayPath(KOTLIN_TERMINAL_MODULE_PATH)}: View Events`,
      events: kotlinViewDeclared,
    },
    {
      label: `${displayPath(SWIFT_TERMINAL_VIEW_PATH)}: EventDispatcher properties`,
      events: swiftViewDispatchers,
    },
    {
      label: `${displayPath(KOTLIN_TERMINAL_VIEW_PATH)}: TerminalViewEvents.emit events`,
      events: kotlinViewEmitted,
      allowDuplicates: true,
    },
    {
      label: `${displayPath(TYPESCRIPT_TERMINAL_TYPES_PATH)}: NativeTerminalViewProps event keys`,
      events: typescriptViewKeys,
    },
  ].filter(entry => entry.events !== null);
  verifyEventContract(errors, viewEntries);

  return errors;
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
  errors.push(...checkTerminalEvents());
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
