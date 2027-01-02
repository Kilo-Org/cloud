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

const stripJsonComments = (input: string): string => {
  let output = '';
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === '/' && input[index + 1] === '/') {
      while (index < input.length && input[index] !== '\n') index++;
      output += '\n';
      continue;
    }
    if (char === '/' && input[index + 1] === '*') {
      index += 2;
      while (index < input.length && !(input[index] === '*' && input[index + 1] === '/')) {
        index++;
      }
      index++;
      continue;
    }
    output += char;
  }
  return output;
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

test('reports non-fatal TextDecoder and Buffer decodes flowing into JSON.parse', async () => {
  const fixture = 'invalid-utf8-json.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) => {
    if (line.endsWith('// reported')) return [{ line: index + 1, kind: 'text-decoder' }];
    if (line.endsWith('// reported-buffer')) return [{ line: index + 1, kind: 'buffer' }];
    return [];
  });
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic => diagnostic.code === 'strict-utf8-json(require-fatal-utf8-decoder)'
    )
  );
  const actual = report.diagnostics
    .map(diagnostic => ({
      line: source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length,
      message: diagnostic.message,
    }))
    .sort((left, right) => left.line - right.line);
  assert.equal(actual.length, expected.length);
  for (const [index, expectation] of expected.entries()) {
    const diagnostic = actual[index];
    assert.equal(diagnostic?.line, expectation.line);
    assert.ok(diagnostic?.message.includes('{ fatal: true }'));
    assert.ok(diagnostic?.message.includes('JSON.parse'));
    if (expectation.kind === 'buffer') {
      assert.ok(diagnostic?.message.includes('Buffer.prototype.toString()'));
    } else {
      assert.ok(!diagnostic?.message.includes('Buffer.prototype.toString()'));
    }
  }
  assert.equal(expected.length, 32);
  assert.equal(exitCode, 1);
});

test('applies the rule to cloud-agent-next production files outside tests and fixtures', () => {
  const config = JSON.parse(
    stripJsonComments(readFileSync(path.join(repoRoot, '.oxlintrc.json'), 'utf8'))
  ) as {
    overrides?: readonly {
      files?: readonly string[];
      excludeFiles?: readonly string[];
      rules?: Record<string, string>;
    }[];
  };
  const overrides = (config.overrides ?? []).filter(
    override => override.rules?.['strict-utf8-json/require-fatal-utf8-decoder'] === 'error'
  );

  assert.equal(overrides.length, 1);
  assert.ok(overrides[0]?.files?.includes('services/cloud-agent-next/src/**/*.ts'));
  assert.ok(overrides[0]?.files?.includes('services/sts/src/**/*.ts'));
  assert.ok(overrides[0]?.files?.includes('services/session-ingest/src/**/*.ts'));
  assert.ok(overrides[0]?.excludeFiles?.includes('**/*.test.ts'));
  assert.ok(overrides[0]?.excludeFiles?.includes('**/fixtures/**/*.ts'));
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
