import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./live-e2e.mjs', import.meta.url));
const sessionGrantSource = fileURLToPath(new URL('./session-grant.mjs', import.meta.url));
const contractSource = fileURLToPath(
  new URL('../src/session-grant-contract.json', import.meta.url)
);

test('live e2e rejects a wrangler spawn failure promptly', () => {
  const root = mkdtempSync(join(tmpdir(), 'live-e2e-spawn-'));
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'src'), { recursive: true });
    copyFileSync(source, join(root, 'scripts', 'live-e2e.mjs'));
    copyFileSync(sessionGrantSource, join(root, 'scripts', 'session-grant.mjs'));
    copyFileSync(contractSource, join(root, 'src', 'session-grant-contract.json'));
    const child = spawnSync(process.execPath, [join(root, 'scripts', 'live-e2e.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(child.error, undefined);
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /Wrangler failed to start: spawn .*wrangler ENOENT/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
