/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin backend from disk, the only place its preflight concurrency contract is observable under vitest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const MODULE_DIR = join(
  __dirname,
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel'
);
const BACKEND_SOURCE = readFileSync(join(MODULE_DIR, 'MlKitPromptBackend.kt'), 'utf8');
const PREFLIGHT_SOURCE = readFileSync(join(MODULE_DIR, 'Preflight.kt'), 'utf8');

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
  it('passes availability, decoding, counting, and token limits to the preflight runner', () => {
    expect(GENERATE).toContain('val (image, inputTokens, tokenLimit) = runPreflight(');
    expect(GENERATE).toContain('availability = { requireAvailable() }');
    expect(GENERATE).toContain('decode = { imageOf(request) }');
    expect(GENERATE).toContain('limit = { model.getTokenLimit() }');
    const count = segment(GENERATE, 'count = { decoded ->', 'limit = {');
    expect(count).toContain(
      'model.countTokens(nativeRequest(request, request.maxTokens, decoded)).totalTokens'
    );
  });

  it('launches availability and each speculative call before awaiting them', () => {
    expect(PREFLIGHT_SOURCE).toContain('val readiness = async { availability() }');
    expect(PREFLIGHT_SOURCE).toContain('val decoded = async {');
    expect(PREFLIGHT_SOURCE).toContain('val limitValue = async {');
    expect(PREFLIGHT_SOURCE).toContain('val counted = async {');
    expect(PREFLIGHT_SOURCE).toMatch(
      /val decoded = async \{\s*capture \{\s*readiness\.await\(\)\s*decode\(\)/
    );
    expect(PREFLIGHT_SOURCE).toMatch(
      /val limitValue = async \{\s*capture \{\s*readiness\.await\(\)\s*limit\(\)/
    );
  });

  it('keeps counted token work inside its own coroutine and gated on availability', () => {
    const counted = segment(PREFLIGHT_SOURCE, 'val counted = async {', '\n  readiness.await()');
    expect(counted).toContain('capture {');
    expect(counted).toContain('readiness.await()');
    expect(counted).toContain('count(decoded.await().getOrThrow())');
    expect(counted).not.toContain('model.countTokens');
  });

  it('awaits availability before validating speculatively captured results', () => {
    const scope = segment(PREFLIGHT_SOURCE, 'supervisorScope {', 'private suspend fun');
    const availabilityAwait = scope.indexOf('\n  readiness.await()\n');
    const results = scope.indexOf(
      'Triple(decoded.await().getOrThrow(), counted.await().getOrThrow(), limitValue.await().getOrThrow())'
    );
    expect(availabilityAwait, 'availability.await() is missing from preflight').toBeGreaterThan(-1);
    expect(results, 'preflight result await is missing').toBeGreaterThan(availabilityAwait);
    expect(
      scope.slice(availabilityAwait, results),
      'speculative preflight results must not be awaited before availability'
    ).not.toMatch(/\b(?:decoded|counted|limitValue)\.await\(\)/);
  });

  it('keeps the token budget and context limit semantics', () => {
    expect(GENERATE).toContain('val room = tokenLimit.toLong() - inputTokens');
    expect(GENERATE).toContain('inputTokens > MAX_INPUT_TOKENS || room < 1');
    expect(GENERATE).toContain('throw ModelFailure(OnDeviceModelContract.REASON_CONTEXT_EXCEEDED)');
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
