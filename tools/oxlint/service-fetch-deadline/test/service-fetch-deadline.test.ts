import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const oxlintBinary = path.join(
  fixtureDirectory,
  '..',
  '..',
  '..',
  '..',
  'node_modules',
  '.bin',
  'oxlint'
);

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlint = (fixture: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', fixture],
    { cwd: fixtureDirectory },
    (error, stdout) => {
      resolve({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
        stdout,
      });
    }
  );
  return promise;
};

test('reports every service fetch without an unconditional deadline signal', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.includes('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'service-fetch-deadline(require-abort-deadline)' &&
        diagnostic.message.includes('AbortSignal.timeout')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 37);
  assert.equal(exitCode, 1);
});

test('reports non-array AbortSignal.any operands and deadline spreads over forwarded options', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const { stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const reportedLines = report.diagnostics.map(
    diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length
  );

  for (const snippet of [
    'await fetch(url, init ?? {});',
    'await fetch(url, flag ? init : {});',
    'await fetch(url, { ...(flag ? { signal: timeoutSignal } : { headers: {} }) });',
    'await fetch(url, { signal: AbortSignal.timeout(1000), ...init });',
    'await fetch(url, { signal: input.signal, ...init });',
    'await fetch(url, { signal: AbortSignal.any(AbortSignal.timeout(1000)) });',
    'await fetch(url, { signal: AbortSignal.any(timeoutSignal) });',
    'await fetch(url, { signal: AbortSignal.any(...[AbortSignal.timeout(1000)]) });',
    'await binding.fetch(url);',
    'await deps.fetch(url, {});',
    'await fetchImpl(url);',
    'await fetchFn(url, { signal: input.signal });',
  ]) {
    const lineIndex = lines.findIndex(line => line.includes(snippet));
    assert.notEqual(lineIndex, -1, `missing fixture case: ${snippet}`);
    assert.ok(reportedLines.includes(lineIndex + 1), `expected report for: ${snippet}`);
  }
});

test('accepts deadline signals, aliases, fallbacks, and forwarding wrappers', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
