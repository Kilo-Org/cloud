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

const reportedLines = (fixture: string) => {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  return {
    source,
    expected: source
      .split('\n')
      .flatMap((line, index) => (line.includes('{/* reported */}') ? [index + 2] : [])),
  };
};

const assertDiagnostics = (
  report: OxlintOutput,
  source: string,
  expected: readonly number[],
  code: string,
  messageIncludes: string
) => {
  assert.ok(
    report.diagnostics.every(
      diagnostic => diagnostic.code === code && diagnostic.message.includes(messageIncludes)
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
};

test('reports raw Text selectable attributes except explicit selectable={false}', async () => {
  const fixture = 'invalid-selectable-text.tsx';
  const { source, expected } = reportedLines(fixture);
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assertDiagnostics(
    report,
    source,
    expected,
    'mobile-a11y(no-raw-selectable-text)',
    'SelectableText'
  );
  assert.equal(expected.length, 4);
  assert.equal(exitCode, 1);
});

test('accepts raw Text without selectable and explicit selectable={false}', async () => {
  const { exitCode, stdout } = await runOxlint('valid-selectable-text.tsx');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('reports unguarded Animated entering, exiting, and layout animations', async () => {
  const fixture = 'invalid-reduced-motion.tsx';
  const { source, expected } = reportedLines(fixture);
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assertDiagnostics(
    report,
    source,
    expected,
    'mobile-a11y(require-reduced-motion)',
    'reduced-motion'
  );
  assert.equal(expected.length, 5);
  assert.equal(exitCode, 1);
});

test('accepts reduced-motion conditions, the helper, and non-Animated elements', async () => {
  const { exitCode, stdout } = await runOxlint('valid-reduced-motion.tsx');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
