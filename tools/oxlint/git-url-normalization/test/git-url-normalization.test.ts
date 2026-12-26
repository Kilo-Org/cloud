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

test('reports case-sensitive git suffixes and unnormalized git host comparisons', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = source.split('\n').flatMap((line, index) => {
    const marker = line.split('// reported:')[1];
    return marker === undefined ? [] : [{ line: index + 1, rule: marker }];
  });
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(diagnostic => diagnostic.code.startsWith('git-url-normalization('))
  );
  const actual = report.diagnostics
    .map(diagnostic => ({
      line: source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length,
      rule: diagnostic.code.slice(
        diagnostic.code.indexOf('(') + 1,
        diagnostic.code.lastIndexOf(')')
      ),
    }))
    .sort((left, right) => left.line - right.line || left.rule.localeCompare(right.rule));
  assert.deepEqual(actual, expected);
  assert.equal(expected.length, 14);
  assert.equal(exitCode, 1);
});

test('accepts case-insensitive suffixes and lowercased or URL-normalized hosts', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
