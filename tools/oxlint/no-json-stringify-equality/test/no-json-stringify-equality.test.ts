import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repositoryRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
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

test('reports paired JSON.stringify equality comparisons exactly once each', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.includes('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'no-json-stringify-equality(no-json-stringify-equality)' &&
        diagnostic.message.includes('structural equality')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 19);
  assert.equal(report.diagnostics.length, 19);
  assert.equal(exitCode, 1);
});

test('accepts single-sided serialization, literals, other methods, and non-equality operators', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('enforces the rule on services sources through the repository config', async () => {
  const runRootOxlint = (files: readonly string[]) => {
    const { promise, resolve } = Promise.withResolvers<{
      exitCode: number | undefined;
      stdout: string;
    }>();
    execFile(
      oxlintBinary,
      ['--config', '.oxlintrc.json', '--format', 'json', ...files],
      { cwd: repositoryRoot },
      (error, stdout) => {
        resolve({
          exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
          stdout,
        });
      }
    );
    return promise;
  };
  const source = [
    'declare const left: unknown;',
    'declare const right: unknown;',
    'export const equal = JSON.stringify(left) === JSON.stringify(right);',
    '',
  ].join('\n');
  const temporaryDirectory = mkdtempSync(
    path.join(repositoryRoot, 'services', '.json-stringify-equality-probe-')
  );
  try {
    const sourceProbe = path.join(temporaryDirectory, 'probe.ts');
    const testProbe = path.join(temporaryDirectory, 'probe.test.ts');
    writeFileSync(sourceProbe, source);
    writeFileSync(testProbe, source);

    const invalid = await runRootOxlint([path.relative(repositoryRoot, sourceProbe)]);
    const invalidReport = JSON.parse(invalid.stdout) as OxlintOutput;
    assert.deepEqual(
      invalidReport.diagnostics
        .filter(diagnostic => diagnostic.code.startsWith('no-json-stringify-equality('))
        .map(diagnostic => diagnostic.code),
      ['no-json-stringify-equality(no-json-stringify-equality)']
    );
    assert.equal(invalid.exitCode, 1);

    const ignoredTest = await runRootOxlint([path.relative(repositoryRoot, testProbe)]);
    const testReport = JSON.parse(ignoredTest.stdout) as OxlintOutput;
    assert.deepEqual(
      testReport.diagnostics.filter(diagnostic =>
        diagnostic.code.startsWith('no-json-stringify-equality(')
      ),
      []
    );
    assert.equal(ignoredTest.exitCode, 0);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('enforces the rule on web component sources through the repository config', async () => {
  const runRootOxlint = (files: readonly string[]) => {
    const { promise, resolve } = Promise.withResolvers<{
      exitCode: number | undefined;
      stdout: string;
    }>();
    execFile(
      oxlintBinary,
      ['--config', '.oxlintrc.json', '--format', 'json', ...files],
      { cwd: repositoryRoot },
      (error, stdout) => {
        resolve({
          exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
          stdout,
        });
      }
    );
    return promise;
  };
  const invalidSource = [
    'declare const left: unknown;',
    'declare const right: unknown;',
    'export const equal = JSON.stringify(left) === JSON.stringify(right);',
    '',
  ].join('\n');
  const validSource = [
    'declare const value: unknown;',
    'export const serialized = JSON.stringify(value);',
    '',
  ].join('\n');
  const temporaryDirectory = mkdtempSync(
    path.join(repositoryRoot, 'apps', 'web', 'src', 'components', '.json-stringify-equality-probe-')
  );
  try {
    const tsProbe = path.join(temporaryDirectory, 'probe.ts');
    const tsxProbe = path.join(temporaryDirectory, 'probe.tsx');
    const validTsxProbe = path.join(temporaryDirectory, 'valid.tsx');
    writeFileSync(tsProbe, invalidSource);
    writeFileSync(tsxProbe, invalidSource);
    writeFileSync(validTsxProbe, validSource);

    for (const probe of [tsProbe, tsxProbe]) {
      const invalid = await runRootOxlint([path.relative(repositoryRoot, probe)]);
      const invalidReport = JSON.parse(invalid.stdout) as OxlintOutput;
      assert.deepEqual(
        invalidReport.diagnostics
          .filter(diagnostic => diagnostic.code.startsWith('no-json-stringify-equality('))
          .map(diagnostic => diagnostic.code),
        ['no-json-stringify-equality(no-json-stringify-equality)']
      );
      assert.equal(invalid.exitCode, 1);
    }

    const valid = await runRootOxlint([path.relative(repositoryRoot, validTsxProbe)]);
    const validReport = JSON.parse(valid.stdout) as OxlintOutput;
    assert.deepEqual(
      validReport.diagnostics.filter(diagnostic =>
        diagnostic.code.startsWith('no-json-stringify-equality(')
      ),
      []
    );
    assert.equal(valid.exitCode, 0);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
