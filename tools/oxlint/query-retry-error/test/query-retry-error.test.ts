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

const lineForDiagnostic = (
  source: string,
  diagnostic: OxlintOutput['diagnostics'][number]
): number => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length;

const reportedLineForMarker = (lines: readonly string[], index: number): number => {
  if (lines[index]?.includes('retry:')) return index + 1;
  const previous = lines[index - 1] ?? '';
  assert.ok(previous.includes('retry:'), `marker on line ${index + 1} follows a retry property`);
  return index;
};

const expectedMessage = (missing: string): string =>
  `Query retry predicate checks only a subset of canonical non-retryable tRPC error codes (missing ${missing}). Use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error instead.`;

test('reports partial canonical non-retryable code checks in retry predicates', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.includes('// reported') ? [reportedLineForMarker(lines, index)] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'query-retry-error(require-canonical-non-retryable-codes)' &&
        diagnostic.message.includes('isRetryableQueryError') &&
        diagnostic.message.includes('NON_RETRYABLE_QUERY_ERROR_CODES')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => lineForDiagnostic(source, diagnostic))
      .sort((a, b) => a - b),
    expected
  );
  assert.equal(expected.length, 10);
  assert.equal(exitCode, 1);
});

test('lists the exact missing canonical codes deterministically', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const { stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;
  const messageByLine = new Map(
    report.diagnostics.map(diagnostic => [
      lineForDiagnostic(source, diagnostic),
      diagnostic.message,
    ])
  );

  for (const [index, line] of lines.entries()) {
    const marker = '// reported missing: ';
    const markerIndex = line.indexOf(marker);
    if (markerIndex === -1) continue;
    const missing = line.slice(markerIndex + marker.length).trim();
    assert.equal(
      messageByLine.get(reportedLineForMarker(lines, index)),
      expectedMessage(missing),
      line.trim()
    );
  }
});

test('accepts complete, delegated, and non-canonical retry predicates', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
