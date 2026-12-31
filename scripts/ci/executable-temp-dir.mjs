import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

function canExecuteIn(directory) {
  try {
    mkdirSync(directory, { recursive: true });
    const probeDir = mkdtempSync(join(directory, 'kwf-exec-probe-'));
    try {
      const probe = join(probeDir, 'probe');
      writeFileSync(probe, '#!/bin/sh\nexit 0\n');
      chmodSync(probe, 0o755);
      const result = spawnSync(probe, { stdio: 'ignore' });
      return result.status === 0;
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  } catch {
    return false;
  }
}

/**
 * Pick the first candidate directory that allows executing fixture files.
 * Exported so tests can exercise the noexec fallback and failure paths.
 */
export function resolveExecutableTempBase({ candidates, canExecute = canExecuteIn }) {
  for (const candidate of candidates) {
    if (!candidate || !canExecute(candidate)) continue;
    return resolve(candidate);
  }
  throw new Error('no executable temporary directory is available');
}

let tempBase;

function executableTempBase(repoRoot) {
  if (tempBase !== undefined) return tempBase;
  tempBase = resolveExecutableTempBase({
    candidates: [
      tmpdir(),
      process.env.RUNNER_TEMP,
      join(homedir(), '.cache'),
      dirname(resolve(repoRoot)),
      join(resolve(repoRoot), '.tmp'),
    ],
  });
  return tempBase;
}

// Test fixtures execute files such as fake binaries and hooks. A runner whose
// os.tmpdir() is mounted noexec cannot execute them, so fall back to another
// executable location outside the checkout when needed.
export function createExecutableTempDir(prefix, root = process.cwd()) {
  return mkdtempSync(join(executableTempBase(root), prefix));
}
