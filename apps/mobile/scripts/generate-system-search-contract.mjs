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

/** The single canonical system-search contract shared by TypeScript, Kotlin, and Swift. */
export const CATALOG_JSON_PATH = join(moduleDir, 'system-search-contract.json');
export const SWIFT_OUTPUT_PATH = join(iosDir, 'SystemSearchContract.swift');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'SystemSearchContract.kt');
export const TYPESCRIPT_OUTPUT_PATH = join(typescriptDir, 'system-search-contract.ts');
export const KOTLIN_MODULE_PATH = join(androidDir, 'KiloSystemSearchModule.kt');
export const SWIFT_MODULE_PATH = join(iosDir, 'KiloSystemSearchModule.swift');
export const TYPESCRIPT_FAMILIES_PATH = join(mobileDir, 'src', 'lib', 'system-search-families.ts');
export const TYPESCRIPT_TELEMETRY_PATH = join(
  mobileDir,
  'src',
  'lib',
  'system-search-telemetry.ts'
);
export const TYPESCRIPT_SESSION_DETAIL_ROUTES_PATH = join(
  mobileDir,
  'src',
  'components',
  'agents',
  'session-detail-routes.ts'
);
export const TYPESCRIPT_NOTIFICATION_PATH = join(mobileDir, 'src', 'lib', 'notification-path.ts');
export const TYPESCRIPT_PROVIDER_PR_REF_PATH = join(
  mobileDir,
  'src',
  'lib',
  'pr-review',
  'provider-pr-ref.ts'
);
export const TYPESCRIPT_SECURITY_AGENT_PATH = join(mobileDir, 'src', 'lib', 'security-agent.ts');

const ERROR_CODE_PATTERN = /^ERR_[A-Z0-9_]+$/;

function displayPath(path) {
  return relative(mobileDir, path);
}

function validateString(value, label, source) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${source}: ${label} must be a non-empty string`);
  }
}

/** Rejects missing, malformed, or colliding entries before anything reads them. */
export function validateSystemSearchContract(raw, source = displayPath(CATALOG_JSON_PATH)) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${source}: expected a JSON object`);
  }
  const { appSchemePrefix, appGroupPrefix, errorCodes, movedHrefPrefixes, timeout } = raw;
  validateString(appSchemePrefix, 'appSchemePrefix', source);
  validateString(appGroupPrefix, 'appGroupPrefix', source);
  if (timeout === null || typeof timeout !== 'object' || Array.isArray(timeout)) {
    throw new Error(`${source}: timeout must be an object`);
  }
  if (JSON.stringify(Object.keys(timeout)) !== JSON.stringify(['seconds', 'message'])) {
    throw new Error(`${source}: timeout must declare exactly seconds, message`);
  }
  if (
    typeof timeout.seconds !== 'number' ||
    !Number.isSafeInteger(timeout.seconds) ||
    timeout.seconds <= 0
  ) {
    throw new Error(`${source}: timeout.seconds must be a positive safe integer`);
  }
  validateString(timeout.message, 'timeout.message', source);
  for (const [section, expectedKeys] of [
    ['errorCodes', ['timeout', 'unresolved']],
    ['hrefPrefixes', ['session', 'pullRequest', 'finding']],
  ]) {
    const value = raw[section];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${source}: ${section} must be an object`);
    }
    const keys = Object.keys(value);
    if (JSON.stringify(keys) !== JSON.stringify(expectedKeys)) {
      throw new Error(`${source}: ${section} must declare exactly ${expectedKeys.join(', ')}`);
    }
    for (const [key, entry] of Object.entries(value)) {
      validateString(entry, `${section}.${key}`, source);
    }
  }
  for (const [key, code] of Object.entries(errorCodes)) {
    if (!ERROR_CODE_PATTERN.test(code)) {
      throw new Error(`${source}: errorCodes.${key} must be an ERR_* code`);
    }
  }
  if (!Array.isArray(movedHrefPrefixes)) {
    throw new Error(`${source}: movedHrefPrefixes must be an array`);
  }
  for (const [index, entry] of movedHrefPrefixes.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${source}: movedHrefPrefixes[${index}] must be an object`);
    }
    if (JSON.stringify(Object.keys(entry)) !== JSON.stringify(['from', 'to'])) {
      throw new Error(`${source}: movedHrefPrefixes[${index}] must declare from and to`);
    }
    validateString(entry.from, `movedHrefPrefixes[${index}].from`, source);
    validateString(entry.to, `movedHrefPrefixes[${index}].to`, source);
  }
  return raw;
}

export function readSystemSearchContract() {
  const raw = JSON.parse(readFileSync(CATALOG_JSON_PATH, 'utf8'));
  return validateSystemSearchContract(raw);
}

export function generateTypeScriptSource(contract) {
  const { appSchemePrefix, appGroupPrefix, errorCodes, hrefPrefixes, movedHrefPrefixes, timeout } =
    contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    `export const SYSTEM_SEARCH_APP_SCHEME_PREFIX = '${appSchemePrefix}';`,
    `export const SYSTEM_SEARCH_APP_GROUP_PREFIX = '${appGroupPrefix}';`,
    '',
    `export const SYSTEM_SEARCH_TIMEOUT_SECONDS = ${timeout.seconds};`,
    `export const SYSTEM_SEARCH_TIMEOUT_MESSAGE = '${timeout.message}';`,
    '',
    `export const SYSTEM_SEARCH_TIMEOUT_ERROR_CODE = '${errorCodes.timeout}';`,
    `export const SYSTEM_SEARCH_UNRESOLVED_ERROR_CODE = '${errorCodes.unresolved}';`,
    '',
    `export const SYSTEM_SEARCH_SESSION_HREF_PREFIX = '${hrefPrefixes.session}';`,
    `export const SYSTEM_SEARCH_PULL_REQUEST_HREF_PREFIX = '${hrefPrefixes.pullRequest}';`,
    `export const SYSTEM_SEARCH_FINDING_HREF_PREFIX = '${hrefPrefixes.finding}';`,
    '',
    'export const SYSTEM_SEARCH_MOVED_HREF_PREFIXES: readonly (readonly [string, string])[] = [',
    ...movedHrefPrefixes.map(entry => `  ['${entry.from}', '${entry.to}'],`),
    '];',
    '',
  ].join('\n');
}

export function generateKotlinSource(contract) {
  const { appSchemePrefix, appGroupPrefix, errorCodes, hrefPrefixes, movedHrefPrefixes, timeout } =
    contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    'package expo.modules.kilosystemsearch',
    '',
    'internal object SystemSearchContract {',
    `  const val APP_SCHEME_PREFIX = "${appSchemePrefix}"`,
    `  const val APP_GROUP_PREFIX = "${appGroupPrefix}"`,
    '',
    `  const val TIMEOUT_SECONDS = ${timeout.seconds}L`,
    `  const val TIMEOUT_MESSAGE = "${timeout.message}"`,
    '',
    `  const val TIMEOUT_ERROR_CODE = "${errorCodes.timeout}"`,
    `  const val UNRESOLVED_ERROR_CODE = "${errorCodes.unresolved}"`,
    `  const val SESSION_HREF_PREFIX = "${hrefPrefixes.session}"`,
    `  const val PULL_REQUEST_HREF_PREFIX = "${hrefPrefixes.pullRequest}"`,
    `  const val FINDING_HREF_PREFIX = "${hrefPrefixes.finding}"`,
    '',
    '  val MOVED_HREF_PREFIXES = listOf(',
    ...movedHrefPrefixes.map(entry => `    "${entry.from}" to "${entry.to}",`),
    '  )',
    '}',
    '',
  ].join('\n');
}

export function generateSwiftSource(contract) {
  const { appSchemePrefix, appGroupPrefix, errorCodes, hrefPrefixes, movedHrefPrefixes, timeout } =
    contract;
  return [
    '// generated from system-search-contract.json; do not edit by hand.',
    '',
    'enum SystemSearchContract {',
    `  static let appSchemePrefix = "${appSchemePrefix}"`,
    `  static let appGroupPrefix = "${appGroupPrefix}"`,
    '',
    `  static let timeoutSeconds = ${timeout.seconds}`,
    `  static let timeoutMessage = "${timeout.message}"`,
    '',
    `  static let timeoutErrorCode = "${errorCodes.timeout}"`,
    `  static let unresolvedErrorCode = "${errorCodes.unresolved}"`,
    `  static let sessionHrefPrefix = "${hrefPrefixes.session}"`,
    `  static let pullRequestHrefPrefix = "${hrefPrefixes.pullRequest}"`,
    `  static let findingHrefPrefix = "${hrefPrefixes.finding}"`,
    '',
    '  static let movedHrefPrefixes: [(String, String)] = [',
    ...movedHrefPrefixes.map(entry => `    ("${entry.from}", "${entry.to}"),`),
    '  ]',
    '}',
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

function requireReferences(source, path, references, literals, errors) {
  for (const reference of references) {
    if (!source.includes(reference)) {
      errors.push(`${displayPath(path)}: must reference ${reference}`);
    }
  }
  for (const literal of literals) {
    if (source.includes(`"${literal}"`) || source.includes(`'${literal}'`)) {
      errors.push(`${displayPath(path)}: contains hardcoded ${JSON.stringify(literal)}`);
    }
  }
}

function checkKotlinModule(contract, errors) {
  const source = readSource(KOTLIN_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  requireReferences(
    source,
    KOTLIN_MODULE_PATH,
    [
      'SystemSearchContract.MOVED_HREF_PREFIXES',
      'SystemSearchContract.APP_SCHEME_PREFIX',
      'SystemSearchContract.APP_GROUP_PREFIX',
      'SystemSearchContract.TIMEOUT_ERROR_CODE',
      'SystemSearchContract.UNRESOLVED_ERROR_CODE',
      'SystemSearchContract.TIMEOUT_SECONDS',
      'SystemSearchContract.TIMEOUT_MESSAGE',
    ],
    [
      contract.appSchemePrefix,
      contract.appGroupPrefix,
      contract.errorCodes.timeout,
      contract.errorCodes.unresolved,
      contract.timeout.message,
      ...contract.movedHrefPrefixes.map(entry => entry.from),
    ],
    errors
  );
  const secondsLiteral = `${contract.timeout.seconds}L`;
  if (source.includes(secondsLiteral)) {
    errors.push(
      `${displayPath(KOTLIN_MODULE_PATH)}: contains hardcoded ${JSON.stringify(secondsLiteral)}`
    );
  }
}

function checkSwiftModule(contract, errors) {
  const source = readSource(SWIFT_MODULE_PATH, errors);
  if (source === null) {
    return;
  }
  requireReferences(
    source,
    SWIFT_MODULE_PATH,
    [
      'SystemSearchContract.timeoutErrorCode',
      'SystemSearchContract.timeoutSeconds',
      'SystemSearchContract.timeoutMessage',
    ],
    [contract.errorCodes.timeout, contract.timeout.message],
    errors
  );
  const secondsLiteral = `.seconds(${contract.timeout.seconds})`;
  if (source.includes(secondsLiteral)) {
    errors.push(
      `${displayPath(SWIFT_MODULE_PATH)}: contains hardcoded ${JSON.stringify(secondsLiteral)}`
    );
  }
}

const TYPESCRIPT_CONSUMER_CHECKS = [
  { path: TYPESCRIPT_SESSION_DETAIL_ROUTES_PATH, reference: 'SESSION_HREF_PREFIX', key: 'session' },
  { path: TYPESCRIPT_NOTIFICATION_PATH, reference: 'SESSION_HREF_PREFIX', key: 'session' },
  {
    path: TYPESCRIPT_PROVIDER_PR_REF_PATH,
    reference: 'PULL_REQUEST_HREF_PREFIX',
    key: 'pullRequest',
  },
  { path: TYPESCRIPT_SECURITY_AGENT_PATH, reference: 'FINDING_HREF_PREFIX', key: 'finding' },
];

export function checkTypeScriptConsumerSource(contract, path, source, errors = []) {
  const check = TYPESCRIPT_CONSUMER_CHECKS.find(entry => entry.path === path);
  if (check === undefined) {
    return errors;
  }
  requireReferences(source, path, [check.reference], [contract.hrefPrefixes[check.key]], errors);
  return errors;
}

function checkTypeScriptConsumers(contract, errors) {
  const families = readSource(TYPESCRIPT_FAMILIES_PATH, errors);
  if (families !== null) {
    requireReferences(
      families,
      TYPESCRIPT_FAMILIES_PATH,
      [
        'SYSTEM_SEARCH_APP_SCHEME_PREFIX',
        'SYSTEM_SEARCH_APP_GROUP_PREFIX',
        'SYSTEM_SEARCH_SESSION_HREF_PREFIX',
        'SYSTEM_SEARCH_PULL_REQUEST_HREF_PREFIX',
        'SYSTEM_SEARCH_FINDING_HREF_PREFIX',
        'SYSTEM_SEARCH_MOVED_HREF_PREFIXES',
      ],
      [
        contract.appSchemePrefix,
        contract.appGroupPrefix,
        ...contract.movedHrefPrefixes.map(entry => entry.from),
      ],
      errors
    );
  }
  const telemetry = readSource(TYPESCRIPT_TELEMETRY_PATH, errors);
  if (telemetry !== null) {
    requireReferences(
      telemetry,
      TYPESCRIPT_TELEMETRY_PATH,
      ['SYSTEM_SEARCH_TIMEOUT_ERROR_CODE', 'SYSTEM_SEARCH_UNRESOLVED_ERROR_CODE'],
      [contract.errorCodes.timeout, contract.errorCodes.unresolved],
      errors
    );
  }
  for (const { path } of TYPESCRIPT_CONSUMER_CHECKS) {
    const source = readSource(path, errors);
    if (source !== null) {
      checkTypeScriptConsumerSource(contract, path, source, errors);
    }
  }
}

/** Returns every drift between the canonical contract and its generated consumers. */
export function checkSystemSearchContract() {
  let contract;
  try {
    contract = readSystemSearchContract();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract), errors);
  checkFileMatches(SWIFT_OUTPUT_PATH, generateSwiftSource(contract), errors);
  checkKotlinModule(contract, errors);
  checkSwiftModule(contract, errors);
  checkTypeScriptConsumers(contract, errors);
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
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract));
    writeFileSync(SWIFT_OUTPUT_PATH, generateSwiftSource(contract));
    console.log(
      `Wrote ${displayPath(TYPESCRIPT_OUTPUT_PATH)}, ${displayPath(KOTLIN_OUTPUT_PATH)} and ${displayPath(SWIFT_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
