import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repoRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const probePrefix = '__no_abort_probe_';
const oxlintBinary = path.join(repoRoot, 'node_modules', '.bin', 'oxlint');

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlint = (
  fixture: string,
  config: string = 'oxlintrc.json',
  cwd: string = fixtureDirectory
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

test('reports every global AbortSignal.timeout call form', async () => {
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
        diagnostic.code === 'no-abort-signal-timeout(no-abort-signal-timeout)' &&
        diagnostic.message.includes('fetchWithTimeout') &&
        diagnostic.message.includes('withTimeoutSignal')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 13);
  assert.equal(exitCode, 1);
});

test('accepts helpers, other AbortSignal methods and shadowed identifiers', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

const probeSourceDirectories = [
  path.join(repoRoot, 'services', 'usage-ingest', 'src'),
  path.join(repoRoot, 'services', 'cloud-agent-next', 'src'),
  path.join(repoRoot, 'services', 'auto-routing', 'src'),
];

const removeStaleProbes = () => {
  for (const sourceDirectory of probeSourceDirectories) {
    for (const entry of readdirSync(sourceDirectory)) {
      if (entry.startsWith(probePrefix)) {
        rmSync(path.join(sourceDirectory, entry), { force: true });
      }
    }
  }
};

test('enforces the rule on worker sources through the repository config', async () => {
  removeStaleProbes();
  const probe = `export function probe() {\n  return AbortSignal.timeout(1_000);\n}\n`;
  const config = path.join(repoRoot, '.oxlintrc.json');
  const probes: string[] = [];
  try {
    for (const sourceDirectory of probeSourceDirectories) {
      const sourceProbe = path.join(sourceDirectory, `${probePrefix}${randomUUID()}.ts`);
      const testProbe = path.join(sourceDirectory, `${probePrefix}${randomUUID()}.test.ts`);
      probes.push(sourceProbe, testProbe);
      writeFileSync(sourceProbe, probe);
      writeFileSync(testProbe, probe);
      const sourceReport = JSON.parse(
        (await runOxlint(sourceProbe, config, repoRoot)).stdout
      ) as OxlintOutput;
      assert.ok(
        sourceReport.diagnostics.some(
          diagnostic => diagnostic.code === 'no-abort-signal-timeout(no-abort-signal-timeout)'
        ),
        `expected the rule to report source probe under ${sourceDirectory}`
      );
      const testReport = JSON.parse(
        (await runOxlint(testProbe, config, repoRoot)).stdout
      ) as OxlintOutput;
      assert.ok(
        testReport.diagnostics.every(
          diagnostic => diagnostic.code !== 'no-abort-signal-timeout(no-abort-signal-timeout)'
        ),
        `expected the rule to ignore test probe under ${sourceDirectory}`
      );
    }
  } finally {
    for (const probeFile of probes) {
      rmSync(probeFile, { force: true });
    }
  }
});
