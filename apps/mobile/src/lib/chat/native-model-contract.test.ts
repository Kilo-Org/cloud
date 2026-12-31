/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads native module sources from disk to guard cross-language contract parity */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  NATIVE_AVAILABILITY_KEYS,
  NATIVE_MODEL_REASONS,
  NATIVE_MODEL_STATUSES,
  type NativeAvailability,
  sameAvailability,
  unavailableAvailability,
} from './native-model-contract';

const ANDROID_DIR = join(
  __dirname,
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel'
);
const KOTLIN_BACKEND = readFileSync(join(ANDROID_DIR, 'PromptBackend.kt'), 'utf8');
const KOTLIN_MLKIT = readFileSync(join(ANDROID_DIR, 'MlKitPromptBackend.kt'), 'utf8');
const SWIFT_MODULE = readFileSync(
  join(__dirname, '../../../modules/kilo-apple-model/ios/KiloAppleModelModule.swift'),
  'utf8'
);

const CANONICAL_KEYS = [
  'status',
  'reason',
  'modelId',
  'contextWindow',
  'maxOutputTokens',
  'systemInstructions',
  'tokenCounting',
  'images',
  'maxImages',
  'tools',
  'accounting',
] as const;

function kotlinConstants(source: string, objectName: string): string[] {
  const match = new RegExp(`internal object ${objectName} \\{([\\s\\S]*?)\\n\\}`).exec(source);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(`${objectName} is missing from the Kotlin contract`);
  }
  return [...body.matchAll(/const val \w+ = "([^"]+)"/g)].flatMap(entry =>
    entry[1] === undefined ? [] : [entry[1]]
  );
}

function swiftConstants(source: string, enumName: string): string[] {
  const match = new RegExp(`private enum ${enumName} \\{([\\s\\S]*?)\\n\\}`).exec(source);
  const body = match?.[1];
  if (body === undefined) {
    throw new Error(`${enumName} is missing from the Swift contract`);
  }
  return [...body.matchAll(/static let \w+ = "([^"]+)"/g)].flatMap(entry =>
    entry[1] === undefined ? [] : [entry[1]]
  );
}

function segment(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start, `${from} is missing`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end, `${to} is missing after ${from}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('native availability contract', () => {
  const base: NativeAvailability = {
    status: NATIVE_MODEL_STATUSES.available,
    reason: NATIVE_MODEL_REASONS.busy,
    modelId: 'model',
    contextWindow: 2048,
    maxOutputTokens: 512,
    systemInstructions: true,
    tokenCounting: true,
    images: true,
    maxImages: 1,
    tools: true,
    accounting: true,
  };

  const changed: Record<keyof NativeAvailability, NativeAvailability> = {
    status: { ...base, status: NATIVE_MODEL_STATUSES.unavailable },
    reason: { ...base, reason: NATIVE_MODEL_REASONS.cancelled },
    modelId: { ...base, modelId: 'other-model' },
    contextWindow: { ...base, contextWindow: 4096 },
    maxOutputTokens: { ...base, maxOutputTokens: 1024 },
    systemInstructions: { ...base, systemInstructions: false },
    tokenCounting: { ...base, tokenCounting: false },
    images: { ...base, images: false },
    maxImages: { ...base, maxImages: 2 },
    tools: { ...base, tools: false },
    accounting: { ...base, accounting: false },
  };

  it('compares every availability key, including accounting', () => {
    expect(sameAvailability(base, { ...base })).toBe(true);
    expect(sameAvailability(base, { ...base, accounting: false })).toBe(false);
    for (const key of CANONICAL_KEYS) {
      expect(sameAvailability(base, changed[key]), `${key} change was ignored`).toBe(false);
    }
  });

  it('declares every canonical availability key exhaustively', () => {
    expect(Object.keys(NATIVE_AVAILABILITY_KEYS)).toEqual([...CANONICAL_KEYS]);
    expect(NATIVE_AVAILABILITY_KEYS.accounting).toBe(true);
  });

  it('builds the canonical unavailable payload without maxInputTokens', () => {
    const unavailable = unavailableAvailability(NATIVE_MODEL_REASONS.checkFailed);
    expect(unavailable).toEqual({
      status: NATIVE_MODEL_STATUSES.unavailable,
      reason: NATIVE_MODEL_REASONS.checkFailed,
      modelId: '',
      contextWindow: 0,
      maxOutputTokens: 0,
      systemInstructions: false,
      tokenCounting: false,
      images: false,
      tools: false,
      accounting: false,
    });
    expect(unavailable).not.toHaveProperty('maxInputTokens');
    expect(
      unavailableAvailability(NATIVE_MODEL_REASONS.unsupportedOs, NATIVE_MODEL_STATUSES.available)
    ).toMatchObject({
      status: NATIVE_MODEL_STATUSES.available,
      reason: NATIVE_MODEL_REASONS.unsupportedOs,
      tokenCounting: false,
      images: false,
      tools: false,
      accounting: false,
    });
  });

  it('keeps TypeScript, Kotlin, and Swift status and reason values aligned', () => {
    expect(kotlinConstants(KOTLIN_BACKEND, 'ModelStatus').sort()).toEqual(
      Object.values(NATIVE_MODEL_STATUSES).sort()
    );
    expect(swiftConstants(SWIFT_MODULE, 'AppleModelStatus').sort()).toEqual(
      Object.values(NATIVE_MODEL_STATUSES).sort()
    );
    expect(kotlinConstants(KOTLIN_BACKEND, 'ModelReason').sort()).toEqual(
      Object.values(NATIVE_MODEL_REASONS).sort()
    );
    expect(swiftConstants(SWIFT_MODULE, 'AppleModelReason').sort()).toEqual(
      Object.values(NATIVE_MODEL_REASONS).sort()
    );
  });

  it('keeps native availability payload keys aligned without maxInputTokens drift', () => {
    const kotlinUnavailable = segment(
      KOTLIN_BACKEND,
      'internal fun unavailableAvailability(',
      'internal data class ModelImage'
    );
    for (const key of CANONICAL_KEYS.filter(entry => entry !== 'maxImages')) {
      expect(kotlinUnavailable, `Kotlin unavailable payload omits ${key}`).toContain(`"${key}" to`);
    }

    const kotlinAvailable = segment(
      KOTLIN_MLKIT,
      'override suspend fun availability(',
      'override suspend fun download('
    );
    expect(kotlinAvailable).not.toContain('maxInputTokens');
    expect(kotlinAvailable).toContain('minOf(model.getTokenLimit(), MAX_INPUT_TOKENS + 1)');
    for (const key of CANONICAL_KEYS) {
      const marker = key === 'reason' ? `"${key}"` : `"${key}" to`;
      expect(kotlinAvailable, `Kotlin availability payload omits ${key}`).toContain(marker);
    }

    expect(SWIFT_MODULE).not.toContain('maxInputTokens');
    const swiftAvailability = segment(
      SWIFT_MODULE,
      'func availability() -> [String: Any] {',
      'func countTokens('
    );
    const swiftUnsupported = segment(
      swiftAvailability,
      'guard #available(iOS 26.0, *) else {',
      'let model = SystemLanguageModel.default'
    );
    const swiftAvailable = segment(
      swiftAvailability,
      'var result: [String: Any] = [',
      'return result'
    );
    for (const payload of [swiftUnsupported, swiftAvailable]) {
      expect(payload).toContain('"accounting": true');
      for (const key of CANONICAL_KEYS.filter(entry => entry !== 'maxImages')) {
        expect(payload, `Swift availability payload omits ${key}`).toContain(`"${key}"`);
      }
    }
    expect(swiftUnsupported).toContain('"tokenCounting": false');
    expect(swiftAvailable).toContain('"tokenCounting": false');
    expect(swiftAvailable).toContain(
      'if #available(iOS 26.4, *) { result["tokenCounting"] = true }'
    );
    expect(swiftAvailable).toContain('AppleModelBudget.outputCeiling');
  });
});
