import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./sign-proxy-release.mjs', import.meta.url));

test('--generate-key refuses to overwrite an existing trust store', t => {
  const outDir = mkdtempSync(join(tmpdir(), 'kilo-proxy-keys-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  execFileSync(process.execPath, [
    script,
    '--generate-key',
    '--key-id',
    'prod-2026-01',
    '--out-dir',
    outDir,
  ]);
  const trustStorePath = join(outDir, 'release-keys.json');
  const trustStore = readFileSync(trustStorePath, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(trustStore)), ['prod-2026-01']);

  let failure;
  try {
    execFileSync(
      process.execPath,
      [script, '--generate-key', '--key-id', 'prod-2026-02', '--out-dir', outDir],
      { stdio: 'pipe' }
    );
  } catch (error) {
    failure = error;
  }

  assert.ok(failure, 'the second --generate-key must exit non-zero');
  assert.equal(failure.status, 1);
  assert.match(String(failure.stderr), /release-keys\.json/);
  assert.equal(readFileSync(trustStorePath, 'utf8'), trustStore);
  assert.equal(existsSync(join(outDir, 'prod-2026-02.private.pem')), false);
});
