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

test('reports unguarded direct and looped snapshot restores on exactly the marked lines', async () => {
  const fixture = 'rollback-without-generation.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = expectedReportedLines(fixture);
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.equal(expected.length, 4);
  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'optimistic-rollback(require-generation-guard)' &&
        diagnostic.message.includes('isLatestMutationGeneration')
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

test('accepts guarded rollbacks, helper-delegated restores, and toast-only handlers', async () => {
  const { exitCode, stdout } = await runOxlint('rollback-with-generation.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
