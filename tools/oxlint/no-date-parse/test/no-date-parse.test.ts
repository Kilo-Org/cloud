import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

test('reports every direct Date.parse call and raw timestamp new Date form', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.endsWith('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'no-date-parse(no-date-parse)' &&
        diagnostic.message.includes('parseTimestamp') &&
        diagnostic.message.includes('timestampMs')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 21);
  assert.equal(exitCode, 1);
});

test('accepts unannotated computed timestamps and normalized ISO concatenation', async () => {
  const { exitCode, stdout } = await runOxlint('regression.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('accepts shared timestamp helpers and other Date or parse methods', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('fixtures resolve their shared constants module', async () => {
  const constants = (await import(
    pathToFileURL(path.join(fixtureDirectory, 'constants.ts')).href
  )) as {
    readonly GLANCEABLE_STALE_MS: number;
  };
  const regression = (await import(
    pathToFileURL(path.join(fixtureDirectory, 'regression.ts')).href
  )) as {
    readonly computedStaleAt: () => Date;
    readonly normalizedIsoDate: (value: string) => Date;
  };
  const valid = (await import(pathToFileURL(path.join(fixtureDirectory, 'valid.ts')).href)) as {
    readonly computedStaleAt: () => Date;
    readonly normalizedIsoDate: (value: string) => Date;
  };

  assert.equal(constants.GLANCEABLE_STALE_MS, 1_800_000);
  for (const fixture of [regression, valid]) {
    assert.equal(
      fixture.computedStaleAt().getTime(),
      Date.UTC(2026, 0, 1) + constants.GLANCEABLE_STALE_MS
    );
    assert.equal(fixture.normalizedIsoDate('2026-01-02T12:34:56Z').getTime(), Date.UTC(2026, 0, 2));
  }
});
