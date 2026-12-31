import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));
const oxlintBinary = path.join(
  testDirectory,
  '..',
  '..',
  '..',
  '..',
  'node_modules',
  '.bin',
  'oxlint'
);
const fixtureDirectory = (name: string) => path.join(testDirectory, '..', 'fixtures', name);
const ruleCode = 'notification-focus-extension(no-payload-classification)';

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
  }[];
};

type FixtureName = 'valid' | 'invalid-classifies' | 'invalid-skips-focus' | 'missing-extension';

function runOxlint(fixture: FixtureName) {
  const directory = fixtureDirectory(fixture);
  const { promise, resolve, reject } = Promise.withResolvers<{
    exitCode: number | undefined;
    output: OxlintOutput;
  }>();
  execFile(
    oxlintBinary,
    [
      '--config',
      'oxlintrc.json',
      '--format',
      'json',
      path.join('src', 'lib', 'notification-focus-filter.ts'),
    ],
    { cwd: directory },
    (error, stdout, stderr) => {
      let output: OxlintOutput;
      try {
        output = JSON.parse(stdout) as OxlintOutput;
      } catch {
        reject(
          new Error(
            `oxlint did not produce JSON output for the ${fixture} fixture (exit code ${
              error === null ? 0 : String(error.code)
            }): ${stderr}`
          )
        );
        return;
      }
      resolve({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
        output,
      });
    }
  );
  return promise;
}

test('accepts an extension that applies the stored Focus choice without classifying payloads', async () => {
  const { exitCode, output } = await runOxlint('valid');
  assert.equal(exitCode, 0);
  assert.deepEqual(output.diagnostics, []);
});

test('reports an extension that classifies push payloads', async () => {
  const { exitCode, output } = await runOxlint('invalid-classifies');
  assert.notEqual(exitCode, 0);
  assert.ok(
    output.diagnostics.some(
      diagnostic =>
        diagnostic.code === ruleCode && /Keep push classification/.test(diagnostic.message)
    )
  );
});

test('reports an extension that skips the stored Focus choice', async () => {
  const { exitCode, output } = await runOxlint('invalid-skips-focus');
  assert.notEqual(exitCode, 0);
  assert.ok(
    output.diagnostics.some(
      diagnostic =>
        diagnostic.code === ruleCode && /Keep push classification/.test(diagnostic.message)
    )
  );
});

test('reports when the iOS notification service extension cannot be read', async () => {
  const { exitCode, output } = await runOxlint('missing-extension');
  assert.notEqual(exitCode, 0);
  assert.ok(
    output.diagnostics.some(
      diagnostic =>
        diagnostic.code === ruleCode &&
        /Could not read the iOS notification/.test(diagnostic.message)
    )
  );
});
