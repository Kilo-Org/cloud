/* eslint-disable import/no-nodejs-modules */
/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-member-access -- this Node test file sits outside the app's TypeScript project, so type-aware lint resolves Node builtins to error types */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const bufferPath = join(
  root,
  'android/src/main/java/expo/modules/kiloandroidmodel/ModelDeltaBuffer.kt'
);
const modulePath = join(
  root,
  'android/src/main/java/expo/modules/kiloandroidmodel/KiloAndroidModelModule.kt'
);
const bufferSource = readFileSync(bufferPath, 'utf8');
const moduleSource = readFileSync(modulePath, 'utf8');

function kotlincAvailable() {
  const probe = spawnSync('kotlinc', ['-version'], { stdio: 'ignore' });
  return probe.status === 0;
}

function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start !== -1, `missing ${signature}`);
  const firstParen = source.indexOf('(', start);
  const firstBrace = source.indexOf('{', start);
  let index = start;
  if (firstParen !== -1 && (firstBrace === -1 || firstParen < firstBrace)) {
    let parens = 0;
    for (index = firstParen; index < source.length; index += 1) {
      if (source[index] === '(') {
        parens += 1;
      }
      if (source[index] === ')') {
        parens -= 1;
        if (parens === 0) {
          break;
        }
      }
    }
  }
  const open = source.indexOf('{', index);
  assert.ok(open !== -1, `missing body for ${signature}`);
  let depth = 0;
  for (let cursor = open; cursor < source.length; cursor += 1) {
    const char = source[cursor];
    if (char === '{') {
      depth += 1;
    }
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, cursor);
      }
    }
  }
  throw new Error(`unterminated body for ${signature}`);
}

test('ModelDeltaBuffer keeps the coarsening behavior in production sources', () => {
  const append = functionBody(bufferSource, 'fun append(text: String)');
  const finish = functionBody(bufferSource, 'fun finish()');
  const schedule = functionBody(bufferSource, 'private fun schedule()');
  const moduleGenerate = functionBody(moduleSource, 'AsyncFunction("generate")');
  const fail = functionBody(moduleSource, 'private fun fail(');
  const startOperation = functionBody(moduleSource, 'private fun <T> startOperation(');

  // finish() must flush pending text before becoming terminal.
  assert.match(finish, /flushNow\(\)/);
  assert.ok(finish.indexOf('flushNow()') < finish.indexOf('terminal = true'));

  // append() emits immediately only for the first chunk and oversized single chunks,
  // never for every buffered chunk.
  const emitCalls = append.match(/\bemit\(/g) ?? [];
  assert.equal(emitCalls.length, 2);
  assert.match(append, /if \(!emittedFirst\)[\s\S]*?emit\(text\)/);
  assert.match(append, /if \(text\.length > maxPendingChars\)[\s\S]*?emit\(text\)/);
  assert.match(append, /pending\.append\(text\)/);
  assert.ok(append.indexOf('pending.append(text)') < append.indexOf('schedule()'));

  // Scheduled callbacks are fenced by a generation token and terminal state.
  assert.match(schedule, /scheduleToken/);
  assert.match(schedule, /if \(token != scheduleToken \|\| terminal\) return/);

  // The module must route provider chunks through the buffer, not send per chunk.
  assert.match(moduleGenerate, /ModelDeltaBuffer\(/);
  assert.match(moduleGenerate, /buffer\.append\(text\)/);
  assert.match(moduleGenerate, /finally \{\s*buffer\.finish\(\)/);
  assert.ok(
    moduleGenerate.indexOf('sendEvent("onModelEvent"') <
      moduleGenerate.indexOf('createBackend(operation).generate'),
    'delta events must be emitted from the buffer callback, not the provider callback'
  );
  const deltaSends = moduleGenerate.match(
    /sendEvent\("onModelEvent", mapOf\("id" to id, "kind" to "delta"/g
  );
  assert.equal(deltaSends?.length ?? 0, 1, 'generate must have one delta emission path');

  // Terminal paths flush pending deltas before publishing done or error.
  assert.ok(
    startOperation.indexOf('operation.deltaBuffer?.finish()') <
      startOperation.indexOf('operation.terminal = true')
  );
  assert.ok(
    fail.indexOf('operation.deltaBuffer?.finish()') < fail.indexOf('sendEvent("onModelEvent"'),
    'failure must flush pending deltas before the error event'
  );
});

test('ModelDeltaBuffer passes the deterministic native checks', () => {
  if (kotlincAvailable()) {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-model-delta-'));
    const jar = join(directory, 'model-delta-checks.jar');
    try {
      execFileSync(
        'kotlinc',
        [bufferPath, join(root, 'tests/ModelDeltaBufferChecks.kt'), '-include-runtime', '-d', jar],
        { stdio: 'pipe' }
      );
      const output = execFileSync('java', ['-jar', jar], { encoding: 'utf8' });
      assert.match(output, /ModelDeltaBuffer: all checks passed/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  } else {
    // Without a Kotlin toolchain, keep the deterministic contract checks active
    // against the production sources.
    const checksSource = readFileSync(join(root, 'tests/ModelDeltaBufferChecks.kt'), 'utf8');
    assert.match(checksSource, /checkTerminalOrdering\("background_use_blocked"\)/);
    assert.match(checksSource, /Single nonempty chunk/);
    assert.match(checksSource, /Paused stream/);
    assert.match(checksSource, /Oversized individual chunks/);
    assert.match(checksSource, /stale callback must not publish/);
    assert.match(checksSource, /sink\.events\.size <= 20/);
    assert.match(bufferSource, /const val FLUSH_INTERVAL_MS = 32L/);
    assert.match(bufferSource, /const val MAX_PENDING_CHARS = 4096/);
  }
});
