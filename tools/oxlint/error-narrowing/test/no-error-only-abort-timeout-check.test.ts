import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const repositoryRoot = path.join(fixtureDirectory, '..', '..', '..', '..');
const oxlintBinary = path.join(repositoryRoot, 'node_modules', '.bin', 'oxlint');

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
      while (index < input.length && input[index] !== '\n') {
        index++;
      }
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

test('reports every Error-only TimeoutError and AbortError narrowing form', async () => {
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
        diagnostic.code === 'error-narrowing(no-error-only-abort-timeout-check)' &&
        diagnostic.message.includes('DOMException')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 19);
  assert.equal(exitCode, 1);
});

test('accepts DOMException-aware checks, other names, and non-name properties', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('enables the rule across services and packages while excluding tests and fixtures', () => {
  const config = JSON.parse(
    stripJsonComments(readFileSync(path.join(repositoryRoot, '.oxlintrc.json'), 'utf8'))
  ) as {
    readonly overrides: readonly {
      readonly files?: readonly string[];
      readonly excludeFiles?: readonly string[];
      readonly rules?: Readonly<Record<string, string>>;
    }[];
  };
  const override = config.overrides.find(
    candidate => candidate.rules?.['error-narrowing/no-error-only-abort-timeout-check'] === 'error'
  );

  assert.ok(override);
  assert.deepEqual([...(override.files ?? [])].sort(), ['packages/**/*.ts', 'services/**/*.ts']);
  for (const pattern of [
    '**/*.test.ts',
    '**/__tests__/**/*.ts',
    '**/test/**/*.ts',
    '**/tests/**/*.ts',
    '**/fixtures/**/*.ts',
  ]) {
    assert.ok(override.excludeFiles?.includes(pattern), `missing exclusion: ${pattern}`);
  }
});
