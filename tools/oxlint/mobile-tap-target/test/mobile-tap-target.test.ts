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

function expectedReportedLines(fixture: string): number[] {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  return source
    .split('\n')
    .flatMap((line, index) => (line.endsWith('// reported') ? [index + 1] : []));
}

test('reports Pressables with subminimum static height classes and no hitSlop', async () => {
  const fixture = 'invalid.tsx';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = expectedReportedLines(fixture);
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'mobile-tap-target(no-subminimum-pressable-height)' &&
        diagnostic.message.includes('resolve below the 44pt touch target')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 24);
  assert.equal(exitCode, 1);

  const combined = report.diagnostics.find(diagnostic =>
    diagnostic.message.includes('h-11, min-h-12')
  );
  assert.ok(combined);

  // A template token split by an interpolation (`h-1${step}`) is only a
  // fragment; the standalone `h-11` beside it is what must be reported.
  assert.ok(report.diagnostics.every(diagnostic => !/h-1(?!\d)/u.test(diagnostic.message)));
});

test('accepts non-Pressables, sufficient sizes and hitSlop, opaque classes, and split templates', async () => {
  const { exitCode, stdout } = await runOxlint('valid.tsx');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
