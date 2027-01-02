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

test('reports unguarded computed writes on plain object records', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = source
    .split('\n')
    .flatMap((line, index) => (line.includes('// reported') ? [index + 1] : []));
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(expected.length > 0);
  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'computed-key-write(require-prototype-safe-key-write)' &&
        diagnostic.message.includes('__proto__') &&
        diagnostic.message.includes('Object.defineProperty')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(exitCode, 1);
});

test('reports unstable guards, non-identifier keys, and destructuring or loop targets', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const { stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const reportedLines = report.diagnostics.map(
    diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length
  );

  const cases = [
    'export function assignAfterGuardReassignment',
    'export function assignAfterEarlyExitReassignment',
    'export function assignThroughShadowedKey',
    'export function assignWithCallExpressionKey',
    'export function assignUnderLocalPredicate',
    'export function assignDestructuringArrayTarget',
    'export function assignDestructuringObjectTarget',
    'export function assignForInTarget',
    'export function assignForOfTarget',
    'export function assignInLoopAfterGuardReassignment',
    'export function assignForOfTargetAfterGuardReassignment',
  ];
  for (const marker of cases) {
    const start = lines.findIndex(line => line.startsWith(marker));
    assert.notEqual(start, -1, `missing fixture case: ${marker}`);
    const end = lines.findIndex((line, index) => index > start && line.startsWith('}'));
    assert.ok(end > start, `missing end of fixture case: ${marker}`);
    const firstReportedInCase = reportedLines.find(
      lineNumber => lineNumber > start && lineNumber <= end
    );
    assert.ok(
      firstReportedInCase !== undefined,
      `expected a diagnostic for ${marker} between lines ${start + 1} and ${end + 1}`
    );
  }
});

test('reports bracket-key copies from Object.keys and Object.entries into plain objects', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const { stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const reportedLines = report.diagnostics.map(
    diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length
  );

  for (const marker of [
    'export function assignObjectKeysCopy',
    'export function assignObjectEntriesCopy',
  ]) {
    const start = lines.findIndex(line => line.startsWith(marker));
    assert.notEqual(start, -1, `missing fixture case: ${marker}`);
    const end = lines.findIndex((line, index) => index > start && line.startsWith('}'));
    assert.ok(end > start, `missing end of fixture case: ${marker}`);
    assert.ok(
      reportedLines.some(lineNumber => lineNumber > start && lineNumber <= end),
      `expected a diagnostic for ${marker} between lines ${start + 1} and ${end + 1}`
    );
  }
});

test('accepts safe keys, guarded writes, and non-plain targets', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
