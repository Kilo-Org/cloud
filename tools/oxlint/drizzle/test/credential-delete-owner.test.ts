import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const oxlintBinary = path.join(
  fixtureDirectory,
  '..',
  '..',
  '..',
  '..',
  '..',
  'node_modules',
  '.bin',
  'oxlint'
);

type OxlintOutput = {
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
};

const runOxlint = () => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', 'credential-deletes.ts'],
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

test('reports credential table deletes through imports, aliases and namespaces only', async () => {
  const { exitCode, stdout } = await runOxlint();
  const report = JSON.parse(stdout) as OxlintOutput;
  assert.deepEqual(
    report.diagnostics.map(diagnostic => diagnostic.code),
    Array(3).fill('drizzle(credential-delete-owner)')
  );
  assert.deepEqual(
    report.diagnostics.map(diagnostic => /`(\w+)`/.exec(diagnostic.message)?.[1]).sort(),
    ['passkey_credentials', 'user_auth_provider', 'user_auth_provider']
  );
  assert.equal(exitCode, 1);
});
