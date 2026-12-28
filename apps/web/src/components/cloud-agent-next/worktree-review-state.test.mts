import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const jestIt = (
  globalThis as {
    it?: (name: string, fn: () => void, timeout?: number) => unknown;
  }
).it;

function runNodeSuite() {
  const result = spawnSync(
    process.execPath,
    [
      '--conditions=import',
      '--import',
      'tsx',
      '--test',
      join(dirname(fileURLToPath(import.meta.url)), 'worktree-review-state.node-suite.mts'),
    ],
    { timeout: 25_000, stdio: 'pipe', encoding: 'utf8' }
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

if (jestIt) {
  jestIt('passes page-owned worktree review state node tests', runNodeSuite, 30_000);
} else {
  it('passes page-owned worktree review state node tests', runNodeSuite);
}
