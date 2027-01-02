import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const runOxlint = (
  fixture: string,
  { config = 'oxlintrc.json', cwd = fixtureDirectory }: { config?: string; cwd?: string } = {}
) => {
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

test('reports every early return or throw that discards an unread fetch response', async () => {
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
        diagnostic.code === 'fetch-response-body(require-cancel-on-early-exit)' &&
        diagnostic.message.includes('Cancel or consume the response body')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 28);
  assert.equal(exitCode, 1);
});

test('accepts canceled, consumed, returned, and finally-guarded responses', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('accepts a try/catch that consumes on both paths before falling through', async () => {
  const { exitCode, stdout } = await runOxlint('valid-try-catch-fallthrough.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('enforces the rule on ai-gateway sources through the repository config', async () => {
  const sourceDirectory = path.join(repositoryRoot, 'packages/web-shared/src/lib/ai-gateway');
  const probe = [
    'export async function probe() {',
    '  const response = await fetch("https://example.test/resource");',
    '  if (!response.ok) return null;',
    '  return response;',
    '}',
    '',
  ].join('\n');
  const sourceProbe = path.join(sourceDirectory, `__fetch_response_body_probe_${randomUUID()}.ts`);
  const testProbe = path.join(
    sourceDirectory,
    `__fetch_response_body_probe_${randomUUID()}.test.ts`
  );
  const config = path.join(repositoryRoot, '.oxlintrc.json');
  try {
    writeFileSync(sourceProbe, probe);
    writeFileSync(testProbe, probe);
    const sourceReport = JSON.parse(
      (await runOxlint(sourceProbe, { config, cwd: repositoryRoot })).stdout
    ) as OxlintOutput;
    assert.ok(
      sourceReport.diagnostics.some(
        diagnostic => diagnostic.code === 'fetch-response-body(require-cancel-on-early-exit)'
      )
    );
    const testReport = JSON.parse(
      (await runOxlint(testProbe, { config, cwd: repositoryRoot })).stdout
    ) as OxlintOutput;
    assert.ok(
      testReport.diagnostics.every(
        diagnostic => diagnostic.code !== 'fetch-response-body(require-cancel-on-early-exit)'
      )
    );
  } finally {
    rmSync(sourceProbe, { force: true });
    rmSync(testProbe, { force: true });
  }
});

test('enforces the rule on web API routes through the repository config', async () => {
  const sourceDirectory = path.join(repositoryRoot, 'apps/web/src/app/api/auth/verify-turnstile');
  const probe = [
    'export async function POST() {',
    '  const response = await fetch("https://example.test/resource");',
    '  if (!response.ok) return new Response("unavailable", { status: 503 });',
    '  return new Response(response.body);',
    '}',
    '',
  ].join('\n');
  const sourceProbe = path.join(sourceDirectory, `__fetch_response_body_probe_${randomUUID()}.ts`);
  const testProbe = path.join(
    sourceDirectory,
    `__fetch_response_body_probe_${randomUUID()}.test.ts`
  );
  const config = path.join(repositoryRoot, '.oxlintrc.json');
  try {
    writeFileSync(sourceProbe, probe);
    writeFileSync(testProbe, probe);
    const sourceReport = JSON.parse(
      (await runOxlint(sourceProbe, { config, cwd: repositoryRoot })).stdout
    ) as OxlintOutput;
    assert.ok(
      sourceReport.diagnostics.some(
        diagnostic => diagnostic.code === 'fetch-response-body(require-cancel-on-early-exit)'
      )
    );
    const testReport = JSON.parse(
      (await runOxlint(testProbe, { config, cwd: repositoryRoot })).stdout
    ) as OxlintOutput;
    assert.ok(
      testReport.diagnostics.every(
        diagnostic => diagnostic.code !== 'fetch-response-body(require-cancel-on-early-exit)'
      )
    );
  } finally {
    rmSync(sourceProbe, { force: true });
    rmSync(testProbe, { force: true });
  }
});
