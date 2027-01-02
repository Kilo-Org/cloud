import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const webAppDirectory = path.join(repoRoot, 'apps', 'web', 'src', 'app');
const webApiDirectory = path.join(webAppDirectory, 'api');
const fixturePrefix = '__response-body-fixture-';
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

const removeStaleFixtures = () => {
  for (const directory of [webAppDirectory, webApiDirectory]) {
    for (const entry of readdirSync(directory)) {
      if (entry.startsWith(fixturePrefix)) {
        rmSync(path.join(directory, entry), { recursive: true, force: true });
      }
    }
  }
};

const unboundedRouteSource = [
  'export async function GET() {',
  "  const response = await fetch('https://example.invalid/');",
  '  try {',
  '    return Response.json(await response.json());',
  '  } catch {',
  "    return new Response('bad upstream', { status: 502 });",
  '  }',
  '}',
  '',
].join('\n');

const allowedRouteSource = [
  'export async function POST(request: Request) {',
  '  const parsed = await readBoundedJson(request);',
  "  const response = await fetch('https://example.invalid/');",
  '  const bounded = await readBoundedJsonBody(response.body, 64 * 1024);',
  '  return Response.json({ bounded, parsed });',
  '}',
  '',
].join('\n');

test('reports unbounded body reads on outbound responses', async () => {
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
        diagnostic.code === 'service-response-body(no-unbounded-body-read)' &&
        diagnostic.message.includes('readBounded')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 39);
  assert.equal(exitCode, 1);
});

test('accepts bounded reads and non-response objects', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('reports unbounded outbound body reads in web API routes', async () => {
  removeStaleFixtures();
  const fixturePath = path.join(webApiDirectory, `${fixturePrefix}${randomUUID()}.ts`);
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
      ['service-response-body(no-unbounded-body-read)']
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(fixturePath, { force: true });
  }
});

test('reports unbounded outbound body reads in web App Router routes outside api', async () => {
  removeStaleFixtures();
  const fixtureDirectoryPath = path.join(webAppDirectory, `${fixturePrefix}${randomUUID()}`);
  const fixturePath = path.join(fixtureDirectoryPath, 'route.ts');
  mkdirSync(fixtureDirectoryPath, { recursive: true });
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
      ['service-response-body(no-unbounded-body-read)']
    );
    assert.equal(exitCode, 1);
  } finally {
    rmSync(fixtureDirectoryPath, { recursive: true, force: true });
  }
});

test('allows incoming request reads and bounded outbound reads in web API routes', async () => {
  removeStaleFixtures();
  const fixturePath = path.join(webApiDirectory, `${fixturePrefix}${randomUUID()}.ts`);
  try {
    writeFileSync(fixturePath, allowedRouteSource);
    const { exitCode, stdout } = await runOxlintAt(
      repoRoot,
      '.oxlintrc.json',
      path.relative(repoRoot, fixturePath)
    );
    const report = JSON.parse(stdout) as OxlintOutput;

    assert.deepEqual(report.diagnostics, []);
    assert.equal(exitCode, 0);
  } finally {
    rmSync(fixturePath, { force: true });
  }
});
