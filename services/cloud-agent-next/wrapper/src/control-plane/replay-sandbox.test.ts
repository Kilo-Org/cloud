import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertReplaySandboxBoundary } from './replay-sandbox.js';

const temporaryRoots: string[] = [];

function shellFile(mode: number): string {
  const root = mkdtempSync(path.join(tmpdir(), 'replay-sandbox-launch-'));
  temporaryRoots.push(root);
  const file = path.join(root, 'kilo-replay-shell');
  writeFileSync(file, '#!/bin/sh\nexit 126\n');
  chmodSync(file, mode);
  return file;
}

function replayEnv(shell: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    KILO_REPLAY_WORKSPACE: '/workspace/repo',
    KILO_REPLAY_SHELL: shell,
    SHELL: shell,
    KILO_CONFIG_CONTENT: JSON.stringify({ shell }),
    ...overrides,
  };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('assertReplaySandboxBoundary', () => {
  test('ignores sessions without the replay workspace marker', () => {
    expect(() => assertReplaySandboxBoundary({ SHELL: '/bin/bash' })).not.toThrow();
  });

  test('accepts the verified replay launcher wired into the Kilo config', () => {
    const shell = shellFile(0o755);
    expect(() => assertReplaySandboxBoundary(replayEnv(shell))).not.toThrow();
  });

  test('follows the runtime installer symlink to the verified launcher', () => {
    const target = shellFile(0o755);
    const linkRoot = mkdtempSync(path.join(tmpdir(), 'replay-sandbox-link-'));
    temporaryRoots.push(linkRoot);
    const link = path.join(linkRoot, 'kilo-replay-shell');
    symlinkSync(target, link);
    expect(() => assertReplaySandboxBoundary(replayEnv(link))).not.toThrow();
  });

  test('rejects a missing, non-executable or writable launcher', () => {
    expect(() =>
      assertReplaySandboxBoundary(
        replayEnv('/nonexistent/kilo-replay-shell', {
          KILO_CONFIG_CONTENT: JSON.stringify({ shell: '/nonexistent/kilo-replay-shell' }),
        })
      )
    ).toThrow('Replay sandbox boundary unavailable');
    expect(() => assertReplaySandboxBoundary(replayEnv(shellFile(0o644)))).toThrow(
      'Replay sandbox boundary unavailable'
    );
    expect(() => assertReplaySandboxBoundary(replayEnv(shellFile(0o775)))).toThrow(
      'Replay sandbox boundary unavailable'
    );
    expect(() => assertReplaySandboxBoundary(replayEnv(shellFile(0o757)))).toThrow(
      'Replay sandbox boundary unavailable'
    );
  });

  test('rejects a config or SHELL that does not name the verified launcher', () => {
    const shell = shellFile(0o755);
    expect(() =>
      assertReplaySandboxBoundary(
        replayEnv(shell, { KILO_CONFIG_CONTENT: JSON.stringify({ shell: '/bin/bash' }) })
      )
    ).toThrow('Replay sandbox boundary unavailable');
    expect(() => assertReplaySandboxBoundary(replayEnv(shell, { SHELL: '/bin/bash' }))).toThrow(
      'Replay sandbox boundary unavailable'
    );
    expect(() => assertReplaySandboxBoundary(replayEnv(shell, { KILO_REPLAY_SHELL: '' }))).toThrow(
      'Replay sandbox boundary unavailable'
    );
    expect(() =>
      assertReplaySandboxBoundary(replayEnv(shell, { KILO_REPLAY_WORKSPACE: '/' }))
    ).toThrow('Replay sandbox boundary unavailable');
  });

  test('rejects a directory in place of the launcher file', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'replay-sandbox-dir-'));
    temporaryRoots.push(root);
    expect(() =>
      assertReplaySandboxBoundary(
        replayEnv(root, {
          KILO_CONFIG_CONTENT: JSON.stringify({ shell: root }),
          SHELL: root,
          KILO_REPLAY_SHELL: root,
        })
      )
    ).toThrow('Replay sandbox boundary unavailable');
  });
});
