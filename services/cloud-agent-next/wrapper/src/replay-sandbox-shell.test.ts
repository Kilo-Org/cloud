import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyReplayLandlock,
  isPathInsideWorkspace,
  landlockHandledFs,
  parseReplayShellArgs,
  REPLAY_SHELL_FAILURE_EXIT_CODE,
  replayPathRules,
  resolveReplayCwd,
  sanitizeReplayEnvironment,
  workloadIdentityFromPasswd,
  type ReplayBoundarySyscalls,
} from './replay-sandbox-shell.js';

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
    expect(landlockHandledFs(5)).toBe(0xffff);
  });

  test('fails closed when Landlock is unavailable, malformed, or does not block /proc', () => {
    const calls: string[] = [];
    const base = {
      landlockAbiVersion: () => 0,
      createRuleset: () => {
        calls.push('create');
        return 3;
      },
      addPathRule: () => 0,
      openPath: () => 3,
      closeFd: () => 0,
      setNoNewPrivs: () => 0,
      restrictSelf: () => 0,
      errno: () => 38,
    } satisfies ReplayBoundarySyscalls;
    expect(() => applyReplayLandlock(base, '/workspace/repo')).toThrow(
      'Linux Landlock is unavailable'
    );
    expect(calls).toEqual([]);

    const createFailed: ReplayBoundarySyscalls = {
      ...base,
      landlockAbiVersion: () => 6,
      createRuleset: () => -1,
      errno: () => 22,
    };
    expect(() => applyReplayLandlock(createFailed, '/workspace/repo')).toThrow(
      'Landlock ruleset creation failed'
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
    expect(() => applyReplayLandlock(probeOpen(), '/workspace/repo')).toThrow(
      'did not deny the out-of-workspace probe'
    );
  });

  test('enforces the requested Landlock domain before returning in the success path', () => {
    const events: string[] = [];
    const syscalls: ReplayBoundarySyscalls = {
      landlockAbiVersion: () => 6,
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
    applyReplayLandlock(syscalls, '/workspace/repo');
    expect(events[0]).toBe('create:65535:3:6');
    expect(events).toContain('no-new-privs');
    expect(events).toContain('restrict:3');
    expect(events).toContain('open:/proc/self/environ:524288');
  });

  test('refuses to run a shell when invocation or confinement inputs are missing', () => {
    const entry = fileURLToPath(new URL('./replay-sandbox-shell.ts', import.meta.url));
    const result = spawnSync(process.execPath, [entry, '-c', 'echo boundary-ran'], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    expect(result.status).toBe(REPLAY_SHELL_FAILURE_EXIT_CODE);
    expect(result.stdout).not.toContain('boundary-ran');
    expect(result.stderr).toContain('kilo-replay-shell:');
  });
});
