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

const newlyCoveredServices = [
  'ai-attribution',
  'audit-relay',
  'container-usage-meter',
  'git-token-service',
  'github-app-relay',
  'github-egress',
  'gmail-push',
  'internal-read-proxy',
  'kiloclaw-billing',
  'kiloclaw-inbound-email',
  'latency-ingest',
  'model-eval-ingest',
  'models-health-check',
  'notifications',
  'o11y',
  'sandbox-egress',
  'scim-sync',
  'session-sync',
  'sts',
  'usage-ingest',
  'user-data-export',
  'uts-feed',
  'web-health-check',
] as const;

const removeStaleFixtures = () => {
  for (const directory of [
    appDirectory,
    libDirectory,
    ...newlyCoveredServices.map(service => path.join(repoRoot, 'services', service, 'src')),
  ]) {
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

const boundedServiceSource = [
  "import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';",
  'export async function handle(request: Request): Promise<unknown> {',
  '  if (request.body === null) return null;',
  '  const bounded = await readBoundedStream(request.body, 64 * 1024);',
  '  if (!bounded.ok) return Response.json({ error: "too large" }, { status: 413 });',
  '  return new TextDecoder().decode(bounded.bytes);',
  '}',
  '',
].join('\n');

const unboundedServiceSource = [
  'type Context = { req: { json(): Promise<unknown> } };',
  'export async function readText(request: Request): Promise<unknown> {',
  '  return request.text();',
  '}',
  'export async function readJson(c: Context): Promise<unknown> {',
  '  return c.req.json();',
  '}',
  '',
].join('\n');

test('applies the request body rule to newly covered service src trees', async () => {
  removeStaleFixtures();
  const fixtureRoots = newlyCoveredServices.map(service => {
    const root = path.join(repoRoot, 'services', service, 'src', `${fixturePrefix}${randomUUID()}`);
    mkdirSync(root, { recursive: true });
    return root;
  });
  try {
    const boundedFixtures: string[] = [];
    const unboundedFixtures: string[] = [];
    for (const root of fixtureRoots) {
      const boundedPath = path.join(root, 'bounded.ts');
      const unboundedPath = path.join(root, 'unbounded.ts');
      writeFileSync(boundedPath, boundedServiceSource);
      writeFileSync(unboundedPath, unboundedServiceSource);
      boundedFixtures.push(path.relative(repoRoot, boundedPath));
      unboundedFixtures.push(path.relative(repoRoot, unboundedPath));
    }

    const bounded = await runOxlintAt(repoRoot, '.oxlintrc.json', boundedFixtures);
    const boundedReport = JSON.parse(bounded.stdout) as OxlintOutput;
    assert.deepEqual(boundedReport.diagnostics, []);
    assert.equal(bounded.exitCode, 0);

    const unbounded = await runOxlintAt(repoRoot, '.oxlintrc.json', unboundedFixtures);
    const unboundedReport = JSON.parse(unbounded.stdout) as OxlintOutput;
    assert.equal(unbounded.exitCode, 1);
    assert.equal(unboundedReport.diagnostics.length, newlyCoveredServices.length * 2);
    assert.ok(
      unboundedReport.diagnostics.every(
        diagnostic => diagnostic.code === 'service-request-body(no-unbounded-request-body-read)'
      )
    );
  } finally {
    for (const root of fixtureRoots) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('excludes test and fixture files from the request body rule in new service trees', async () => {
  removeStaleFixtures();
  const fixtureRoot = path.join(
    repoRoot,
    'services',
    'model-eval-ingest',
    'src',
    `${fixturePrefix}${randomUUID()}`
  );
  const fixtures = [
    'sample.test.ts',
    '__tests__/fixture.ts',
    'test/fixture.ts',
    'tests/fixture.ts',
    'fixtures/fixture.ts',
    'sample-fixture.ts',
  ];
  try {
    for (const fixture of fixtures) {
      const fixturePath = path.join(fixtureRoot, fixture);
      mkdirSync(path.dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, unboundedServiceSource);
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
