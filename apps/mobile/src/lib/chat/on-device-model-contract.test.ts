/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test verifies generated native bindings against the canonical JSON manifest on disk */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  ON_DEVICE_AVAILABILITY_KEYS,
  ON_DEVICE_MODEL_REASONS,
  ON_DEVICE_OPTIONAL_BOOLEAN_DEFAULTS,
  ON_DEVICE_STATUS,
} from './on-device-model-contract';
import { sameAvailability } from './local-models';

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('./gguf-models', () => ({ ggufModelProvider: undefined }));

type Manifest = {
  readonly availabilityStatuses: readonly string[];
  readonly availabilityKeys: readonly string[];
  readonly optionalBooleanDefaults: readonly {
    readonly key: string;
    readonly absentEquals: boolean | 'strict';
  }[];
  readonly reasons: readonly string[];
};

const MANIFEST_PATH = join(__dirname, 'on-device-model-contract.json');
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest;

const CHAT_DIR = __dirname;
const ANDROID_DIR = join(
  __dirname,
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel'
);
const APPLE_MODULE = join(
  __dirname,
  '../../../modules/kilo-apple-model/ios/KiloAppleModelModule.swift'
);

const TS_CONTRACT = readFileSync(join(CHAT_DIR, 'on-device-model-contract.ts'), 'utf8');
const KOTLIN_CONTRACT = readFileSync(join(ANDROID_DIR, 'OnDeviceModelContract.kt'), 'utf8');
const SWIFT_CONTRACT = readFileSync(
  join(__dirname, '../../../modules/kilo-apple-model/ios/OnDeviceModelContract.swift'),
  'utf8'
);
const PROMPT_BACKEND = readFileSync(join(ANDROID_DIR, 'PromptBackend.kt'), 'utf8');
const MLKIT_BACKEND = readFileSync(join(ANDROID_DIR, 'MlKitPromptBackend.kt'), 'utf8');
const ANDROID_MODULE = readFileSync(join(ANDROID_DIR, 'KiloAndroidModelModule.kt'), 'utf8');
const APPLE_SOURCE = readFileSync(APPLE_MODULE, 'utf8');
const NATIVE_CLIENT = readFileSync(join(CHAT_DIR, 'native-model-client.ts'), 'utf8');
const NATIVE_ERROR = readFileSync(join(CHAT_DIR, 'native-model-error.ts'), 'utf8');
const LOCAL_MODELS = readFileSync(join(CHAT_DIR, 'local-models.ts'), 'utf8');
const GGUF_MODELS = readFileSync(join(CHAT_DIR, 'gguf-models.ts'), 'utf8');

function upperSnake(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

function pascal(value: string): string {
  return value
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function capitalized(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function segment(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start, `${from} is missing`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end, `${to} is missing after ${from}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

function kotlinConstants(
  source: string
): Record<'STATUS' | 'KEY' | 'REASON', Record<string, string>> {
  const found: Record<'STATUS' | 'KEY' | 'REASON', Record<string, string>> = {
    STATUS: {},
    KEY: {},
    REASON: {},
  };
  for (const match of source.matchAll(
    /^\s*const val (STATUS|KEY|REASON)_([A-Z0-9_]+) = "([^"]+)"$/gm
  )) {
    const [, prefix, suffix, value] = match;
    if (prefix !== undefined && suffix !== undefined && value !== undefined) {
      found[prefix as 'STATUS' | 'KEY' | 'REASON'][suffix] = value;
    }
  }
  return found;
}

function swiftConstants(
  source: string
): Record<'status' | 'key' | 'reason', Record<string, string>> {
  const found: Record<'status' | 'key' | 'reason', Record<string, string>> = {
    status: {},
    key: {},
    reason: {},
  };
  for (const match of source.matchAll(
    /^\s*static let (status|key|reason)([A-Za-z0-9]+) = "([^"]+)"$/gm
  )) {
    const [, prefix, suffix, value] = match;
    if (prefix !== undefined && suffix !== undefined && value !== undefined) {
      found[prefix as 'status' | 'key' | 'reason'][suffix] = value;
    }
  }
  return found;
}

describe('on-device model contract manifest', () => {
  it('drives the TypeScript contract constants', () => {
    expect(ON_DEVICE_STATUS).toEqual(
      Object.fromEntries(manifest.availabilityStatuses.map(value => [value, value]))
    );
    expect(ON_DEVICE_AVAILABILITY_KEYS).toEqual(manifest.availabilityKeys);
    expect(ON_DEVICE_OPTIONAL_BOOLEAN_DEFAULTS).toEqual(
      Object.fromEntries(
        manifest.optionalBooleanDefaults.map(({ key, absentEquals }) => [key, absentEquals])
      )
    );
    expect(ON_DEVICE_MODEL_REASONS).toEqual(
      Object.fromEntries(manifest.reasons.map(value => [value, value]))
    );
    expect(TS_CONTRACT).toContain(
      'Generated from apps/mobile/src/lib/chat/on-device-model-contract.json'
    );
  });

  it('generates Kotlin contract constants with identical runtime values', () => {
    expect(kotlinConstants(KOTLIN_CONTRACT)).toEqual({
      STATUS: Object.fromEntries(
        manifest.availabilityStatuses.map(value => [upperSnake(value), value])
      ),
      KEY: Object.fromEntries(manifest.availabilityKeys.map(value => [upperSnake(value), value])),
      REASON: Object.fromEntries(manifest.reasons.map(value => [upperSnake(value), value])),
    });
    expect(KOTLIN_CONTRACT).toContain('optionalBooleanAbsentEqualsFalse');
    expect(KOTLIN_CONTRACT).toContain('strictOptionalBooleanKeys');
  });

  it('generates Swift contract constants with identical runtime values', () => {
    expect(swiftConstants(SWIFT_CONTRACT)).toEqual({
      status: Object.fromEntries(
        manifest.availabilityStatuses.map(value => [capitalized(value), value])
      ),
      key: Object.fromEntries(manifest.availabilityKeys.map(value => [capitalized(value), value])),
      reason: Object.fromEntries(manifest.reasons.map(value => [pascal(value), value])),
    });
    expect(SWIFT_CONTRACT).toContain('optionalBooleanAbsentEqualsFalse');
    expect(SWIFT_CONTRACT).toContain('strictOptionalBooleanKeys');
  });
});

describe('canonical availability contract consumers', () => {
  it('declares every contract availability key on NativeAvailability', () => {
    for (const key of manifest.availabilityKeys) {
      expect(NATIVE_CLIENT).toContain(`readonly ${key}`);
    }
    expect(NATIVE_CLIENT).toContain('readonly maxInputTokens?: number;');
  });

  it('uses contract reason constants instead of raw literals in native sources', () => {
    for (const source of [PROMPT_BACKEND, MLKIT_BACKEND, ANDROID_MODULE, APPLE_SOURCE]) {
      for (const reason of manifest.reasons) {
        expect(source).not.toContain(`"${reason}"`);
      }
    }
    for (const source of [PROMPT_BACKEND, MLKIT_BACKEND, ANDROID_MODULE]) {
      expect(source).not.toMatch(/ModelFailure\("[a-z_]+"\)/);
      expect(source).not.toMatch(/unavailableAvailability\("[a-z_]+"/);
    }
    const classifySource = segment(MLKIT_BACKEND, 'override fun classify(', 'override fun close()');
    expect(classifySource).toContain('OnDeviceModelContract.REASON_PROVIDER_ERROR');
    expect(classifySource).not.toMatch(/-> "[a-z_]+"/);
    const statusNameSource = segment(
      MLKIT_BACKEND,
      'private fun statusName(',
      '\n  internal companion object'
    );
    expect(statusNameSource).toContain('OnDeviceModelContract.STATUS_AVAILABLE');
    expect(statusNameSource).not.toMatch(/"[a-z]+"/);
  });

  it('uses contract constants in the Swift availability payload and both OS branches', () => {
    const availabilitySource = segment(APPLE_SOURCE, 'func availability()', 'func countTokens(');
    const appleKeys = [
      'status',
      'reason',
      'modelId',
      'contextWindow',
      'maxOutputTokens',
      'systemInstructions',
      'tokenCounting',
      'images',
      'tools',
      'accounting',
    ];
    for (const key of appleKeys) {
      expect(availabilitySource).toContain(`OnDeviceModelContract.key${capitalized(key)}`);
    }
    expect(availabilitySource).toContain('OnDeviceModelContract.statusAvailable');
    expect(availabilitySource).toContain('OnDeviceModelContract.statusUnavailable');
    expect(availabilitySource).toContain('OnDeviceModelContract.keyImages: false');
    expect(availabilitySource).not.toMatch(/"[A-Za-z_]+"/);
    const mlkitAvailability = segment(
      MLKIT_BACKEND,
      'override suspend fun availability()',
      'override suspend fun download('
    );
    expect(mlkitAvailability).toContain('OnDeviceModelContract.KEY_MAX_INPUT_TOKENS');
    expect(mlkitAvailability).not.toMatch(/ModelFailure\("[a-z_]+"\)/);
  });

  it('uses contract constants in TypeScript availability readers', () => {
    expect(NATIVE_CLIENT).not.toMatch(/nativeModelFailure\('[a-z_]+'/);
    expect(NATIVE_CLIENT).not.toContain("=== 'available'");
    expect(LOCAL_MODELS).not.toContain("status: '");
    expect(LOCAL_MODELS).not.toContain("reason: '");
    expect(GGUF_MODELS).not.toContain("status: '");
    expect(GGUF_MODELS).not.toContain("reason: '");
    expect(NATIVE_ERROR).not.toMatch(/availability\.status === '/);
    const reasonsSource = segment(NATIVE_ERROR, 'const NATIVE_REASONS = {', '} as const satisfies');
    expect(reasonsSource).toContain('[ON_DEVICE_MODEL_REASONS.');
    expect(reasonsSource).not.toMatch(/^ {2}[a-z_]+:/m);
    expect(NATIVE_ERROR).toContain(
      'satisfies Partial<Record<OnDeviceModelReason, NativeReasonEntry>>'
    );
  });
});

describe('sameAvailability', () => {
  const base = {
    status: ON_DEVICE_STATUS.available,
    modelId: 'model',
    contextWindow: 4096,
    maxOutputTokens: 1024,
    systemInstructions: true,
  } as const;

  it('iterates the canonical keys without allocating Object.keys sets', () => {
    const source = segment(
      LOCAL_MODELS,
      'export function sameAvailability(',
      '\nfunction systemModelProvider'
    );
    expect(source).toContain('ON_DEVICE_AVAILABILITY_KEYS');
    expect(source).not.toContain('Object.keys');
  });

  it('treats absent images, tools, and accounting as false', () => {
    expect(sameAvailability(base, { ...base })).toBe(true);
    expect(
      sameAvailability(base, { ...base, images: false, tools: false, accounting: false })
    ).toBe(true);
    expect(sameAvailability({ ...base, images: false }, { ...base, images: true })).toBe(false);
  });

  it('compares tokenCounting strictly', () => {
    expect(sameAvailability(base, { ...base, tokenCounting: false })).toBe(false);
    expect(
      sameAvailability({ ...base, tokenCounting: false }, { ...base, tokenCounting: false })
    ).toBe(true);
  });

  it('compares maxInputTokens and every other canonical field strictly', () => {
    expect(sameAvailability(base, { ...base, maxInputTokens: 3999 })).toBe(false);
    expect(
      sameAvailability({ ...base, maxInputTokens: 3999 }, { ...base, maxInputTokens: 3999 })
    ).toBe(true);
    expect(sameAvailability(base, { ...base, contextWindow: 2048 })).toBe(false);
    expect(sameAvailability(base, { ...base, reason: ON_DEVICE_MODEL_REASONS.busy })).toBe(false);
    expect(sameAvailability(base, { ...base, maxImages: 1 })).toBe(false);
  });
});
