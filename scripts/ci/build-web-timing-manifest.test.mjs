import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { buildTimingManifest, readRecords } from './build-web-timing-manifest.mjs';
import { createExecutionRecordEmitter } from './execution-record.mjs';

const SCRIPT = fileURLToPath(new URL('./build-web-timing-manifest.mjs', import.meta.url));
const UNIT = 'apps/web/src/lib/a.test.ts';
const OTHER = 'apps/web/src/lib/b.test.ts';
const ROUTER = 'apps/web/src/routers/r.test.ts';

const record = (file, runId, durationMs, overrides = {}) => ({
  runner: 'jest',
  project: 'apps/web',
  event: 'merge_group',
  runId,
  runAttempt: '1',
  commandId: 'web-test:apps/web:1:attempt1',
  variant: 'default',
  attempt: 1,
  status: 'passed',
  recovery: 'none',
  failureFingerprint: null,
  commandDurationMs: null,
  file,
  durationMs,
  ...overrides,
});
const observed = (file, durations) =>
  durations.map((durationMs, index) => record(file, `run-${index}`, durationMs));
const build = (records, options = {}) =>
  buildTimingManifest(records, { fileExists: () => true, ...options });

test('stores the median per file and per path class, independent of record order', () => {
  const records = [
    ...observed(ROUTER, [6000, 9000, 7000]),
    ...observed(OTHER, [1000, 4000, 2000, 3000]),
    ...observed(UNIT, [500, 100_000, 600]),
  ];
  const { manifest, stats } = build(records);
  assert.deepEqual(manifest, {
    schema: 'web-jest-timing-manifest-v1',
    classMediansMs: { 1: 1550, 3: 2500, 4: 7000, 8: 4400 },
    files: { [UNIT]: 600, [OTHER]: 2500, [ROUTER]: 7000 },
  });
  assert.equal(
    JSON.stringify(build([...records].reverse()).manifest),
    JSON.stringify(manifest)
  );
  assert.deepEqual(stats.observationsPerFile, { min: 3, median: 3, max: 4 });
});

for (const [name, overrides] of Object.entries({
  'second attempts': { attempt: 2 },
  'failed files': { status: 'failed' },
  'pull request runs': { event: 'pull_request' },
  'other projects': { project: 'apps/mobile' },
  'other runners': { runner: 'vitest' },
  'records without a duration': { durationMs: null },
})) {
  test(`ignores ${name}`, () => {
    const ignored = [7, 8, 9, 10].map(run => record(UNIT, `run-${run}`, 90_000, overrides));
    const { manifest } = build([...observed(UNIT, [1000, 1000, 1000]), ...ignored]);
    assert.equal(manifest.files[UNIT], 1000);
  });
}

test('counts a record once when two inputs hold the same job log', () => {
  const twice = [...observed(UNIT, [1000, 2000]), ...observed(UNIT, [1000, 2000])];
  const { manifest, stats } = build([...twice, ...observed(OTHER, [1, 1, 1])]);
  assert.equal(manifest.files[UNIT], undefined);
  assert.equal(stats.underObserved, 1);
});

test('drops files that no longer exist', () => {
  const { manifest, stats } = build(
    [...observed(UNIT, [1000, 1000, 1000]), ...observed(OTHER, [1000, 1000, 1000])],
    { fileExists: file => file !== OTHER }
  );
  assert.deepEqual(Object.keys(manifest.files), [UNIT]);
  assert.equal(stats.missing, 1);
});

test('clamps durations at both ends', () => {
  const { manifest } = build([
    ...observed(UNIT, [0, 0, 0]),
    ...observed(OTHER, [900_000, 900_000, 900_000]),
  ]);
  assert.deepEqual(manifest.files, { [UNIT]: 50, [OTHER]: 300_000 });
});

test('refuses to produce an empty manifest', () => {
  assert.throws(() => build([]), /no file has enough observations/);
});

test('command decodes job logs and decoded files and drops files absent from the repository', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'web-timing-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const existing = 'apps/web/src/tests/timing-sequencer.test.ts';
  const logFor = async records => {
    let text = '';
    const stream = {
      write(chunk, encoding, callback) {
        text += String(chunk);
        const done = typeof encoding === 'function' ? encoding : callback;
        done?.();
        return true;
      },
    };
    await createExecutionRecordEmitter({ stream }).emit(records);
    return text.replace(/^/gm, '2026-01-01T00:00:00.0000000Z ');
  };
  mkdirSync(join(dir, 'in'));
  const [first, second, third] = observed(existing, [1000, 2000, 3000]);
  const gone = observed('apps/web/src/gone.test.ts', [1, 1, 1]);
  writeFileSync(join(dir, 'in', '1.log'), await logFor([first]));
  writeFileSync(join(dir, 'in', '2.log.gz'), gzipSync(await logFor([second])));
  writeFileSync(join(dir, 'in', '3.json'), JSON.stringify({ records: [third, ...gone] }));
  assert.equal(readRecords(join(dir, 'in')).length, 6);
  const out = join(dir, 'manifest.json');
  execFileSync(process.execPath, [SCRIPT, '--input', join(dir, 'in'), '--out', out]);
  const text = readFileSync(out, 'utf8');
  assert.deepEqual(JSON.parse(text).files, { [existing]: 2000 });
  assert.equal(text, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
});
