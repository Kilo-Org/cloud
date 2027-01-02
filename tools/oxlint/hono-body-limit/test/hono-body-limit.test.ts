import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('reports Hono route handlers that parse JSON bodies without bodyLimit middleware', async () => {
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
        diagnostic.code === 'hono-body-limit(require-body-limit)' &&
        diagnostic.message.includes('bodyLimit')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 47);
  assert.equal(exitCode, 1);
});

test('accepts inline and local bodyLimit middleware and ignores non-Hono, non-JSON, and shadowed context reads', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

const repositoryRoot = path.join(fixtureDirectory, '..', '..', '..', '..');

const runRepositoryOxlint = (probe: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', '.oxlintrc.json', '--format', 'json', probe],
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

const unboundedRouteProbe = `import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';

const app = new Hono();

app.post('/unbounded', async c => {
  const body: unknown = await c.req.json();
  return c.json(body);
});

app.post('/bounded', bodyLimit({ maxSize: 1024 }), async c => {
  const body: unknown = await c.req.json();
  return c.json(body);
});

app.post('/typed-unbounded', async (c: Context<{ Bindings: { token: string } }>) => {
  const body: unknown = await c.req.json();
  return c.json(body);
});
`;

test('repository config covers code-review-infra and cloud-agent-next route handlers', async () => {
  const probes = [
    path.join('services', 'code-review-infra', 'src', '__hono_body_limit_probe__.ts'),
    path.join('services', 'cloud-agent-next', 'src', '__hono_body_limit_probe__.ts'),
  ];
  const testProbe = path.join(
    'services',
    'cloud-agent-next',
    'src',
    '__hono_body_limit_probe__.test.ts'
  );
  try {
    for (const probe of [...probes, testProbe]) {
      writeFileSync(path.join(repositoryRoot, probe), unboundedRouteProbe);
    }
    for (const probe of probes) {
      const { exitCode, stdout } = await runRepositoryOxlint(probe);
      const report = JSON.parse(stdout) as OxlintOutput;
      const bodyLimitDiagnostics = report.diagnostics.filter(
        diagnostic => diagnostic.code === 'hono-body-limit(require-body-limit)'
      );
      assert.equal(exitCode, 1);
      assert.equal(bodyLimitDiagnostics.length, 2);
      assert.ok(bodyLimitDiagnostics.every(diagnostic => diagnostic.message.includes('bodyLimit')));
    }
    const { exitCode, stdout } = await runRepositoryOxlint(testProbe);
    const report = JSON.parse(stdout) as OxlintOutput;
    assert.equal(exitCode, 0);
    assert.deepEqual(report.diagnostics, []);
  } finally {
    for (const probe of [...probes, testProbe]) {
      rmSync(path.join(repositoryRoot, probe), { force: true });
    }
  }
});
