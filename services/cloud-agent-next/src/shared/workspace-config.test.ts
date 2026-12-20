import { describe, expect, it } from 'vitest';
import {
  attachmentSpecFromRouteSpec,
  projectRuntimeProfileFields,
  workspaceConfigFromSpec,
  workspaceConfigRuntimeKey,
} from './workspace-config.js';
import {
  attachmentSpecSchema,
  WORKSPACE_CONFIG_FIELDS,
  workspaceConfigSchema,
  type ControlPlaneRouteSpec,
} from './control-plane-protocol.js';

const HEAVY: Partial<ControlPlaneRouteSpec> = {
  env: { WORKSPACE_SETTING: 'creator', PRIVATE_SETTING: 'decrypted-value' },
  secretEnvKeys: ['PRIVATE_SETTING'],
  setupCommands: ['echo first'],
  startCommands: ['pnpm start'],
  environmentSetupCommandCount: 1,
  runtimeSkills: [{ name: 'review', rawMarkdown: '# Review' }],
  runtimeInstructions: [
    { name: 'profile-proof', content: 'SYNTHETIC_ENABLED_PROFILE_INSTRUCTION' },
  ],
  runtimeAgents: [{ slug: 'helper', name: 'Helper', config: {} }],
  builtinAgents: { plan: { disable: true } },
  modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 },
  webSearchDisabled: true,
  webSearchProvider: 'parallel',
  kiloCommands: [{ name: 'review', template: 'Review the change' }],
};

function spec(overrides: Partial<ControlPlaneRouteSpec> = {}): ControlPlaneRouteSpec {
  return {
    sessionId: 'workspace_11111111-1111-1111-1111-111111111111',
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    directory: '/workspace/shared',
    attemptId: 'attempt-1',
    ...HEAVY,
    ...overrides,
  };
}

describe('workspace config', () => {
  it('keys a shared runtime by directory and a per-session runtime by session', () => {
    expect(workspaceConfigRuntimeKey(spec())).toBe('/workspace/shared');
    expect(workspaceConfigRuntimeKey(spec({ runtimeIsolation: 'per-session' }))).toBe(
      'workspace_11111111-1111-1111-1111-111111111111'
    );
  });

  it('splits the heavy fields out of the attachment spec', () => {
    const attachment = attachmentSpecFromRouteSpec(spec());
    expect(attachment).not.toHaveProperty('setupCommands');
    expect(attachment).not.toHaveProperty('startCommands');
    expect(attachment).not.toHaveProperty('environmentSetupCommandCount');
    expect(attachment).not.toHaveProperty('runtimeSkills');
    expect(attachment).not.toHaveProperty('runtimeInstructions');
    expect(attachment).not.toHaveProperty('runtimeAgents');
    expect(attachment).not.toHaveProperty('builtinAgents');
    expect(attachment).not.toHaveProperty('modelContextLimits');
    expect(attachment).not.toHaveProperty('webSearchDisabled');
    expect(attachment).not.toHaveProperty('webSearchProvider');
    expect(attachment).not.toHaveProperty('kiloCommands');
    expect(attachment).not.toHaveProperty('mcp');
    expect(attachment).not.toHaveProperty('env');
    expect(attachment).not.toHaveProperty('secretEnvKeys');
    expect(attachment.sessionId).toBe('workspace_11111111-1111-1111-1111-111111111111');
  });

  it('derives strict workspace and attachment schemas as exact complements', () => {
    const workspaceKeys = Object.keys(workspaceConfigSchema.shape).sort();
    const attachmentKeys = Object.keys(attachmentSpecSchema.shape);
    expect(workspaceKeys).toEqual([...WORKSPACE_CONFIG_FIELDS].sort());
    expect(
      attachmentKeys.filter(field => (WORKSPACE_CONFIG_FIELDS as readonly string[]).includes(field))
    ).toEqual([]);

    const workspace = workspaceConfigFromSpec(HEAVY, {
      remote: { type: 'remote', url: 'https://example.com/mcp' },
    });
    expect(workspaceConfigSchema.safeParse(workspace).success).toBe(true);
    const attachment = attachmentSpecFromRouteSpec(spec());
    expect(attachmentSpecSchema.safeParse(attachment).success).toBe(true);
    for (const field of WORKSPACE_CONFIG_FIELDS) {
      const result = attachmentSpecSchema.safeParse({ ...attachment, [field]: workspace[field] });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(
          result.error.issues.some(
            issue => issue.code === 'unrecognized_keys' && issue.keys.includes(field)
          )
        ).toBe(true);
      }
    }
    expect(workspaceConfigSchema.safeParse({ sessionId: attachment.sessionId }).success).toBe(
      false
    );
  });

  it('preserves falsy omission for webSearchDisabled and webSearchProvider', () => {
    const falsy = {
      webSearchDisabled: false,
      webSearchProvider: '',
    } as unknown as Parameters<typeof projectRuntimeProfileFields>[0];
    expect(projectRuntimeProfileFields(falsy)).toEqual({});
    expect(workspaceConfigFromSpec(falsy, undefined)).toEqual({});
  });

  it('materializes only the workspace fields that are present', () => {
    expect(workspaceConfigFromSpec(HEAVY, undefined)).toEqual(HEAVY);
    expect(
      workspaceConfigFromSpec({ setupCommands: [] }, { local: { type: 'remote', url: 'u' } })
    ).toEqual({
      setupCommands: [],
      mcp: { local: { type: 'remote', url: 'u' } },
    });
    expect(workspaceConfigFromSpec({ environmentSetupCommandCount: 0 }, undefined)).toEqual({
      environmentSetupCommandCount: 0,
    });
  });
});
