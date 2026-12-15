import fs from 'node:fs';
import path from 'node:path';
import {
  REPLAY_SANDBOX_SHELL_ENV,
  REPLAY_SANDBOX_WORKSPACE_ENV,
} from '../../../src/shared/replay-sandbox.js';

/**
 * Fail-closed launch check for replay sessions. The Kilo shell configuration
 * points at the wrapper-owned launcher; if the launcher is missing or can be
 * replaced by another user, the replay runtime must not start because Kilo
 * would otherwise fall back to an unrestricted system shell.
 */
export function assertReplaySandboxBoundary(env: Record<string, string>): void {
  const workspace = env[REPLAY_SANDBOX_WORKSPACE_ENV];
  if (workspace === undefined) return;
  if (!workspace.startsWith('/') || workspace === '/') {
    throw new Error('Replay sandbox boundary unavailable');
  }
  const shell = env[REPLAY_SANDBOX_SHELL_ENV];
  if (shell === undefined || !path.isAbsolute(shell)) {
    throw new Error('Replay sandbox boundary unavailable');
  }
  let stat: fs.Stats;
  try {
    // The runtime installer exposes installed bundles as root-owned symlinks.
    stat = fs.statSync(shell);
  } catch {
    throw new Error('Replay sandbox boundary unavailable');
  }
  if (!stat.isFile() || (stat.mode & 0o111) === 0) {
    throw new Error('Replay sandbox boundary unavailable');
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error('Replay sandbox boundary unavailable');
  }
  if (process.getuid?.() === 0 && stat.uid !== 0) {
    throw new Error('Replay sandbox boundary unavailable');
  }
  if (env.SHELL !== shell) {
    throw new Error('Replay sandbox boundary unavailable');
  }
  let config: unknown;
  try {
    config = JSON.parse(env.KILO_CONFIG_CONTENT ?? '{}');
  } catch {
    throw new Error('Replay sandbox boundary unavailable');
  }
  if (
    typeof config !== 'object' ||
    config === null ||
    (config as Record<string, unknown>).shell !== shell
  ) {
    throw new Error('Replay sandbox boundary unavailable');
  }
}
