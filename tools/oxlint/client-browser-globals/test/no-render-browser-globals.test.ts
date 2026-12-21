import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test as nodeTest } from 'node:test';

function findFixtureDirectory(): string {
  let directory = process.cwd();
  for (;;) {
    const candidate = path.join(directory, 'tools', 'oxlint', 'client-browser-globals', 'fixtures');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('fixture directory not found');
    directory = parent;
  }
}

const fixtureDirectory = findFixtureDirectory();
const positiveFixture = 'render-browser-globals.tsx';
const cleanFixture = 'clean-render-browser-globals.tsx';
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

type TestRegistrar = (name: string, fn: () => Promise<void>) => void;

// This suite runs under `tsx --test` in the repo check flow and may also be
// invoked directly through Jest's --runTestsByPath; register with the active runner.
const jestGlobals = globalThis as { it?: TestRegistrar };
const registerTest: TestRegistrar =
  jestGlobals.it === undefined
    ? (name, fn) => {
        nodeTest(name, fn);
      }
    : jestGlobals.it;

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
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

registerTest('reports exactly the render-time browser global reads the fixture marks', async () => {
  const source = readFileSync(path.join(fixtureDirectory, positiveFixture), 'utf8');
  const expected = source.split('\n').flatMap((line, index) => {
    return line.includes('@reported') ? [index + 1] : [];
  });
  const { exitCode, stdout } = await runOxlint(positiveFixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic => diagnostic.code === 'client-browser-globals(no-render-browser-globals)'
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 10);
  assert.equal(exitCode, 1);
});

registerTest('allows deferred reads, shadowed identifiers, and non-component helpers', async () => {
  const { exitCode, stdout } = await runOxlint(cleanFixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
