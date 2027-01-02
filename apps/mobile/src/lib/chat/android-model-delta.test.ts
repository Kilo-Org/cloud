/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the Kotlin module and coalescer from disk, the only place the native coalescing contract is observable under vitest */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const MODULE_DIR = join(
  __dirname,
  '../../../modules/kilo-android-model/android/src/main/java/expo/modules/kiloandroidmodel'
);
const MODULE_SOURCE = readFileSync(join(MODULE_DIR, 'KiloAndroidModelModule.kt'), 'utf8');
const COALESCER_SOURCE = readFileSync(join(MODULE_DIR, 'DeltaCoalescer.kt'), 'utf8');

function segment(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  expect(start, `${from} is missing`).toBeGreaterThan(-1);
  const end = source.indexOf(to, start);
  expect(end, `${to} is missing after ${from}`).toBeGreaterThan(start);
  return source.slice(start, end);
}

const GENERATE = segment(MODULE_SOURCE, 'AsyncFunction("generate")', 'AsyncFunction("cancel")');
const START_OPERATION = segment(
  MODULE_SOURCE,
  'private fun <T> startOperation(',
  'private suspend fun availability()'
);
const FAIL = segment(MODULE_SOURCE, 'private fun fail(', 'private fun close(');

describe('Android model delta coalescing', () => {
  it('routes streamed chunks through appendDelta instead of per-chunk bridge events', () => {
    expect(GENERATE).toContain('appendDelta(operation, text)');
    expect(GENERATE).not.toContain('"kind" to "delta"');
    expect(GENERATE).not.toMatch(/sendEvent\("onModelEvent"[^)]*"delta"/);
  });

  it('keeps the coalescing timer and generation per operation on the main scope', () => {
    const operation = segment(MODULE_SOURCE, 'private class Operation(', '\n  )\n}');
    expect(operation).toContain('val deltaCoalescer: DeltaCoalescer = DeltaCoalescer()');
    expect(operation).toContain('var deltaFlushJob: Job? = null');
    expect(operation).toContain('var deltaFlushGeneration: Long = 0L');
    expect(MODULE_SOURCE).toContain('scope.launch {');
    expect(MODULE_SOURCE).toContain('delay(DeltaCoalescer.COALESCE_INTERVAL_MS)');
  });

  it('flushes pending deltas before completing on normal termination', () => {
    const success = segment(
      START_OPERATION,
      'if (!operation.terminal) {',
      '} catch (error: CancellationException)'
    );
    const terminal = success.indexOf('operation.terminal = true');
    const flush = success.indexOf('flushPendingDelta(operation)');
    const complete = success.indexOf('complete(result)');
    expect(terminal).toBeGreaterThan(-1);
    expect(flush).toBeGreaterThan(terminal);
    expect(complete).toBeGreaterThan(flush);
  });

  it('flushes pending deltas for provider errors but discards them on cancel and stop', () => {
    const providerFailure = segment(START_OPERATION, '} catch (error: Exception) {', '} finally {');
    expect(providerFailure).toContain('flushPending = true');
    const decision = FAIL.indexOf('flushPendingDelta(operation)');
    const discard = FAIL.indexOf('cancelPendingDelta(operation)');
    const errorEvent = FAIL.indexOf('"kind" to "error"');
    expect(decision).toBeGreaterThan(-1);
    expect(discard).toBeGreaterThan(decision);
    expect(errorEvent).toBeGreaterThan(discard);
    expect(FAIL).toContain(
      'if (flushPending) flushPendingDelta(operation) else cancelPendingDelta(operation)'
    );
    const cancelExit = segment(
      START_OPERATION,
      '} catch (error: CancellationException) {',
      '} catch (error: Exception)'
    );
    expect(cancelExit).not.toContain('flushPending = true');
    const stop = segment(MODULE_SOURCE, 'private fun stopActive(', 'private fun fail(');
    expect(stop).toContain('fail(operation, reason)');
    expect(stop).not.toContain('flushPending');
    const cleanup = segment(START_OPERATION, '} finally {', '\n    }\n  }');
    expect(cleanup).toContain('cancelPendingDelta(operation)');
    expect(cleanup.indexOf('cancelPendingDelta(operation)')).toBeLessThan(
      cleanup.indexOf('close(operation)')
    );
  });

  it('cancels the timer and clears pending text on cancellation', () => {
    const cancelPending = segment(
      MODULE_SOURCE,
      'private fun cancelPendingDelta(',
      'private fun close('
    );
    expect(cancelPending).toMatch(/deltaCoalescer\.cancel\(\)/);
    expect(cancelPending).toMatch(/deltaFlushGeneration\+\+/);
    expect(cancelPending).toMatch(/deltaFlushJob\?\.cancel\(\)/);
    expect(cancelPending).toMatch(/deltaFlushJob = null/);
  });

  it('bounds the coalescer buffer and preserves whole chunks across flushes', () => {
    expect(COALESCER_SOURCE).toContain('const val COALESCE_INTERVAL_MS = 30L');
    expect(COALESCER_SOURCE).toContain('const val MAX_BUFFERED_CHARS = 4096');
    expect(COALESCER_SOURCE).toContain('private val pending = StringBuilder()');
    expect(COALESCER_SOURCE).toContain('pending.setLength(0)');
    expect(COALESCER_SOURCE).toContain('val room = maxBufferedChars - pending.length');
    expect(COALESCER_SOURCE).toContain('length >= maxBufferedChars');
    expect(COALESCER_SOURCE).toContain('length == room');
    expect(COALESCER_SOURCE).toContain('length > room');
    expect(COALESCER_SOURCE).toContain('flushScheduled = true');
    expect(COALESCER_SOURCE).not.toMatch(/com\.google\.mlkit/);
    expect(MODULE_SOURCE).not.toMatch(/com\.google\.mlkit/);
  });

  it('preserves the JS-facing event contract and API-24 boundary', () => {
    expect(MODULE_SOURCE).toContain('Events("onModelEvent", "onModelDownload")');
    expect(MODULE_SOURCE).toContain('mapOf("id" to id, "kind" to "done")');
    expect(MODULE_SOURCE).toContain('mapOf("id" to id, "kind" to "error", "reason" to reason)');
    expect(MODULE_SOURCE).toContain('Build.VERSION.SDK_INT < 26');
  });
});
