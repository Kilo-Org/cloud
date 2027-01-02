import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repositoryRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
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
  assert.equal(expected.length, 29);
  assert.equal(exitCode, 1);
});

test('applies the rule to cloud-agent-next production files outside tests and fixtures', () => {
  const config = JSON.parse(
    stripJsonComments(readFileSync(path.join(repositoryRoot, '.oxlintrc.json'), 'utf8'))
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
  assert.ok(overrides[0]?.files?.includes('apps/web/src/lib/**/*.ts'));
  assert.ok(overrides[0]?.excludeFiles?.includes('**/*.test.ts'));
  assert.ok(overrides[0]?.excludeFiles?.includes('**/fixtures/**/*.ts'));
  assert.ok(
    !overrides[0]?.excludeFiles?.includes('apps/web/src/lib/cloud-agent-next/aws-setup-client.ts')
  );
});

test('accepts fatal decoders, non-UTF-8 encodings, and decodes outside JSON.parse', async () => {
  const { exitCode, stdout } = await runOxlint('valid-utf8-json.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
