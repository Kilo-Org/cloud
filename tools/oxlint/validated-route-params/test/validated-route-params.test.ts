import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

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

function expectedReportedLines(fixture: string): number[] {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  return source
    .split('\n')
    .flatMap((line, index) => (line.endsWith('// reported') ? [index + 1] : []));
}

async function assertReportsOnlyMarkedLines(
  fixture: string,
  expectedRule: { readonly code: string; readonly message: string } = {
    code: 'validated-route-params(require-parsed-param)',
    message: 'parseParam',
  }
): Promise<void> {
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const expected = expectedReportedLines(fixture);
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === expectedRule.code && diagnostic.message.includes(expectedRule.message)
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(exitCode, 1);
}

test('reports path params used without a validator in every access form', async () => {
  assert.equal(expectedReportedLines('[owner]/[repo].tsx').length, 10);
  await assertReportsOnlyMarkedLines('[owner]/[repo].tsx');
});

test('reports a required inline string param even outside a bracketed route file', async () => {
  assert.equal(expectedReportedLines('required-key.tsx').length, 1);
  await assertReportsOnlyMarkedLines('required-key.tsx');
});

test('reports optional identifier query params used without a validator', async () => {
  assert.equal(expectedReportedLines('optional-id.tsx').length, 4);
  await assertReportsOnlyMarkedLines('optional-id.tsx');
});

test('reports raw dynamic segments in route templates and accepts encodeRouteSegment', async () => {
  assert.equal(expectedReportedLines('encoded-route-segment.tsx').length, 13);
  await assertReportsOnlyMarkedLines('encoded-route-segment.tsx', {
    code: 'validated-route-params(require-encoded-route-segment)',
    message: 'encodeRouteSegment',
  });
});

test('accepts parser helpers, safeParse, optional query params, catch-all params, and other hooks', async () => {
  for (const fixture of [
    'valid/[id].tsx',
    'valid/optional-id.tsx',
    '[...identity]/index.tsx',
    'custom-hook.tsx',
    'valid/encoded-route-segment.test-fixture.tsx',
  ]) {
    const { exitCode, stdout } = await runOxlint(fixture);
    const report = JSON.parse(stdout) as OxlintOutput;
    assert.deepEqual(report.diagnostics, []);
    assert.equal(exitCode, 0);
  }
});
