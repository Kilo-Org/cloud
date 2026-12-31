/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin and Swift contract mirrors from disk, the only place native parity is observable under vitest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { sameAvailability } from './local-models';
import contract from './native-model-contract.json';
import {
  NATIVE_AVAILABILITY_KEY_LIST,
  NATIVE_AVAILABILITY_KEYS,
  NATIVE_MODEL_STATUS,
  NATIVE_REASON_CODES,
  type NativeAvailability,
} from './native-model-client';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('./gguf-models', () => ({ ggufModelProvider: undefined }));

const ANDROID_MODULE_DIR = join(
  __dirname,
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel'
);
const APPLE_MODULE_DIR = join(__dirname, '../../../modules/kilo-apple-model/ios');

function readModule(dir: string, name: string): string {
  return readFileSync(join(dir, name), 'utf8');
}

function constants(source: string, pattern: RegExp): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of source.matchAll(pattern)) {
    const [, name, value] = match;
    if (name !== undefined && value !== undefined) {
      expect(found.has(value), `duplicate contract value ${value}`).toBe(false);
      found.set(value, name);
    }
  }
  return found;
}

function stringLiterals(source: string): string[] {
  return [...source.matchAll(/"([^"]*)"/g)].map(match => match[1] ?? '');
}

function segment(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start, `${from} is missing`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end, `${to} is missing after ${from}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

const contractValues = [
  ...Object.values(contract.statuses),
  ...contract.availability.required,
  ...contract.availability.optional,
  ...Object.values(contract.reasons),
];

const KOTLIN_FILES = ['PromptBackend.kt', 'MlKitPromptBackend.kt', 'KiloAndroidModelModule.kt'];
const kotlinSources = KOTLIN_FILES.map(name => ({
  name,
  source: readModule(ANDROID_MODULE_DIR, name),
}));
const kotlinContract = readModule(ANDROID_MODULE_DIR, 'NativeModelContract.kt');
const kotlinConstants = constants(kotlinContract, /const val ([A-Z0-9_]+) = "([^"]+)"/g);
const swiftContract = readModule(APPLE_MODULE_DIR, 'NativeModelContract.swift');
const swiftConstants = constants(swiftContract, /static let (\w+) = "([^"]+)"/g);
const swiftModule = readModule(APPLE_MODULE_DIR, 'KiloAppleModelModule.swift');

describe('on-device model contract', () => {
  it('defines each wire value once in the JSON contract', () => {
    expect(new Set(contractValues).size).toBe(contractValues.length);
    for (const [key, value] of Object.entries(contract.statuses)) {
      expect(value).toBe(key);
    }
    for (const [key, value] of Object.entries(contract.reasons)) {
      expect(value).toBe(key);
    }
    expect(contract.availability.optional).toContain('maxInputTokens');
  });

  it('keeps the TypeScript contract mirrors equal to the JSON contract', () => {
    expect(NATIVE_MODEL_STATUS).toEqual(contract.statuses);
    expect(NATIVE_REASON_CODES).toEqual(contract.reasons);
    expect(NATIVE_AVAILABILITY_KEYS).toEqual(contract.availability);
    expect(NATIVE_AVAILABILITY_KEY_LIST).toEqual([
      ...contract.availability.required,
      ...contract.availability.optional,
    ]);
  });

  it('keeps the Kotlin contract mirror equal to the JSON contract', () => {
    expect([...kotlinConstants.keys()].sort()).toEqual([...contractValues].sort());
  });

  it('keeps the Swift contract mirror equal to the JSON contract', () => {
    expect([...swiftConstants.keys()].sort()).toEqual([...contractValues].sort());
  });

  it('uses contract constants at every Kotlin status and reason site', () => {
    const values = new Set([
      ...Object.values(contract.statuses),
      ...Object.values(contract.reasons),
    ]);
    for (const { name, source } of kotlinSources) {
      for (const literal of stringLiterals(source)) {
        expect(values.has(literal), `${name} contains raw wire literal "${literal}"`).toBe(false);
      }
    }
  });

  it('uses contract constants at every Swift reason and availability site', () => {
    const reasons = new Set(Object.values(contract.reasons));
    for (const literal of stringLiterals(swiftModule)) {
      expect(reasons.has(literal), `Swift module contains raw reason "${literal}"`).toBe(false);
    }
    const availability = segment(
      swiftModule,
      'func availability() -> [String: Any]',
      'func countTokens('
    );
    for (const key of contract.availability.required) {
      const name = swiftConstants.get(key);
      expect(name, `missing Swift constant for ${key}`).toBeDefined();
      expect(availability).toContain(`NativeModelContract.Keys.${name ?? ''}`);
    }
  });

  it('emits every required availability key with maxInputTokens on Android', () => {
    const unavailable = segment(
      kotlinSources[0]?.source ?? '',
      'internal fun unavailableAvailability(',
      '/** A base64 image'
    );
    const availability = segment(
      kotlinSources[1]?.source ?? '',
      'override suspend fun availability()',
      'override suspend fun download('
    );
    for (const key of contract.availability.required) {
      const name = kotlinConstants.get(key);
      expect(name, `missing Kotlin constant for ${key}`).toBeDefined();
      expect(unavailable).toContain(`NativeModelContract.Keys.${name ?? ''}`);
      expect(availability).toContain(`NativeModelContract.Keys.${name ?? ''}`);
    }
    const maxInputTokens = kotlinConstants.get('maxInputTokens');
    expect(maxInputTokens).toBeDefined();
    expect(availability).toContain(`NativeModelContract.Keys.${maxInputTokens ?? ''}`);
  });

  it('types maxInputTokens and normalizes canonical availability keys in TypeScript', () => {
    const clientSource = readModule(join(__dirname), 'native-model-client.ts');
    expect(clientSource).toContain('readonly maxInputTokens?: number;');
    expect(clientSource).toContain('readonly status: NativeModelStatus;');
    expect(clientSource).toContain('NATIVE_AVAILABILITY_KEY_LIST');
    const errorSource = readModule(join(__dirname), 'native-model-error.ts');
    expect(errorSource).toContain('Partial<Record<NativeReason, NativeReasonEntry>>');
    expect(errorSource).not.toMatch(/availability\.status\s*===\s*'/);
    const localSource = readModule(join(__dirname), 'local-models.ts');
    expect(localSource).toContain('NATIVE_AVAILABILITY_KEY_LIST');
    expect(localSource).toContain('NATIVE_REASON_CODES.check_failed');
  });

  it('treats omitted optional keys and undefined alike while detecting capability drift', () => {
    const base: NativeAvailability = {
      status: NATIVE_MODEL_STATUS.available,
      modelId: 'system',
      contextWindow: 4096,
      maxOutputTokens: 512,
      systemInstructions: true,
    };
    expect(sameAvailability(base, { ...base, maxInputTokens: undefined })).toBe(true);
    expect(sameAvailability(base, { ...base, maxInputTokens: undefined, tools: undefined })).toBe(
      true
    );
    expect(sameAvailability(base, { ...base, maxInputTokens: 3999 })).toBe(false);
    expect(sameAvailability(base, { ...base, tools: true })).toBe(false);
  });
});
