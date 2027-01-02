import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const stsContractsSourceDirectory = path.join(repoRoot, 'packages', 'sts-contracts', 'src');
const fixturePrefix = '__strict-utf8-fixture-';
const oxlintBinary = path.join(repoRoot, 'node_modules', '.bin', 'oxlint');

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlintAt = (cwd: string, config: string, fixtures: string | readonly string[]) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  const targets = typeof fixtures === 'string' ? [fixtures] : fixtures;
  execFile(
    oxlintBinary,
    ['--config', config, '--format', 'json', ...targets],
    { cwd },
    (error, stdout) => {
      resolve({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
        stdout,
      });
    }
  );
  return promise;
};

const runOxlint = (fixture: string) => runOxlintAt(fixtureDirectory, 'oxlintrc.json', fixture);

test('reports every non-fatal UTF-8 TextDecoder flowing into JSON.parse', async () => {
  const fixture = 'invalid-utf8-json.ts';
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
        diagnostic.code === 'strict-utf8-json(require-fatal-utf8-decoder)' &&
        diagnostic.message.includes('{ fatal: true }') &&
        diagnostic.message.includes('JSON.parse')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 15);
  assert.equal(exitCode, 1);
});

test('accepts fatal decoders, non-UTF-8 encodings, and decodes outside JSON.parse', async () => {
  const { exitCode, stdout } = await runOxlint('valid-utf8-json.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

const removeStaleFixtures = () => {
  for (const entry of readdirSync(stsContractsSourceDirectory)) {
    if (entry.startsWith(fixturePrefix)) {
      rmSync(path.join(stsContractsSourceDirectory, entry), { recursive: true, force: true });
    }
  }
};

const nonFatalJsonSource = [
  'const bytes = new Uint8Array([123, 125]);',
  'export function parseJson(): unknown {',
  '  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));',
  '  return parsed;',
  '}',
].join('\n');

test('enforces the fatal decoder rule in shared contract packages', async () => {
  removeStaleFixtures();
  const fixturePath = path.join(stsContractsSourceDirectory, `${fixturePrefix}${randomUUID()}.ts`);
  try {
    writeFileSync(fixturePath, nonFatalJsonSource);
    const { exitCode, stdout } = await runOxlintAt(
      repoRoot,
      '.oxlintrc.json',
      path.relative(repoRoot, fixturePath)
    );
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(
      report.diagnostics.map(diagnostic => diagnostic.code),
      ['strict-utf8-json(require-fatal-utf8-decoder)']
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(fixturePath, { force: true });
  }
});

test('excludes test and fixture files from the fatal decoder rule in shared contract packages', async () => {
  removeStaleFixtures();
  const fixtureRoot = path.join(stsContractsSourceDirectory, `${fixturePrefix}${randomUUID()}`);
  const fixtures = [
    'test/fixture.ts',
    'tests/fixture.ts',
    '__tests__/fixture.ts',
    'fixtures/fixture.ts',
    'sample.test.ts',
    'sample-fixture.ts',
  ];
  const controlFixture = 'control.ts';
  try {
    for (const fixture of [...fixtures, controlFixture]) {
      const fixturePath = path.join(fixtureRoot, fixture);
      mkdirSync(path.dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, nonFatalJsonSource);
    }
    const { exitCode, stdout } = await runOxlintAt(
      repoRoot,
      '.oxlintrc.json',
      [...fixtures, controlFixture].map(fixture =>
        path.relative(repoRoot, path.join(fixtureRoot, fixture))
      )
    );
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(
      report.diagnostics.map(diagnostic => diagnostic.code),
      ['strict-utf8-json(require-fatal-utf8-decoder)']
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
