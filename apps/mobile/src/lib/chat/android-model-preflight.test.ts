/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin backend from disk, the only place its preflight concurrency contract is observable under vitest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const BACKEND_SOURCE = readFileSync(
  join(
    __dirname,
    '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel/MlKitPromptBackend.kt'
  ),
  'utf8'
);

function segment(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start, `${from} is missing from the backend`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end, `${to} is missing after ${from}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

const GENERATE = segment(
  BACKEND_SOURCE,
  'override suspend fun generate(',
  'private suspend fun requireAvailable()'
);

describe('MlKitPromptBackend preflight concurrency', () => {
  it('starts availability, metadata, decoding, and token counting concurrently', () => {
    expect(GENERATE).toMatch(/\b(?:supervisorScope|coroutineScope)\s*\{/);
    expect(GENERATE).toContain('val availability = async { requireAvailable() }');
    expect(GENERATE).toContain('val decodedImage = async { imageOf(request) }');
    expect(GENERATE).toContain('val limit = async { model.getTokenLimit() }');
    expect(GENERATE).toMatch(/val counted = async \{[\s\S]*decodedImage\.await\(\)/);
    expect(GENERATE).toMatch(
      /val counted = async \{[\s\S]*model\.countTokens\(nativeRequest\(request, request\.maxTokens, decoded\)\)/
    );
  });

  it('launches all four preflight coroutines before awaiting any of them', () => {
    const scope = segment(GENERATE, 'supervisorScope {', 'val room =');
    const firstAwait = scope.indexOf('.await()');
    expect(firstAwait).toBeGreaterThan(-1);
    const launchCount = (scope.slice(0, firstAwait).match(/\basync\s*\{/g) ?? []).length;
    expect(launchCount).toBe(4);
  });

  it('awaits availability first so status failures win over speculative failures', () => {
    const scope = segment(GENERATE, 'supervisorScope {', 'val room =');
    const availabilityAwait = scope.indexOf('availability.await()');
    const results = scope.indexOf('Triple(decodedImage.await(), counted.await(), limit.await())');
    expect(availabilityAwait, 'availability.await() is missing from preflight').toBeGreaterThan(-1);
    expect(results, 'preflight result await is missing').toBeGreaterThan(availabilityAwait);
    expect(
      scope.slice(availabilityAwait, results),
      'speculative preflight results must not be awaited before availability'
    ).not.toMatch(/\b(?:decodedImage|counted|limit)\.await\(\)/);
  });

  it('keeps the token budget and context limit semantics', () => {
    expect(GENERATE).toContain('val room = tokenLimit.toLong() - inputTokens');
    expect(GENERATE).toContain('inputTokens > MAX_INPUT_TOKENS || room < 1');
    expect(GENERATE).toContain('throw ModelFailure("context_exceeded")');
    expect(GENERATE).toContain('minOf(request.maxTokens.toLong(), room).toInt()');
  });

  it('streams only after structured preflight completes', () => {
    const preflightEnd = GENERATE.indexOf('val room =');
    const streamStart = GENERATE.indexOf('model.generateContentStream(');
    expect(preflightEnd).toBeGreaterThan(-1);
    expect(streamStart).toBeGreaterThan(preflightEnd);
    expect(GENERATE).toContain(
      'return mapOf("stop" to stop, "inputTokens" to inputTokens, "usageSource" to "counted")'
    );
  });
});
