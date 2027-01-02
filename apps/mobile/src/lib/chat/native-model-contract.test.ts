/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the native model contract mirrors from disk */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import {
  NATIVE_AVAILABILITY_KEYS,
  NATIVE_AVAILABILITY_REQUIRED_KEYS,
  NATIVE_AVAILABILITY_STATUSES,
  NATIVE_AVAILABILITY_UNAVAILABLE_KEYS,
  NATIVE_MODEL_REASONS,
  NATIVE_OPTIONAL_BOOLEAN_DEFAULTS,
  NATIVE_STRICT_OPTIONAL_BOOLEANS,
  NATIVE_UNKNOWN_NUMBER_KEYS,
  type NativeAvailability,
  sameNativeAvailability,
} from './native-model-contract';
import { nativeAvailabilityKey } from './native-model-error';

vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

const read = (relativePath: string): string =>
  readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');

const contract = JSON.parse(read('../../../plugins/native-model-contract.json')) as {
  availability: {
    keys: string[];
    required: string[];
    unavailableKeys: string[];
    statuses: string[];
    optionalBooleanDefaults: Record<string, boolean>;
    strictOptionalBooleans: string[];
    unknownNumbers: string[];
  };
  reasons: string[];
};

const kotlinDir =
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel/';
const kotlinContract = read(`${kotlinDir}NativeModelContract.kt`);
const promptBackend = read(`${kotlinDir}PromptBackend.kt`);
const mlkitBackend = read(`${kotlinDir}MlKitPromptBackend.kt`);
const androidModule = read(`${kotlinDir}KiloAndroidModelModule.kt`);

const iosDir = '../../../modules/kilo-apple-model/ios/';
const swiftContract = read(`${iosDir}NativeModelContract.swift`);
const appleModule = read(`${iosDir}KiloAppleModelModule.swift`);
const appleRetry = read(`${iosDir}AppleModelRetry.swift`);
const nativeModelClientSource = read('./native-model-client.ts');
const localModelsSource = read('./local-models.ts');

function quotedStrings(source: string): string[] {
  return [...source.matchAll(/"([^"\\]*)"/g)].map(match => match[1] ?? '');
}

function snakeCaseLiterals(source: string): string[] {
  return [...source.matchAll(/"([a-z][a-z0-9]*(?:_[a-z0-9]+)+)"/g)].map(match => match[1] ?? '');
}

function kotlinPayloadKeys(source: string): string[] {
  return [...source.matchAll(/"([A-Za-z0-9]+)"\s+to\s/g)].map(match => match[1] ?? '');
}

function swiftPayloadKeys(source: string): string[] {
  return [...source.matchAll(/"([A-Za-z0-9]+)"\s*:/g)].map(match => match[1] ?? '');
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

describe('native model contract', () => {
  it('exposes the canonical manifest values from the TypeScript contract', () => {
    expect(NATIVE_AVAILABILITY_KEYS).toEqual(contract.availability.keys);
    expect(NATIVE_AVAILABILITY_REQUIRED_KEYS).toEqual(contract.availability.required);
    expect(NATIVE_AVAILABILITY_UNAVAILABLE_KEYS).toEqual(contract.availability.unavailableKeys);
    expect(NATIVE_AVAILABILITY_STATUSES).toEqual(contract.availability.statuses);
    expect(NATIVE_OPTIONAL_BOOLEAN_DEFAULTS).toEqual(contract.availability.optionalBooleanDefaults);
    expect(NATIVE_STRICT_OPTIONAL_BOOLEANS).toEqual(contract.availability.strictOptionalBooleans);
    expect(NATIVE_UNKNOWN_NUMBER_KEYS).toEqual(contract.availability.unknownNumbers);
    expect(NATIVE_MODEL_REASONS).toEqual(contract.reasons);
  });

  it('keeps the Kotlin and Swift mirrors in sync with the manifest', () => {
    const expected = new Set([
      ...contract.availability.keys,
      ...contract.availability.statuses,
      ...contract.reasons,
    ]);
    for (const mirror of [kotlinContract, swiftContract]) {
      expect(sorted([...new Set(quotedStrings(mirror))])).toEqual(sorted([...expected]));
    }
    for (const key of Object.keys(contract.availability.optionalBooleanDefaults)) {
      expect(kotlinContract).toContain(`"${key}" to false`);
      expect(swiftContract).toContain(`"${key}": false`);
    }
  });

  it('emits only canonical reason and status codes from native sources', () => {
    for (const source of [promptBackend, mlkitBackend, androidModule, appleModule, appleRetry]) {
      for (const reason of snakeCaseLiterals(source)) {
        expect(contract.reasons).toContain(reason);
      }
    }
  });

  it('advertises the canonical payload keys on Android and Apple', () => {
    const unavailableStart = promptBackend.indexOf('internal fun unavailableAvailability');
    const unavailableEnd = promptBackend.indexOf('/** A base64 image');
    const unavailable = promptBackend.slice(unavailableStart, unavailableEnd);
    expect(sorted(kotlinPayloadKeys(unavailable))).toEqual(
      sorted(contract.availability.unavailableKeys)
    );

    const androidStart = mlkitBackend.indexOf('override suspend fun availability()');
    const androidEnd = mlkitBackend.indexOf('override suspend fun download');
    const androidKeys = kotlinPayloadKeys(mlkitBackend.slice(androidStart, androidEnd));
    for (const key of androidKeys) {
      expect(contract.availability.keys).toContain(key);
    }
    for (const key of [
      ...contract.availability.required,
      'maxInputTokens',
      'images',
      'maxImages',
    ]) {
      expect(androidKeys).toContain(key);
    }
    expect(mlkitBackend).toContain('"maxInputTokens" to MAX_INPUT_TOKENS');

    const appleStart = appleModule.indexOf('func availability()');
    const appleEnd = appleModule.indexOf('func countTokens');
    const appleAvailability = appleModule.slice(appleStart, appleEnd);
    for (const key of swiftPayloadKeys(appleAvailability)) {
      expect(contract.availability.keys).toContain(key);
    }
    const preIosBudget = appleAvailability.slice(
      0,
      appleAvailability.indexOf('let model = SystemLanguageModel.default')
    );
    for (const key of contract.availability.unavailableKeys) {
      expect(swiftPayloadKeys(preIosBudget)).toContain(key);
    }
    expect(appleAvailability.match(/"maxInputTokens"\s*:/g)).toHaveLength(2);
  });

  it('compares exactly the canonical keys with contract optional-boolean defaults', () => {
    const base: NativeAvailability = {
      status: 'available',
      modelId: 'model',
      contextWindow: 4000,
      maxOutputTokens: 1000,
      systemInstructions: true,
    };
    expect(
      sameNativeAvailability(base, {
        ...base,
        images: false,
        tools: false,
        accounting: false,
      })
    ).toBe(true);
    expect(sameNativeAvailability(base, { ...base, tokenCounting: false })).toBe(false);
    expect(
      sameNativeAvailability({ ...base, tokenCounting: false }, { ...base, tokenCounting: false })
    ).toBe(true);
    expect(sameNativeAvailability(base, { ...base, maxInputTokens: 0 })).toBe(false);
    expect(
      sameNativeAvailability({ ...base, maxInputTokens: 3999 }, { ...base, maxInputTokens: 3999 })
    ).toBe(true);
    expect(sameNativeAvailability(base, { ...base, images: true })).toBe(false);
  });

  it('classifies every manifest reason and routes TS consumers through the contract', () => {
    for (const reason of contract.reasons) {
      const key = nativeAvailabilityKey(
        {
          status: 'unavailable',
          reason,
          modelId: '',
          contextWindow: 0,
          maxOutputTokens: 0,
          systemInstructions: false,
        },
        'android'
      );
      expect(key).toBeTruthy();
      expect(key).not.toBe('modelChat.localModels.reasons.unknown');
    }
    expect(nativeModelClientSource).toContain('export { type NativeAvailability };');
    expect(localModelsSource).toContain('sameNativeAvailability(previous, answer)');
    expect(localModelsSource).not.toContain('Object.keys(a)');
  });
});
