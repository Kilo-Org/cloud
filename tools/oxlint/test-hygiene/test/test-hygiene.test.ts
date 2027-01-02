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

function expectedDiagnostics(fixture: string): {
  source: string;
  expected: { line: number; code: string }[];
} {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = source.split('\n').flatMap((line, index) => {
    const match = /\/\/ reported:([a-z-]+)/.exec(line);
    return match?.[1] ? [{ line: index + 1, code: `test-hygiene(${match[1]})` }] : [];
  });
  return { source, expected };
}

test('reports empty tests and tautological expect() assertions', async () => {
  const { source, expected } = expectedDiagnostics('invalid.ts');
  const { exitCode, stdout } = await runOxlint(['invalid.ts']);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(expected.length > 0);
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => ({
        line: source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length,
        code: diagnostic.code,
      }))
      .sort((left, right) => left.line - right.line),
    expected
  );
  assert.equal(exitCode, 1);
});

test('accepts real behavioral assertions and skipped/todo placeholders', async () => {
  const { exitCode, stdout } = await runOxlint(['valid.ts']);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
