import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyReplayLandlock,
  isPathInsideWorkspace,
  landlockHandledFs,
  parseReplayShellArgs,
  REPLAY_SANDBOX_REFUSAL_EVENT,
  REPLAY_SHELL_FAILURE_EXIT_CODE,
  replayPathRules,
  replayRefusalEvent,
  ReplayShellRefusalError,
  resolveReplayCwd,
  sanitizeReplayEnvironment,
  workloadIdentityFromPasswd,
  type ReplayBoundarySyscalls,
  type ReplayRefusalCode,
} from './replay-sandbox-shell.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function passingSyscalls(abiVersion: number, events: string[] = []): ReplayBoundarySyscalls {
  return {
    landlockAbiVersion: () => abiVersion,
    createRuleset: (handledFs, handledNet, abi) => {
      events.push(`create:${handledFs}:${handledNet}:${abi}`);
      return 3;
    },
    addPathRule: (fd, allowed, parentFd) => {
      events.push(`rule:${fd}:${allowed}:${parentFd}`);
      return 0;
    },
    openPath: (value, flags) => {
      events.push(`open:${value}:${flags}`);
      return value === '/proc/self/environ' ? -1 : 4;
    },
    closeFd: fd => {
      events.push(`close:${fd}`);
      return 0;
    },
    setNoNewPrivs: () => {
      events.push('no-new-privs');
      return 0;
    },
    restrictSelf: fd => {
      events.push(`restrict:${fd}`);
      return 0;
    },
    errno: () => 13,
  };
}

function refusalCode(action: () => void): ReplayRefusalCode {
  try {
    action();
  } catch (error) {
    if (error instanceof ReplayShellRefusalError) return error.code;
    throw error;
  }
  throw new Error('expected a replay shell refusal');
}

describe('replay shell launcher contract', () => {
  test('accepts only the shell -c command form', () => {
    expect(parseReplayShellArgs(['-c', 'ls'])).toEqual({ command: 'ls' });
    expect(parseReplayShellArgs([])).toBeNull();
    expect(parseReplayShellArgs(['-c'])).toBeNull();
    expect(parseReplayShellArgs(['-l', '-c', 'ls'])).toBeNull();
    expect(parseReplayShellArgs(['-c', 'ls', 'extra'])).toBeNull();
  });

  test('confines the working directory to the real workspace path', () => {
    expect(isPathInsideWorkspace('/workspace/repo', '/workspace/repo')).toBe(true);
    expect(isPathInsideWorkspace('/workspace/repo', '/workspace/repo/src')).toBe(true);
    expect(isPathInsideWorkspace('/workspace/repo', '/workspace/other')).toBe(false);
    expect(isPathInsideWorkspace('/workspace/repo', '/workspace/repository')).toBe(false);
    expect(isPathInsideWorkspace('/workspace/repo', '/etc')).toBe(false);
    expect(() => resolveReplayCwd('/workspace/repo', '/etc')).toThrow('outside the workspace');
  });

  test('scrubs session credentials and unrelated environment from the command', () => {
    const env = sanitizeReplayEnvironment(
      {
        KILOCODE_TOKEN: 'synthetic-token',
        KILO_AUTH_CONTENT: '{"kilo":{"type":"api","key":"synthetic-token"}}',
        KILO_CONFIG_CONTENT: '{"provider":{}}',
        XDG_DATA_HOME: '/workspace-fixture/home-sentinel',
        HTTP_PROXY: 'http://proxy.example.test',
        GIT_TOKEN: 'synthetic-git-token',
        LANG: 'en_US.UTF-8',
        TZ: 'UTC',
        TERM: 'xterm-256color',
      },
      { workspaceReal: '/workspace/repo', cwdReal: '/workspace/repo' }
    );
    expect(env).toEqual({
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      HOME: '/nonexistent',
      SHELL: '/bin/bash',
      PWD: '/workspace/repo',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      TZ: 'UTC',
      TERM: 'xterm-256color',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '/workspace/repo',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    });
  });

  test('drops environment values that are not simple tokens', () => {
    const env = sanitizeReplayEnvironment(
      { LANG: 'en_US.UTF-8;touch /tmp/x', TZ: '../../etc/passwd' },
      { workspaceReal: '/workspace/repo', cwdReal: '/workspace/repo' }
    );
    expect(env.LANG).toBe('C.UTF-8');
    expect(env.TZ).toBeUndefined();
  });

  test('resolves the workload identity from passwd with the image default fallback', () => {
    expect(
      workloadIdentityFromPasswd(
        'root:x:0:0:root:/root:/bin/sh\nkilo-workload:x:10001:10001::/home/kilo-workload:/usr/sbin/nologin\n'
      )
    ).toEqual({
      uid: 10001,
      gid: 10001,
    });
    expect(workloadIdentityFromPasswd('root:x:0:0:root:/root:/bin/sh\n')).toEqual({
      uid: 10001,
      gid: 10001,
    });
  });

  test('grants only read access to the workspace and read/execute to toolchain paths', () => {
    const rules = replayPathRules('/workspace/repo');
    const workspace = rules.find(rule => rule.path === '/workspace/repo');
    expect(workspace).toEqual({
      path: '/workspace/repo',
      kind: 'dir',
      access: (1 << 2) | (1 << 3),
      required: true,
    });
    for (const forbidden of ['/proc', '/etc', '/home', '/root', '/tmp', '/var', '/opt']) {
      expect(rules.some(rule => rule.path === forbidden)).toBe(false);
    }
    const usr = rules.find(rule => rule.path === '/usr');
    expect(usr?.access).toBe((1 << 0) | (1 << 2) | (1 << 3));
    const writeBits =
      (1 << 1) |
      (1 << 4) |
      (1 << 5) |
      (1 << 6) |
      (1 << 7) |
      (1 << 8) |
      (1 << 9) |
      (1 << 10) |
      (1 << 11) |
      (1 << 12) |
      (1 << 14);
    for (const rule of rules) {
      if (rule.path === '/dev/null' || rule.path === '/dev/zero' || rule.path === '/dev/full')
        continue;
      expect(rule.access & writeBits).toBe(0);
    }
  });

  test('selects the kernel filesystem rights supported by the Landlock ABI', () => {
    expect(landlockHandledFs(1)).toBe(0x1fff);
    expect(landlockHandledFs(2)).toBe(0x3fff);
    expect(landlockHandledFs(3)).toBe(0x7fff);
    expect(landlockHandledFs(4)).toBe(0x7fff);
    expect(landlockHandledFs(5)).toBe(0xffff);
  });

  test('refuses Landlock ABI 1-3 and every ruleset or probe failure with a fixed code', () => {
    for (const abi of [1, 2, 3]) {
      const calls: string[] = [];
      const syscalls = passingSyscalls(abi, calls);
      expect(refusalCode(() => applyReplayLandlock(syscalls, '/workspace/repo'))).toBe(
        'landlock_abi_too_old'
      );
      expect(calls).toEqual([]);
    }
    expect(refusalCode(() => applyReplayLandlock(passingSyscalls(0), '/workspace/repo'))).toBe(
      'landlock_unsupported'
    );

    const failedCreate: ReplayBoundarySyscalls = {
      ...passingSyscalls(6),
      createRuleset: () => -1,
      errno: () => 22,
    };
    expect(refusalCode(() => applyReplayLandlock(failedCreate, '/workspace/repo'))).toBe(
      'ruleset_failed'
    );

    const failedRule: ReplayBoundarySyscalls = {
      ...passingSyscalls(6),
      addPathRule: () => -1,
      errno: () => 22,
    };
    expect(refusalCode(() => applyReplayLandlock(failedRule, '/workspace/repo'))).toBe(
      'ruleset_failed'
    );

    const failedRestrict: ReplayBoundarySyscalls = {
      ...passingSyscalls(6),
      restrictSelf: () => -1,
    };
    expect(refusalCode(() => applyReplayLandlock(failedRestrict, '/workspace/repo'))).toBe(
      'ruleset_failed'
    );

    const probeOpen = (): ReplayBoundarySyscalls => {
      let restricted = false;
      return {
        landlockAbiVersion: () => 6,
        createRuleset: () => 3,
        addPathRule: () => 0,
        openPath: (_value, flags) => {
          if (flags === 0x80000) return restricted ? 9 : 4;
          return 5;
        },
        closeFd: () => 0,
        setNoNewPrivs: () => 0,
        restrictSelf: () => {
          restricted = true;
          return 0;
        },
        errno: () => 2,
      };
    };
    expect(refusalCode(() => applyReplayLandlock(probeOpen(), '/workspace/repo'))).toBe(
      'environ_probe_failed'
    );
  });

  test('proceeds on Landlock ABI 4 and newer with filesystem and network rights', () => {
    for (const abi of [4, 5, 6]) {
      const events: string[] = [];
      applyReplayLandlock(passingSyscalls(abi, events), '/workspace/repo');
      expect(events[0]).toBe(`create:${landlockHandledFs(abi)}:3:${abi}`);
      expect(events).toContain('no-new-privs');
      expect(events).toContain('restrict:3');
      expect(events).toContain('open:/proc/self/environ:524288');
    }
  });

  test('emits a stable countable refusal event with no command, path or credential', () => {
    for (const code of [
      'launcher_invalid',
      'landlock_unsupported',
      'landlock_abi_too_old',
      'ruleset_failed',
      'privilege_drop_failed',
      'environ_probe_failed',
    ] satisfies ReplayRefusalCode[]) {
      expect(JSON.parse(replayRefusalEvent(code))).toEqual({
        event: REPLAY_SANDBOX_REFUSAL_EVENT,
        code,
      });
      expect(replayRefusalEvent(code)).not.toContain('/');
      expect(replayRefusalEvent(code)).not.toContain('boundary-ran');
    }
  });

  test('refuses to run a shell when invocation or confinement inputs are missing and logs the event', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'replay-shell-event-'));
    temporaryDirectories.push(directory);
    const logPath = path.join(directory, 'wrapper.log');
    const entry = fileURLToPath(new URL('./replay-sandbox-shell.ts', import.meta.url));
    const result = spawnSync(process.execPath, [entry, '-c', 'echo boundary-ran'], {
      env: {
        PATH: process.env.PATH ?? '',
        WRAPPER_LOG_PATH: logPath,
        KILOCODE_TOKEN: 'synthetic-token-496',
      },
      encoding: 'utf8',
    });
    const expected = `${replayRefusalEvent('launcher_invalid')}\n`;
    expect(result.status).toBe(REPLAY_SHELL_FAILURE_EXIT_CODE);
    expect(result.stdout).not.toContain('boundary-ran');
    expect(result.stderr).toContain(
      JSON.stringify({ event: REPLAY_SANDBOX_REFUSAL_EVENT, code: 'launcher_invalid' })
    );
    expect(readFileSync(logPath, 'utf8')).toContain(expected);
    const emitted = `${result.stderr}\n${readFileSync(logPath, 'utf8')}`;
    expect(emitted).not.toContain('boundary-ran');
    expect(emitted).not.toContain('synthetic-token-496');
    expect(emitted).not.toContain(directory);
  });
});
