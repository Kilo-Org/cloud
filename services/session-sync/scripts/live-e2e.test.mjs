import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./live-e2e.mjs', import.meta.url));

test('live e2e rejects a wrangler spawn failure promptly', () => {
  const root = mkdtempSync(join(tmpdir(), 'live-e2e-spawn-'));
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    copyFileSync(source, join(root, 'scripts', 'live-e2e.mjs'));
    const jose = join(root, 'node_modules', 'jose');
    mkdirSync(jose, { recursive: true });
    writeFileSync(
      join(jose, 'package.json'),
      JSON.stringify({ name: 'jose', type: 'module', exports: './index.js' })
    );
    writeFileSync(join(jose, 'index.js'), 'export class SignJWT {}\n');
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
