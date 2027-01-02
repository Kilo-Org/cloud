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

test('reports new-tab links and window.open calls missing noopener or noreferrer', async () => {
  const fixture = 'invalid.tsx';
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
        diagnostic.code === 'new-tab-noopener(require-noopener-noreferrer)' &&
        diagnostic.message.includes('noopener') &&
        diagnostic.message.includes('noreferrer')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 36);
  assert.equal(exitCode, 1);
});

test('applies the rule to all web component and admin TSX files outside tests and fixtures', () => {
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
    override => override.rules?.['new-tab-noopener/require-noopener-noreferrer'] === 'error'
  );

  assert.equal(overrides.length, 1);
  assert.deepEqual(overrides[0].files, [
    'apps/web/src/components/**/*.tsx',
    'apps/web/src/app/admin/**/*.tsx',
  ]);
  assert.ok(overrides[0].excludeFiles?.includes('**/*.test.tsx'));
  assert.ok(overrides[0].excludeFiles?.includes('**/fixtures/**/*.tsx'));
  assert.ok(
    overrides[0].excludeFiles?.includes('apps/web/src/app/admin/components/Kiloclaw*/**/*.tsx')
  );
  assert.ok(overrides[0].excludeFiles?.includes('apps/web/src/app/admin/components/Kiloclaw*.tsx'));
  assert.ok(
    overrides[0].excludeFiles?.includes(
      'apps/web/src/app/admin/components/UserAdmin/UserAdminKiloClaw.tsx'
    )
  );
});

test('accepts same-tab links, non-window open calls, and calls with both tokens', async () => {
  const { exitCode, stdout } = await runOxlint('valid.tsx');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});
