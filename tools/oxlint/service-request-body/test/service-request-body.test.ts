import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const appDirectory = path.join(repoRoot, 'apps', 'web', 'src', 'app');
const libDirectory = path.join(repoRoot, 'apps', 'web', 'src', 'lib');
const fixturePrefix = '__request-body-fixture-';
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

test('reports unbounded body reads on incoming requests', async () => {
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
        diagnostic.code === 'service-request-body(no-unbounded-request-body-read)' &&
        diagnostic.message.includes('readBoundedRequestBodyBytes') &&
        diagnostic.message.includes('readBoundedJson') &&
        diagnostic.message.includes('readBoundedFormData') &&
        diagnostic.message.includes('readBoundedRequestBytes')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 64);
  assert.equal(exitCode, 1);
});

test('accepts bounded request reads and non-request objects', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

const removeStaleFixtures = () => {
  for (const directory of [appDirectory, libDirectory]) {
    for (const entry of readdirSync(directory)) {
      if (entry.startsWith(fixturePrefix)) {
        rmSync(path.join(directory, entry), { recursive: true, force: true });
      }
    }
  }
};

const unboundedRouteSource = [
  "import type { NextRequest } from 'next/server';",
  'export async function POST(request: NextRequest) {',
  '  return Response.json(await request.json());',
  '}',
  '',
].join('\n');

const unboundedHelperSource = [
  "import type { NextRequest as WebRequest } from 'next/server';",
  'export async function readBody(incoming: WebRequest) {',
  '  return Response.json(await incoming.json());',
  '}',
  '',
].join('\n');

for (const extension of ['ts', 'tsx'] as const) {
  test(`applies the request body rule to .${extension} web route handlers`, async () => {
    removeStaleFixtures();
    const fixturePath = path.join(appDirectory, `${fixturePrefix}${randomUUID()}.${extension}`);
    try {
      writeFileSync(fixturePath, unboundedRouteSource);
      const { exitCode, stdout } = await runOxlintAt(
        repoRoot,
        '.oxlintrc.json',
        path.relative(repoRoot, fixturePath)
      );
      const report = JSON.parse(stdout) as OxlintOutput;

      assert.deepEqual(
        report.diagnostics.map(diagnostic => diagnostic.code),
        ['service-request-body(no-unbounded-request-body-read)']
      );
      assert.equal(exitCode, 1);
    } finally {
      rmSync(fixturePath, { force: true });
    }
  });

  test(`applies the request body rule to .${extension} web helper modules`, async () => {
    removeStaleFixtures();
    const fixturePath = path.join(libDirectory, `${fixturePrefix}${randomUUID()}.${extension}`);
    try {
      writeFileSync(fixturePath, unboundedHelperSource);
      const { exitCode, stdout } = await runOxlintAt(
        repoRoot,
        '.oxlintrc.json',
        path.relative(repoRoot, fixturePath)
      );
      const report = JSON.parse(stdout) as OxlintOutput;

      assert.deepEqual(
        report.diagnostics.map(diagnostic => diagnostic.code),
        ['service-request-body(no-unbounded-request-body-read)']
      );
      assert.equal(exitCode, 1);
    } finally {
      rmSync(fixturePath, { force: true });
    }
  });
}

for (const [label, directory] of [
  ['web app trees', appDirectory],
  ['web helper trees', libDirectory],
] as const) {
  test(`excludes test and fixture files from the request body rule in ${label}`, async () => {
    removeStaleFixtures();
    const fixtureRoot = path.join(directory, `${fixturePrefix}${randomUUID()}`);
    const fixtures = [
      'test/fixture.ts',
      'test/fixture.tsx',
      'tests/fixture.ts',
      'tests/fixture.tsx',
      'fixtures/fixture.ts',
      'fixtures/fixture.tsx',
      'sample-fixture.ts',
      'sample-fixture.tsx',
    ];
    try {
      for (const fixture of fixtures) {
        const fixturePath = path.join(fixtureRoot, fixture);
        mkdirSync(path.dirname(fixturePath), { recursive: true });
        writeFileSync(fixturePath, unboundedRouteSource);
      }
      const { exitCode, stdout } = await runOxlintAt(
        repoRoot,
        '.oxlintrc.json',
        fixtures.map(fixture => path.relative(repoRoot, path.join(fixtureRoot, fixture)))
      );
      const report = JSON.parse(stdout) as OxlintOutput;

      assert.deepEqual(report.diagnostics, []);
      assert.equal(exitCode, 0);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });
}
