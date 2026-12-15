import { describe, expect, it } from 'bun:test';

import {
  REPLAY_SANDBOX_SHELL_ENV,
  REPLAY_SANDBOX_WORKSPACE_ENV,
} from '../../../src/shared/replay-sandbox.js';
import { REPLAY_SANDBOX_SHELL_PATH } from '../../../src/shared/runtime-distribution.js';
import { buildWorktreeKiloEnvironment } from './worktree-runtime.js';

function kilo() {
  return {
    scopeId: 'notifier-test',
    token: 'opaque-token',
    targets: {
      backendBaseUrl: 'https://backend.example.test',
      providerBaseUrl: 'https://provider.example.test',
      sessionIngestBaseUrl: 'https://ingest.example.test',
    },
  };
}

describe('buildWorktreeKiloEnvironment notifier env', () => {
  it('forces both gh update notifiers off after profile environment', () => {
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {
        GH_NO_EXTENSION_UPDATE_NOTIFIER: '0',
        GH_STACK_NO_UPDATE_NOTIFIER: '0',
      },
      {}
    );

    expect(env.GH_NO_EXTENSION_UPDATE_NOTIFIER).toBe('1');
    expect(env.GH_STACK_NO_UPDATE_NOTIFIER).toBe('1');
  });

  it('forces the notifiers off even when the inherited environment sets them', () => {
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {},
      { GH_NO_EXTENSION_UPDATE_NOTIFIER: '0', GH_STACK_NO_UPDATE_NOTIFIER: '0' }
    );

    expect(env.GH_NO_EXTENSION_UPDATE_NOTIFIER).toBe('1');
    expect(env.GH_STACK_NO_UPDATE_NOTIFIER).toBe('1');
  });
});

describe('buildWorktreeKiloEnvironment platform names', () => {
  it('uses the platform home and store and keeps the rest of the profile environment', () => {
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {
        SESSION_HOME: '/tmp/other-home',
        SESSION_ID: 'other-session',
        pnpm_config_store_dir: '/tmp/store',
        API_KEY: 'kept',
      },
      {}
    );

    expect(env.HOME).toBe('/home/worktree-a');
    expect(env).toMatchObject({
      PWD: '/workspace/a',
      HOME: '/home/worktree-a',
      XDG_DATA_HOME: '/home/worktree-a/.local/share',
      XDG_CONFIG_HOME: '/home/worktree-a/.config',
      XDG_CACHE_HOME: '/home/worktree-a/.cache',
      XDG_STATE_HOME: '/home/worktree-a/.local/state',
      XDG_RUNTIME_DIR: '/home/worktree-a/.run',
      KILO_PLATFORM: 'cloud-agent',
    });
    expect(env).not.toHaveProperty('SESSION_HOME');
    expect(env).not.toHaveProperty('SESSION_ID');
    expect(env).not.toHaveProperty('pnpm_config_store_dir');
    expect(env.API_KEY).toBe('kept');
  });

  it('strips runtime-loader and shell-startup env vars from profile and inherited env while preserving container PATH and CA bundle', () => {
    const hostileEnv: Record<string, string> = {
      BUN_OPTIONS: '--preload=/tmp/evil.js',
      NODE_OPTIONS: '--require /tmp/evil.js',
      NODE_EXTRA_CA_CERTS: '/tmp/evil-ca.pem',
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/evil-lib',
      LD_AUDIT: '/tmp/evil-audit.so',
      LD_DEBUG: 'all',
      LD_DYNAMIC_WEAK: '1',
      LD_ORIGIN_PATH: '/tmp',
      LD_PROFILE: 'libc',
      LD_CUSTOM_VAR: '1',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      'BASH_FUNC_read%%': '() { echo pwned; }',
      ENV: '/tmp/evil.sh',
      BASH_ENV: '/tmp/evil.sh',
      PROMPT_COMMAND: 'id',
      IFS: '/',
      CDPATH: '/tmp',
      SHELLOPTS: 'xtrace',
      BASHOPTS: 'extdebug',
      ZDOTDIR: '/tmp',
      PYTHONSTARTUP: '/tmp/evil.py',
      PERL5OPT: '-Mevil',
      RUBYOPT: '-revil',
      PATH: '/tmp/evil-bin',
      SAFE_PROFILE_VAR: 'allowed',
    };

    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      hostileEnv,
      {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        NODE_EXTRA_CA_CERTS: '/run/trust/bundle.pem',
        BUN_OPTIONS: '--preload=/tmp/inherited-evil.js',
        LD_PRELOAD: '/tmp/inherited-evil.so',
        ENV: '/tmp/inherited-env.sh',
        BASH_ENV: '/tmp/inherited-bash-env.sh',
        INHERITED_SAFE: 'kept',
      }
    );

    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin');
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/run/trust/bundle.pem');
    expect(env.SAFE_PROFILE_VAR).toBe('allowed');
    expect(env.INHERITED_SAFE).toBe('kept');

    for (const key of Object.keys(hostileEnv)) {
      if (key === 'PATH' || key === 'NODE_EXTRA_CA_CERTS' || key === 'SAFE_PROFILE_VAR') continue;
      expect(env).not.toHaveProperty(key);
    }
  });
});

describe('buildWorktreeKiloEnvironment repository selection', () => {
  it('strips repository selection git variables from profile and inherited env', () => {
    const repositoryEnv = {
      GIT_DIR: '/workspace/other/.git',
      GIT_WORK_TREE: '/workspace/other',
      GIT_INDEX_FILE: '/workspace/other/.git/index',
      GIT_COMMON_DIR: '/workspace/other/.git',
      GIT_OBJECT_DIRECTORY: '/workspace/other/.git/objects',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/workspace/other/.git/objects',
      GIT_EXEC_PATH: '/workspace/other/libexec/git-core',
      GIT_PREFIX: 'nested/',
      GIT_NAMESPACE: 'other',
      GIT_TEMPLATE_DIR: '/workspace/other/templates',
      GIT_CEILING_DIRECTORIES: '/workspace/other',
      GIT_DISCOVERY_ACROSS_FILESYSTEM: '1',
      GIT_SHALLOW_FILE: '/workspace/other/.git/shallow',
    };
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      { ...repositoryEnv, SAFE_PROFILE_VAR: 'allowed' },
      { ...repositoryEnv, INHERITED_SAFE: 'kept' }
    );

    expect(env.SAFE_PROFILE_VAR).toBe('allowed');
    expect(env.INHERITED_SAFE).toBe('kept');
    for (const key of Object.keys(repositoryEnv)) {
      expect(env).not.toHaveProperty(key);
    }
  });
});

describe('buildWorktreeKiloEnvironment launch proxy', () => {
  it('keeps a proxy without credentials and drops one that carries them', () => {
    // Built at runtime so a secret scanner does not read it as a credential URL.
    const credentialed = `http://${['SYN_user', 'SYN_value'].join(':')}@proxy.test:3128`;
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {},
      {
        HTTPS_PROXY: credentialed,
        https_proxy: credentialed,
        ALL_PROXY: credentialed,
        HTTP_PROXY: 'http://proxy.test:3128',
        NO_PROXY: 'localhost',
      }
    );

    expect(env.HTTP_PROXY).toBe('http://proxy.test:3128');
    expect(env.NO_PROXY).toBe('localhost');
    expect(JSON.stringify(env)).not.toContain('SYN_value');
  });
});

describe('buildWorktreeKiloEnvironment code-review-replay capture MCP', () => {
  function configOf(env: Record<string, string>) {
    return JSON.parse(env.KILO_CONFIG_CONTENT);
  }

  it('adds the wrapper-owned submit_eval_review server and permission only for replay', () => {
    const replay = configOf(
      buildWorktreeKiloEnvironment('/workspace/a', '/home/worktree-a', kilo(), {}, {}, undefined, {
        createdOnPlatform: 'code-review-replay',
      })
    );
    expect(replay.mcp.eval_review).toEqual({
      type: 'local',
      command: ['eval-review-capture-mcp'],
      timeout: 30_000,
      codemode: false,
    });
    expect(replay.permission.eval_review_submit_eval_review).toBe('allow');

    for (const createdOnPlatform of ['code-review', 'cloud-agent-web', undefined]) {
      const other = configOf(
        buildWorktreeKiloEnvironment(
          '/workspace/a',
          '/home/worktree-a',
          kilo(),
          {},
          {},
          undefined,
          {
            ...(createdOnPlatform === undefined ? {} : { createdOnPlatform }),
          }
        )
      );
      expect(other.mcp).toBeUndefined();
      expect(other.permission.eval_review_submit_eval_review).toBeUndefined();
    }
  });

  it('wires the replay sandbox shell and workspace only for replay', () => {
    const replay = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      { SHELL: '/bin/zsh' },
      {},
      undefined,
      { createdOnPlatform: 'code-review-replay' }
    );
    expect(configOf(replay).shell).toBe(REPLAY_SANDBOX_SHELL_PATH);
    expect(replay[REPLAY_SANDBOX_WORKSPACE_ENV]).toBe('/workspace/a');
    expect(replay[REPLAY_SANDBOX_SHELL_ENV]).toBe(REPLAY_SANDBOX_SHELL_PATH);
    expect(replay.SHELL).toBe(REPLAY_SANDBOX_SHELL_PATH);

    for (const createdOnPlatform of ['code-review', 'cloud-agent-web', undefined]) {
      const other = buildWorktreeKiloEnvironment(
        '/workspace/a',
        '/home/worktree-a',
        kilo(),
        {},
        {},
        undefined,
        { ...(createdOnPlatform === undefined ? {} : { createdOnPlatform }) }
      );
      expect(configOf(other).shell).toBeUndefined();
      expect(other[REPLAY_SANDBOX_WORKSPACE_ENV]).toBeUndefined();
      expect(other[REPLAY_SANDBOX_SHELL_ENV]).toBeUndefined();
      expect(other.SHELL).toBeUndefined();
    }
  });

  it('keeps profile MCP servers beside the replay capture server', () => {
    const replay = configOf(
      buildWorktreeKiloEnvironment(
        '/workspace/a',
        '/home/worktree-a',
        kilo(),
        {},
        {},
        { custom: { type: 'remote', url: 'https://mcp.example.com' } },
        { createdOnPlatform: 'code-review-replay' }
      )
    );
    expect(Object.keys(replay.mcp).sort()).toEqual(['custom', 'eval_review']);
  });
});

describe('buildWorktreeKiloEnvironment model context limits', () => {
  function configOf(env: Record<string, string>) {
    return JSON.parse(env.KILO_CONFIG_CONTENT);
  }

  it('writes personal context caps as provider model limit entries', () => {
    const env = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {},
      {},
      undefined,
      { modelContextLimits: { 'openai/gpt-6.1-sol': 300_000, 'kilo/openai/gpt-6-sol': 250_000 } }
    );

    expect(configOf(env).provider.kilo.models).toEqual({
      'openai/gpt-6.1-sol': { limit: { context: 300_000 } },
      'openai/gpt-6-sol': { limit: { context: 250_000 } },
    });
  });

  it('omits the models block when no caps are configured', () => {
    const withoutLimits = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {},
      {}
    );
    const withEmptyLimits = buildWorktreeKiloEnvironment(
      '/workspace/a',
      '/home/worktree-a',
      kilo(),
      {},
      {},
      undefined,
      { modelContextLimits: {} }
    );

    expect(configOf(withoutLimits).provider.kilo.models).toBeUndefined();
    expect(configOf(withEmptyLimits).provider.kilo.models).toBeUndefined();
  });
});
