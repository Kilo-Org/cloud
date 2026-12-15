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
    expect(env).not.toHaveProperty('SESSION_HOME');
    expect(env).not.toHaveProperty('SESSION_ID');
    expect(env).not.toHaveProperty('pnpm_config_store_dir');
    expect(env.API_KEY).toBe('kept');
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
