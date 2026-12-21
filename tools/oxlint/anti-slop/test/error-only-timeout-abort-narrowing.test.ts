import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';

type TestRegistrar = (name: string, fn: () => Promise<void>) => void;

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const oxlintBinary = path.join(
  fixtureDirectory,
  '..',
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
    ['--config', 'error-only-timeout-abort-narrowing-fixture.json', '--format', 'json', fixture],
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

function reportedLines(fixture: string, stdout: string): number[] {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  if (stdout.trim() === '') return [];
  const report = JSON.parse(stdout) as OxlintOutput;
  return report.diagnostics
    .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
    .sort((left, right) => left - right);
}

const globalTest = (globalThis as { test?: unknown }).test;
const registerTest: TestRegistrar =
  typeof globalTest === 'function' ? (globalTest as TestRegistrar) : nodeTest;

registerTest('reports only Error-only TimeoutError and AbortError narrowing', async () => {
  const positiveFixture = 'error-only-timeout-abort-narrowing-positive-fixture.ts';
  const positiveSource = readFileSync(path.join(fixtureDirectory, positiveFixture), 'utf8');
  const expected = positiveSource
    .split('\n')
    .flatMap((line, index) => (line.endsWith('// reported') ? [index + 1] : []));
  const positive = await runOxlint(positiveFixture);
  const positiveReport = JSON.parse(positive.stdout) as OxlintOutput;

  assert.ok(
    positiveReport.diagnostics.every(
      diagnostic => diagnostic.code === 'anti-slop(no-error-only-timeout-abort-narrowing)'
    )
  );
  assert.deepEqual(reportedLines(positiveFixture, positive.stdout), expected);
  assert.ok(expected.length > 0);
  assert.equal(positive.exitCode, 1);

  const negativeFixture = 'error-only-timeout-abort-narrowing-negative-fixture.ts';
  const negative = await runOxlint(negativeFixture);
  assert.deepEqual(reportedLines(negativeFixture, negative.stdout), []);
  assert.equal(negative.exitCode, 0);
});
