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

const runOxlint = (fixtures: readonly string[]) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', ...fixtures],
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

function expectedLines(fixture: string): { source: string; expected: number[] } {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = source
    .split('\n')
    .flatMap((line, index) => (line.includes('// reported') ? [index + 1] : []));
  return { source, expected };
}

for (const fixture of ['invalid.ts', 'invalid-const-run.ts', 'invalid-reexport-run.ts']) {
  test(`reports process.exit calls in ${fixture}`, async () => {
    const { source, expected } = expectedLines(fixture);
    const { exitCode, stdout } = await runOxlint([fixture]);
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.ok(expected.length > 0);
    assert.ok(
      report.diagnostics.every(
        diagnostic =>
          diagnostic.code === 'no-script-process-exit(no-script-process-exit)' &&
          diagnostic.message.includes('process.exit') &&
          diagnostic.message.includes('exitCode')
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
}

for (const fixture of ['valid.ts', 'valid-standalone.ts']) {
  test(`accepts ${fixture}`, async () => {
    const { exitCode, stdout } = await runOxlint([fixture]);
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(report.diagnostics, []);
    assert.equal(exitCode, 0);
  });
}

test('does not leak exports-run state across files in one run', async () => {
  const { expected } = expectedLines('invalid-reexport-run.ts');
  const { stdout } = await runOxlint(['invalid-reexport-run.ts', 'valid-standalone.ts']);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(expected.length > 0);
  assert.equal(report.diagnostics.length, expected.length);
});
