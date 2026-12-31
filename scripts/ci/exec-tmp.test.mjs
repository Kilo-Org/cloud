import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const EXEC_TMP_MODULE = fileURLToPath(new URL('./exec-tmp.mjs', import.meta.url));

function canExecute(directory) {
  if (!existsSync(directory)) return false;
  const probe = join(directory, `.exec-tmp-test-probe-${process.pid}`);
  try {
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(probe, 0o755);
    execFileSync(probe, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function findNoexecDir() {
  for (const candidate of ['/dev/shm', tmpdir()]) {
    if (existsSync(candidate) && !canExecute(candidate)) return candidate;
  }
  return undefined;
}

test('executableTempDir avoids a noexec TMPDIR and returns an executable directory', () => {
  if (process.platform === 'win32') {
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
          import { tmpdir } from 'node:os';
          import { executableTempDir } from ${JSON.stringify(EXEC_TMP_MODULE)};
          process.stdout.write(executableTempDir() === tmpdir() ? 'fallback' : 'other');
        `,
      ],
      { encoding: 'utf8' }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'fallback', 'exec-bit probing is POSIX-only');
    return;
  }
  const noexecDir = findNoexecDir();
  const childScript = `
    import { execFileSync } from 'node:child_process';
    import { chmodSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { executableTempDir } from ${JSON.stringify(EXEC_TMP_MODULE)};
    const dir = executableTempDir();
    const shim = join(dir, 'exec-tmp-test-shim');
    writeFileSync(shim, '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
    chmodSync(shim, 0o755);
    execFileSync(shim, { stdio: 'ignore' });
    process.stdout.write(dir);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: noexecDir ?? tmpdir() },
  });
  assert.equal(result.status, 0, result.stderr);
  const dir = result.stdout.trim();
  // The child removes its scratch dir on exit; when it fell back to one that
  // already does not exist, the child having executed a shim there is the proof.
  if (existsSync(dir)) {
    assert.ok(canExecute(dir), `returned temp dir ${dir} must be executable`);
  }
  if (noexecDir !== undefined) {
    assert.notEqual(dir, noexecDir, 'must not return the noexec TMPDIR');
  }
});
