import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const oxlintBinary = path.join(repoRoot, 'node_modules', '.bin', 'oxlint');

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlintAt = (cwd: string, config: string, fixture: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', config, '--format', 'json', fixture],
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
        diagnostic.message.includes('readBoundedRequestBodyBytes')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 60);
  assert.equal(exitCode, 1);
});

test('accepts bounded request reads and non-request objects', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('applies the request body rule to .tsx web route handlers', async () => {
  const routeDirectory = mkdtempSync(
    path.join(repoRoot, 'apps', 'web', 'src', 'app', '__request-body-fixture-')
  );
  try {
    const routePath = path.join(routeDirectory, 'route.tsx');
    writeFileSync(
      routePath,
      [
        "import type { NextRequest } from 'next/server';",
        'export async function POST(request: NextRequest) {',
        '  return Response.json(await request.json());',
        '}',
        '',
      ].join('\n')
    );
    const { exitCode, stdout } = await runOxlintAt(
      repoRoot,
      '.oxlintrc.json',
      path.relative(repoRoot, routePath)
    );
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(
      report.diagnostics.map(diagnostic => diagnostic.code),
      ['service-request-body(no-unbounded-request-body-read)']
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(routeDirectory, { recursive: true, force: true });
  }
});
