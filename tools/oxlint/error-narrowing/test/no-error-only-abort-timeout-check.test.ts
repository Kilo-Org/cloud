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
    readonly filename: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlint = (fixtures: string | readonly string[]) => {
  const targets = typeof fixtures === 'string' ? [fixtures] : fixtures;
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', ...targets],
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

let fixtureRun: ReturnType<typeof runOxlint> | undefined;
const runFixtures = () => (fixtureRun ??= runOxlint(['invalid.ts', 'valid.ts']));

const runRepositoryOxlint = (config: string, files: readonly string[]) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', config, '--format', 'json', ...files],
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

test('reports every Error-only TimeoutError and AbortError narrowing form', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.includes('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runFixtures();
  const report = JSON.parse(stdout) as OxlintOutput;
  const invalidDiagnostics = report.diagnostics.filter(
    diagnostic => diagnostic.filename === fixture
  );

  assert.ok(
    invalidDiagnostics.every(
      diagnostic =>
        diagnostic.code === 'error-narrowing(no-error-only-abort-timeout-check)' &&
        diagnostic.message.includes('DOMException')
    )
  );
  assert.deepEqual(
    invalidDiagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 19);
  assert.equal(exitCode, 1);
});

test('accepts DOMException-aware checks, other names, and non-name properties', async () => {
  const { stdout } = await runFixtures();
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(
    report.diagnostics.filter(diagnostic => diagnostic.filename === 'valid.ts'),
    []
  );
});

const probeSource = [
  'declare const error: unknown;',
  "export const timedOut = error instanceof Error && error.name === 'TimeoutError';",
  '',
].join('\n');

const relativePaths = (files: readonly string[]) =>
  files.map(file => path.relative(repositoryRoot, file));

const prepareProbes = (directories: readonly string[], sourceProbes: readonly string[]) => {
  const ignoredProbes = directories.flatMap(directory => {
    const nestedDirectories = ['__tests__', 'test', 'tests', 'fixtures'].map(name => {
      const nested = path.join(directory, name);
      mkdirSync(nested, { recursive: true });
      return nested;
    });
    return [
      path.join(directory, 'probe.test.ts'),
      path.join(directory, 'probe.test.tsx'),
      path.join(directory, 'probe-fixture.ts'),
      path.join(directory, 'probe-fixture.tsx'),
      ...nestedDirectories.flatMap(nested => [
        path.join(nested, 'probe.ts'),
        path.join(nested, 'probe.tsx'),
      ]),
    ];
  });
  for (const probe of [...sourceProbes, ...ignoredProbes]) {
    writeFileSync(probe, probeSource);
  }
  return ignoredProbes;
};

const assertRuleEnforcement = (
  result: { readonly exitCode: number | undefined; readonly stdout: string },
  sourceProbes: readonly string[]
) => {
  const report = JSON.parse(result.stdout) as OxlintOutput;
  const ruleDiagnostics = report.diagnostics.filter(diagnostic =>
    diagnostic.code.startsWith('error-narrowing(')
  );
  assert.deepEqual(
    ruleDiagnostics.map(diagnostic => [diagnostic.filename, diagnostic.code]).sort(),
    relativePaths(sourceProbes)
      .map(probe => [probe, 'error-narrowing(no-error-only-abort-timeout-check)'])
      .sort()
  );
  assert.equal(result.exitCode, 1);
};

test('enforces the rule through the repository and extension configs', async () => {
  const repositoryDirectories = ['apps', 'services', 'packages'].map(area =>
    mkdtempSync(path.join(repositoryRoot, area, '.error-narrowing-probe-'))
  );
  const extensionDirectories = ['apps/extension/src', 'apps/extension/entrypoints'].map(area =>
    mkdtempSync(path.join(repositoryRoot, area, '.error-narrowing-probe-'))
  );
  try {
    const repositorySourceProbes = [
      path.join(repositoryDirectories[0] ?? '', 'probe.ts'),
      path.join(repositoryDirectories[0] ?? '', 'probe.tsx'),
      ...repositoryDirectories.slice(1).map(directory => path.join(directory, 'probe.ts')),
    ];
    const repositoryIgnoredProbes = prepareProbes(repositoryDirectories, repositorySourceProbes);
    const extensionSourceProbes = extensionDirectories.flatMap(directory => [
      path.join(directory, 'probe.ts'),
      path.join(directory, 'probe.tsx'),
    ]);
    const extensionIgnoredProbes = prepareProbes(extensionDirectories, extensionSourceProbes);
    const [repositoryResult, extensionResult] = await Promise.all([
      runRepositoryOxlint(
        '.oxlintrc.json',
        relativePaths([...repositorySourceProbes, ...repositoryIgnoredProbes])
      ),
      runRepositoryOxlint(
        'apps/extension/.oxlintrc.json',
        relativePaths([...extensionSourceProbes, ...extensionIgnoredProbes])
      ),
    ]);
    assertRuleEnforcement(repositoryResult, repositorySourceProbes);
    assertRuleEnforcement(extensionResult, extensionSourceProbes);
  } finally {
    for (const directory of [...repositoryDirectories, ...extensionDirectories]) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});
