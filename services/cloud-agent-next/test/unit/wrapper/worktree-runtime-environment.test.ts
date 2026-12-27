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
    const env = buildWorktreeKiloEnvironment(identity.directory, '/runtime-home', auth, {}, {});

    for (const key of ['KILO_CONFIG_CONTENT', 'OPENCODE_CONFIG_CONTENT']) {
      const config: unknown = JSON.parse(env[key]);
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
    const env = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      overrides,
      overrides
    );
    expect(env.KILO_EXPERIMENTAL_BACKGROUND_SUBAGENTS).toBe('false');
    expect(env.KILO_DISABLE_CODEBASE_INDEXING).toBe('vscode-no-workspace');
    expect(JSON.parse(env.KILO_CONFIG_CONTENT).snapshot).toBe(false);
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT).snapshot).toBe(false);
  });

  it('limits code review runtimes to platform-provided Kilo configuration', () => {
    const overrides = { KILO_DISABLE_PROJECT_CONFIG: '', KILO_DISABLE_EXTERNAL_SKILLS: '0' };
    const reviewEnv = buildWorktreeKiloEnvironment(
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

    const webEnv = buildWorktreeKiloEnvironment(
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

  it('keeps the security-agent read-only permission floor over a wider runtime map', () => {
    const env = buildWorktreeKiloEnvironment(
      identity.directory,
      '/runtime-home',
      auth,
      {},
      {},
      undefined,
      {
        createdOnPlatform: 'security-agent',
        permission: {
          external_directory: 'allow',
          read: { '*': 'allow', '*.env': 'allow', '*.env.*': 'allow' },
          edit: 'allow',
          bash: 'allow',
          task: 'allow',
          webfetch: 'allow',
          websearch: 'allow',
          codesearch: 'allow',
          question: 'allow',
        },
      }
    );

    for (const key of ['KILO_CONFIG_CONTENT', 'OPENCODE_CONFIG_CONTENT']) {
      expect(JSON.parse(env[key])).toMatchObject({
        permission: {
          external_directory: 'deny',
          read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' },
          edit: 'deny',
          bash: 'deny',
          task: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          codesearch: 'deny',
          question: 'deny',
          glob: 'allow',
          grep: 'allow',
          list: 'allow',
          lsp: 'allow',
        },
      });
    }
  });
});
