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

const runOxlint = (fixture: string, config: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', config, '--format', 'json', fixture],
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

const reportedLines = (source: string, report: OxlintOutput): number[] =>
  report.diagnostics
    .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
    .sort((left, right) => left - right);

const expectedLines = (source: string): number[] =>
  source.split('\n').flatMap((line, index) => (line.endsWith('// reported') ? [index + 1] : []));

test('reports direct web tRPC error reads without a matching shape.data fallback', async () => {
  const fixture = 'web-invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = expectedLines(source);
  const { exitCode, stdout } = await runOxlint(fixture, 'oxlintrc.json');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'trpc-error-envelope(require-shape-data-fallback)' &&
        diagnostic.message.includes('shape.data')
    )
  );
  assert.deepEqual(reportedLines(source, report), expected);
  assert.equal(expected.length, 19);
  assert.equal(exitCode, 1);
});

test('accepts dual-envelope, helper, and non-error reads in web code', async () => {
  const { exitCode, stdout } = await runOxlint('web-valid.ts', 'oxlintrc.json');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('reports direct mobile tRPC error envelope reads', async () => {
  const fixture = 'mobile-invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = expectedLines(source);
  const { exitCode, stdout } = await runOxlint(fixture, 'mobile-oxlintrc.json');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'trpc-error-envelope(require-shared-helper)' &&
        diagnostic.message.includes('readTrpcErrorField')
    )
  );
  assert.deepEqual(reportedLines(source, report), expected);
  assert.equal(expected.length, 16);
  assert.equal(exitCode, 1);
});

test('accepts shared helpers, non-error receivers, and unrelated fields in mobile code', async () => {
  const { exitCode, stdout } = await runOxlint('mobile-valid.ts', 'mobile-oxlintrc.json');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
