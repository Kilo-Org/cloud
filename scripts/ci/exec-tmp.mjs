// Resolve a writable, executable temp directory for CI tasks.

import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const createdDirs = new Set();
let cached;

process.on('exit', () => {
  for (const dir of createdDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of scratch temp directories.
    }
  }
});

function canExecute(directory) {
  const probe = join(
    directory,
    `.exec-probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  try {
    writeFileSync(probe, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    chmodSync(probe, 0o755);
    execFileSync(probe, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  } finally {
    try {
      rmSync(probe, { force: true });
    } catch {
      // The probe is inert if cleanup fails.
    }
  }
}

function createExecutableDir(base) {
  const dir = mkdtempSync(join(base, 'kwf-exec-tmp-'));
  if (canExecute(dir)) {
    createdDirs.add(dir);
    return dir;
  }
  rmSync(dir, { recursive: true, force: true });
  return undefined;
}

/**
 * The default temp directory unless the runner mounts it noexec. Tests create
 * executable shims in temp, so those runners need a workspace-adjacent scratch
 * directory on an executable filesystem.
 */
export function executableTempDir() {
  if (cached !== undefined) return cached;
  try {
    if (canExecute(tmpdir())) {
      cached = tmpdir();
      return cached;
    }
  } catch {
    // Fall through to workspace-adjacent candidates.
  }
  for (const base of [dirname(repoRoot), '/var/tmp', repoRoot]) {
    try {
      const dir = createExecutableDir(base);
      if (dir !== undefined) {
        cached = dir;
        return dir;
      }
    } catch {
      // Try the next writable location.
    }
  }
  cached = tmpdir();
  return cached;
}
