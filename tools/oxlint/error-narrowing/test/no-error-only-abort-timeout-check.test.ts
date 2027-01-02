import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repositoryRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const oxlintBinary = path.join(repositoryRoot, 'node_modules', '.bin', 'oxlint');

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

test('reports every Error-only TimeoutError and AbortError narrowing form', async () => {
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
        diagnostic.code === 'error-narrowing(no-error-only-abort-timeout-check)' &&
        diagnostic.message.includes('DOMException')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 19);
  assert.equal(exitCode, 1);
});

test('accepts DOMException-aware checks, other names, and non-name properties', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('enforces the rule on services and packages through the repository config', async () => {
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
    'declare const error: unknown;',
    "export const timedOut = error instanceof Error && error.name === 'TimeoutError';",
    '',
  ].join('\n');
  const directories = [
    mkdtempSync(path.join(repositoryRoot, 'services', '.error-narrowing-probe-')),
    mkdtempSync(path.join(repositoryRoot, 'packages', '.error-narrowing-probe-')),
  ];
  try {
    const sourceProbes = directories.map(directory => path.join(directory, 'probe.ts'));
    const ignoredProbes = directories.flatMap(directory => {
      const fixtureDirectory = path.join(directory, 'fixtures');
      mkdirSync(fixtureDirectory, { recursive: true });
      return [path.join(directory, 'probe.test.ts'), path.join(fixtureDirectory, 'probe.ts')];
    });
    for (const probe of [...sourceProbes, ...ignoredProbes]) {
      writeFileSync(probe, source);
    }
    const relativePaths = (files: readonly string[]) =>
      files.map(file => path.relative(repositoryRoot, file));

    const invalid = await runRootOxlint(relativePaths(sourceProbes));
    const invalidReport = JSON.parse(invalid.stdout) as OxlintOutput;
    const invalidCodes = invalidReport.diagnostics
      .filter(diagnostic => diagnostic.code.startsWith('error-narrowing('))
      .map(diagnostic => diagnostic.code);
    assert.equal(invalidCodes.length, sourceProbes.length);
    assert.ok(
      invalidCodes.every(code => code === 'error-narrowing(no-error-only-abort-timeout-check)')
    );
    assert.equal(invalid.exitCode, 1);

    const ignored = await runRootOxlint(relativePaths(ignoredProbes));
    const ignoredReport = JSON.parse(ignored.stdout) as OxlintOutput;
    assert.deepEqual(
      ignoredReport.diagnostics.filter(diagnostic =>
        diagnostic.code.startsWith('error-narrowing(')
      ),
      []
    );
    assert.equal(ignored.exitCode, 0);
  } finally {
    for (const directory of directories) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
