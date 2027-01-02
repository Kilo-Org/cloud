import { describe, expect, it } from 'vitest';
import {
  buildWorktreeKiloEnvironment,
  type WorktreeKiloAuth,
} from '../../../wrapper/src/control/worktree-runtime.js';

const identity = {
  sessionId: 'workspace_first',
  kiloSessionId: 'ses_first',
  directory: '/workspace/test-refresh',
};
const auth: WorktreeKiloAuth = {
  scopeId: 'worktree_refresh',
  token: 'real-kilo-original',
  containmentEnabled: false,
  organizationId: 'org-owner',
  targets: {
    backendBaseUrl: 'https://backend.example.test',
    providerBaseUrl: 'https://provider.example.test',
    sessionIngestBaseUrl: 'https://ingest.example.test',
  },
};

describe('cloud runtime feature configuration', () => {
  it('explicitly approves dotenv reads without enabling disabled tools', () => {
    const { env, config } = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      {},
      {}
    );

    for (const key of ['KILO_CONFIG_CONTENT', 'OPENCODE_CONFIG_CONTENT']) {
      expect(env[key]).toBeUndefined();
      expect(config).toMatchObject({
        permission: {
          read: { '*': 'allow', '*.env': 'allow', '*.env.*': 'allow' },
          suggest: 'deny',
          schedule_wakeup: 'deny',
          cron_create: 'deny',
        },
      });
    }
  });

  it('disables v1 background subagents, indexing and snapshots despite profile or inherited overrides', () => {
    const overrides = {
      KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS: 'true',
      KILO_DISABLE_CODEBASE_INDEXING: '',
      KILO_CONFIG_CONTENT: JSON.stringify({ snapshot: true }),
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ snapshot: true }),
    };
    const { env, config } = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      overrides,
      overrides
    );
    expect(env.KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS).toBe('false');
    expect(env.KILO_DISABLE_CODEBASE_INDEXING).toBe('vscode-no-workspace');
    expect(config.snapshot).toBe(false);
    expect(env.KILO_CONFIG_CONTENT).toBeUndefined();
    expect(env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it('limits code review runtimes to platform-provided Kilo configuration', () => {
    const overrides = { KILO_DISABLE_PROJECT_CONFIG: '', KILO_DISABLE_EXTERNAL_SKILLS: '0' };
    const { env: reviewEnv } = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      overrides,
      overrides,
      undefined,
      { createdOnPlatform: 'code-review' }
    );
    expect(reviewEnv.KILO_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(reviewEnv.KILO_DISABLE_EXTERNAL_SKILLS).toBe('1');

    const { env: webEnv } = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      {},
      {},
      undefined,
      { createdOnPlatform: 'cloud-agent-web' }
    );
    expect(webEnv.KILO_DISABLE_PROJECT_CONFIG).toBeUndefined();
    expect(webEnv.KILO_DISABLE_EXTERNAL_SKILLS).toBeUndefined();
  });
});
