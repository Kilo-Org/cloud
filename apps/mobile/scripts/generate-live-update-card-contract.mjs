import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runIfMain } from '../../../tools/lib/entry-point.mjs';

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const moduleDir = join(mobileDir, 'modules', 'active-agents-live-update');
const androidDir = join(
  moduleDir,
  'android',
  'src',
  'main',
  'java',
  'com',
  'kilocode',
  'activeagentsliveupdate'
);

/** The single canonical LiveUpdateCard record shared by TypeScript and Kotlin. */
export const MANIFEST_PATH = join(moduleDir, 'live-update-card-contract.json');
export const TYPESCRIPT_OUTPUT_PATH = join(moduleDir, 'src', 'live-update-card-contract.ts');
export const KOTLIN_OUTPUT_PATH = join(androidDir, 'LiveUpdateCard.kt');
export const TYPESCRIPT_CONSUMER_PATH = join(
  mobileDir,
  'src',
  'glanceable-android',
  'live-update.ts'
);
export const KOTLIN_MODULE_PATH = join(androidDir, 'ActiveAgentsLiveUpdateModule.kt');

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FIELD_TYPES = new Set(['string', 'boolean']);
const KOTLIN_HARD_KEYWORDS = new Set([
  'as',
  'break',
  'class',
  'continue',
  'do',
  'else',
  'false',
  'for',
  'fun',
  'if',
  'in',
  'interface',
  'is',
  'null',
  'object',
  'package',
  'return',
  'super',
  'this',
  'throw',
  'true',
  'try',
  'typealias',
  'typeof',
  'val',
  'var',
  'when',
  'while',
]);

/** The JVM getter a Kotlin property derives, used to reject case-insensitive collisions. */
function kotlinGetterName(name) {
  if (/^is[A-Z]/.test(name)) {
    return name;
  }
  return `get${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

function displayPath(path) {
  return relative(mobileDir, path);
}

/** Rejects missing, malformed, or duplicate field definitions before generation. */
export function validateLiveUpdateCardContract(raw, source = displayPath(MANIFEST_PATH)) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${source}: expected a JSON object`);
  }
  if (JSON.stringify(Object.keys(raw)) !== JSON.stringify(['fields'])) {
    throw new Error(`${source}: expected only a fields array`);
  }
  const { fields } = raw;
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new Error(`${source}: fields must be a non-empty array`);
  }
  const seen = new Set();
  const getters = new Map();
  for (const [index, field] of fields.entries()) {
    if (field === null || typeof field !== 'object' || Array.isArray(field)) {
      throw new Error(`${source}: fields[${index}] must be an object`);
    }
    if (
      JSON.stringify(Object.keys(field).sort()) !== JSON.stringify(['name', 'nullable', 'type'])
    ) {
      throw new Error(`${source}: fields[${index}] must declare name, type and nullable`);
    }
    const { name, type, nullable } = field;
    if (typeof name !== 'string' || !FIELD_NAME_PATTERN.test(name)) {
      throw new Error(`${source}: fields[${index}].name must be a valid identifier`);
    }
    if (seen.has(name)) {
      throw new Error(`${source}: duplicate field ${name}`);
    }
    seen.add(name);
    if (KOTLIN_HARD_KEYWORDS.has(name)) {
      throw new Error(`${source}: field ${name} must not be a Kotlin keyword`);
    }
    const getter = kotlinGetterName(name);
    const existing = getters.get(getter);
    if (existing !== undefined) {
      throw new Error(
        `${source}: fields ${existing} and ${name} both derive the JVM getter ${getter}`
      );
    }
    getters.set(getter, name);
    if (!FIELD_TYPES.has(type)) {
      throw new Error(`${source}: ${name}.type must be string or boolean`);
    }
    if (typeof nullable !== 'boolean') {
      throw new Error(`${source}: ${name}.nullable must be a boolean`);
    }
  }
  return raw;
}

export function readLiveUpdateCardContract() {
  const raw = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  return validateLiveUpdateCardContract(raw);
}

export function generateTypeScriptSource(contract) {
  const lines = contract.fields.map(
    field => `  ${field.name}: ${field.type}${field.nullable ? ' | null' : ''};`
  );
  return [
    '// generated from live-update-card-contract.json; do not edit by hand.',
    '',
    "/** One card's content and actions, as the JS bridge (`live-update.ts`) sends it. */",
    'export type LiveUpdateCard = {',
    ...lines,
    '};',
    '',
  ].join('\n');
}

export function generateKotlinSource(contract) {
  const lines = contract.fields.map(field => {
    const kotlinType = `${field.type === 'string' ? 'String' : 'Boolean'}${field.nullable ? '?' : ''}`;
    const fallback = field.nullable ? 'null' : field.type === 'string' ? '""' : 'false';
    return `  @Field val ${field.name}: ${kotlinType} = ${fallback}`;
  });
  return [
    '// generated from live-update-card-contract.json; do not edit by hand.',
    'package com.kilocode.activeagentsliveupdate',
    '',
    'import expo.modules.kotlin.records.Field',
    'import expo.modules.kotlin.records.Record',
    '',
    "/** One card's content and actions, as the JS bridge (`live-update.ts`) sends it. */",
    'class LiveUpdateCard : Record {',
    ...lines,
    '}',
    '',
  ].join('\n');
}

function checkFileMatches(path, expected, errors) {
  if (!existsSync(path)) {
    errors.push(`${displayPath(path)} is missing`);
    return;
  }
  if (readFileSync(path, 'utf8') !== expected) {
    errors.push(
      `${displayPath(path)} is out of date; run "node scripts/generate-live-update-card-contract.mjs"`
    );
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

export function checkTypeScriptConsumerSource(source, errors = []) {
  if (
    !source.includes("from '../../modules/active-agents-live-update/src/live-update-card-contract'")
  ) {
    errors.push(
      `${displayPath(TYPESCRIPT_CONSUMER_PATH)} must import LiveUpdateCard from the generated contract module`
    );
  }
  if (/(?:^|\n)\s*(?:export\s+)?(?:type|interface)\s+LiveUpdateCard\b/.test(source)) {
    errors.push(
      `${displayPath(TYPESCRIPT_CONSUMER_PATH)} must not redeclare LiveUpdateCard inline`
    );
  }
  return errors;
}

export function checkKotlinModuleSource(source, errors = []) {
  if (/\bclass\s+LiveUpdateCard\b/.test(source)) {
    errors.push(`${displayPath(KOTLIN_MODULE_PATH)} must not redeclare LiveUpdateCard inline`);
  }
  if (/\bimport\s+expo\.modules\.kotlin\.records\.(?:Field|Record)\b/.test(source)) {
    errors.push(`${displayPath(KOTLIN_MODULE_PATH)} must not import record classes directly`);
  }
  return errors;
}

/** Returns every drift between the canonical manifest and its consumers. */
export function checkLiveUpdateCardContract() {
  let contract;
  try {
    contract = readLiveUpdateCardContract();
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  const errors = [];
  checkFileMatches(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract), errors);
  checkFileMatches(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract), errors);
  const typescriptConsumer = readSource(TYPESCRIPT_CONSUMER_PATH, errors);
  if (typescriptConsumer !== null) {
    checkTypeScriptConsumerSource(typescriptConsumer, errors);
  }
  const kotlinModule = readSource(KOTLIN_MODULE_PATH, errors);
  if (kotlinModule !== null) {
    checkKotlinModuleSource(kotlinModule, errors);
  }
  return errors;
}

runIfMain(
  () => {
    if (process.argv.includes('--check')) {
      const errors = checkLiveUpdateCardContract();
      if (errors.length > 0) {
        for (const error of errors) {
          console.error(error);
        }
        console.error(
          'Live update card contract drifted. Run "node scripts/generate-live-update-card-contract.mjs".'
        );
        process.exit(1);
      }
      console.log('Live update card contract in sync with live-update-card-contract.json');
      process.exit(0);
    }

    const contract = readLiveUpdateCardContract();
    writeFileSync(TYPESCRIPT_OUTPUT_PATH, generateTypeScriptSource(contract));
    writeFileSync(KOTLIN_OUTPUT_PATH, generateKotlinSource(contract));
    console.log(
      `Wrote ${displayPath(TYPESCRIPT_OUTPUT_PATH)} and ${displayPath(KOTLIN_OUTPUT_PATH)}`
    );
  },
  import.meta.url
);
