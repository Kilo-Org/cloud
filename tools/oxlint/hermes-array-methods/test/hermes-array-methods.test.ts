import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';

// This suite runs under `node --test` (root `test:oxlint-plugins`) and Jest
// (which discovers repository test files), so register with whichever runner
// loaded the module.
type RegisterTest = (name: string, run: () => Promise<void>) => unknown;
const registerTest: RegisterTest =
  (globalThis as { test?: RegisterTest }).test ??
  ((name, run) => {
    nodeTest(name, run);
  });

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

registerTest(
  'reports static Hermes-unsupported array method calls and allows replacements',
  async () => {
    const unsupportedSource = readFileSync(path.join(fixtureDirectory, 'unsupported.ts'), 'utf8');
    const expected = unsupportedSource
      .split('\n')
      .flatMap((line, index) => (line.endsWith('// reported') ? [index + 1] : []));

    const unsupported = await runOxlint('unsupported.ts');
    const unsupportedReport = JSON.parse(unsupported.stdout) as OxlintOutput;
    assert.ok(
      unsupportedReport.diagnostics.every(
        d => d.code === 'hermes-array-methods(no-hermes-array-methods)'
      )
    );
    assert.deepEqual(
      unsupportedReport.diagnostics
        .map(d => unsupportedSource.slice(0, d.labels[0]?.span.offset).split('\n').length)
        .sort((left, right) => left - right),
      expected
    );
    assert.equal(expected.length, 14);
    assert.equal(unsupported.exitCode, 1);

    const supported = await runOxlint('supported.ts');
    const supportedReport = JSON.parse(supported.stdout) as OxlintOutput;
    assert.deepEqual(supportedReport.diagnostics, []);
    assert.equal(supported.exitCode, 0);
  }
);
