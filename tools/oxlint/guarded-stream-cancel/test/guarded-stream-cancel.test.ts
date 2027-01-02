import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const fixtureDirectory = path.join(testDirectory, '..', 'fixtures');
const repositoryRoot = path.join(testDirectory, '..', '..', '..', '..');
const oxlintBinary = path.join(repositoryRoot, 'node_modules', '.bin', 'oxlint');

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

const runRepoOxlint = (config: string, files: readonly string[]) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', config, '--format', 'json', ...files],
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

const guardedDiagnostics = (report: OxlintOutput) =>
  report.diagnostics.filter(diagnostic => diagnostic.code.startsWith('guarded-stream-cancel('));

test('applies the rule to ai-gateway-secure-proxy and mobile sources', async () => {
  const cases = [
    {
      name: 'ai-gateway-secure-proxy',
      config: '.oxlintrc.json',
      cleanFiles: ['apps/ai-gateway-secure-proxy/src/lib/secure-proxy.ts'],
      fixtureDirectory: path.join(repositoryRoot, 'apps', 'ai-gateway-secure-proxy', 'src', 'lib'),
    },
    {
      name: 'mobile',
      config: 'apps/mobile/.oxlintrc.json',
      cleanFiles: [
        'apps/mobile/src/lib/artifacts/artifact-crawl.ts',
        'apps/mobile/src/lib/chat/backend-request.ts',
        'apps/mobile/src/lib/share-remote-file.ts',
        'apps/mobile/src/lib/tool-summary-translation/tool-summary-translation-client.ts',
      ],
      fixtureDirectory: path.join(repositoryRoot, 'apps', 'mobile', 'src', 'lib'),
    },
  ];

  for (const { name, config, cleanFiles, fixtureDirectory: targetDirectory } of cases) {
    const clean = await runRepoOxlint(config, cleanFiles);
    assert.deepEqual(
      guardedDiagnostics(JSON.parse(clean.stdout) as OxlintOutput),
      [],
      `${name} clean files must not report guarded-stream-cancel diagnostics`
    );
    assert.equal(clean.exitCode, 0, `${name} clean files must pass oxlint`);

    const temporaryDirectory = mkdtempSync(path.join(targetDirectory, '.cancel-fixture-'));
    try {
      const invalidSource = path.join(temporaryDirectory, 'invalid-cancel.ts');
      writeFileSync(
        invalidSource,
        'export async function f(response: Response) {\n  await response.body?.cancel();\n}\n'
      );
      const invalid = await runRepoOxlint(config, [path.relative(repositoryRoot, invalidSource)]);
      assert.deepEqual(
        guardedDiagnostics(JSON.parse(invalid.stdout) as OxlintOutput).map(
          diagnostic => diagnostic.code
        ),
        ['guarded-stream-cancel(require-rejection-handling)'],
        `${name} unguarded cancel must be reported`
      );
      assert.equal(invalid.exitCode, 1);
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
});

test('reports awaited stream cancel calls without rejection handling', async () => {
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
        diagnostic.code === 'guarded-stream-cancel(require-rejection-handling)' &&
        diagnostic.message.includes('.catch(...)') &&
        diagnostic.message.includes('try { ... } catch')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 30);
  assert.equal(exitCode, 1);
});

test('applies the rule to audit-relay service sources', async () => {
  const serviceFiles = [
    'services/audit-relay/src/relay/axiom.ts',
    'services/audit-relay/src/relay/infisical-audit.ts',
    'services/audit-relay/src/relay/slack.ts',
  ];
  const runRootOxlint = async (files: readonly string[]) => {
    const { promise, resolve } = Promise.withResolvers<{
      exitCode: number | undefined;
      stdout: string;
    }>();
    execFile(
      oxlintBinary,
      ['--config', '.oxlintrc.json', '--format', 'json', ...files],
      { cwd: repositoryRoot },
      (error, stdout) => {
        resolve({
          exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
          stdout,
        });
      }
    );
    const { exitCode, stdout } = await promise;
    return { exitCode, report: JSON.parse(stdout) as OxlintOutput };
  };

  const clean = await runRootOxlint(serviceFiles);
  assert.deepEqual(
    clean.report.diagnostics.filter(diagnostic =>
      diagnostic.code.startsWith('guarded-stream-cancel(')
    ),
    []
  );
  assert.equal(clean.exitCode, 0);

  const temporaryDirectory = mkdtempSync(
    path.join(repositoryRoot, 'services', 'audit-relay', 'src', 'relay', '.cancel-fixture-')
  );
  try {
    const invalidSource = path.join(temporaryDirectory, 'invalid-cancel.ts');
    writeFileSync(
      invalidSource,
      'export async function f(response: Response) {\n  await response.body?.cancel();\n}\n'
    );
    const invalid = await runRootOxlint([path.relative(repositoryRoot, invalidSource)]);
    assert.deepEqual(
      invalid.report.diagnostics
        .filter(diagnostic => diagnostic.code.startsWith('guarded-stream-cancel('))
        .map(diagnostic => diagnostic.code),
      ['guarded-stream-cancel(require-rejection-handling)']
    );
    assert.equal(invalid.exitCode, 1);
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});

test('accepts guarded cancel calls, unawaited cancel calls and non-stream receivers', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
