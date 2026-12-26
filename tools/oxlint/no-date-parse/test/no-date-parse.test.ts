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

const lineNumbers = (source: string, diagnostics: OxlintOutput['diagnostics']) =>
  diagnostics
    .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
    .sort((left, right) => left - right);

test('reports every direct Date.parse call form', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.endsWith('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const diagnostics = report.diagnostics.filter(
    diagnostic => diagnostic.code === 'no-date-parse(no-date-parse)'
  );

  assert.ok(
    diagnostics.every(
      diagnostic =>
        diagnostic.message.includes('parseTimestamp') && diagnostic.message.includes('timestampMs')
    )
  );
  assert.deepEqual(lineNumbers(source, diagnostics), expected);
  assert.equal(expected.length, 6);
  assert.equal(exitCode, 1);
});

test('reports direct Date construction from backend timestamp strings', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.endsWith('// reported require-parse-timestamp') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const diagnostics = report.diagnostics.filter(
    diagnostic => diagnostic.code === 'no-date-parse(require-parse-timestamp)'
  );

  assert.ok(
    diagnostics.every(
      diagnostic =>
        diagnostic.message.includes('parseTimestamp') &&
        diagnostic.message.includes('epochMsToDate')
    )
  );
  assert.deepEqual(lineNumbers(source, diagnostics), expected);
  assert.equal(expected.length, 28);
  assert.equal(exitCode, 1);
});

test('accepts timestamp helpers, numeric values, Date objects, and normalized forms', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
