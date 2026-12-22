import { describe, expect, it } from 'vitest';

import {
  AGENT_SLUG_PATTERN,
  BUILTIN_AGENT_MODES,
  buildProfileConfigIndicatorState,
  CLOUD_AGENT_MODES,
  DIRECT_CLOUD_AGENT_MODES,
  INTERNAL_CLOUD_AGENT_MODES,
  isRedundantAgentSlug,
  isReservedEnvironmentKey,
  LEGACY_AGENT_MODE_ALIASES,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_ENVIRONMENT_VARS,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_KEY_LENGTH,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SETUP_COMMAND_LENGTH,
  MAX_SETUP_COMMANDS,
  MAX_SKILL_NAME_LENGTH,
  mergePermissions,
  normalizeLegacyAgentMode,
  PERMISSION_TOOLS,
  PROFILE_DESCRIPTION_MAX_LENGTH,
  PROFILE_NAME_MAX_LENGTH,
  RESERVED_ENV_VAR_NAMES,
  RESERVED_ENV_VAR_PREFIXES,
  readDisabledTools,
  readWholeToolAction,
  SKILL_NAME_PATTERN,
  VARIABLE_KEY_MAX_LENGTH,
  type PermissionTool,
} from './agent-profile';

describe('agent mode contract', () => {
  it('derives the accepted and internal modes from the built-in and legacy alias lists', () => {
    expect(BUILTIN_AGENT_MODES).toEqual(['code', 'plan', 'debug', 'orchestrator', 'ask']);
    expect(LEGACY_AGENT_MODE_ALIASES).toEqual({ build: 'code', architect: 'plan' });
    expect(DIRECT_CLOUD_AGENT_MODES).toEqual([
      'code',
      'plan',
      'debug',
      'orchestrator',
      'ask',
      'build',
      'architect',
    ]);
    expect(CLOUD_AGENT_MODES).toEqual([
      'code',
      'plan',
      'debug',
      'orchestrator',
      'ask',
      'build',
      'architect',
      'custom',
    ]);
    expect(INTERNAL_CLOUD_AGENT_MODES).toEqual([
      'code',
      'plan',
      'debug',
      'orchestrator',
      'ask',
      'custom',
    ]);
  });

  it('maps legacy aliases and leaves other modes untouched', () => {
    expect(normalizeLegacyAgentMode('build')).toBe('code');
    expect(normalizeLegacyAgentMode('architect')).toBe('plan');
    expect(normalizeLegacyAgentMode('code')).toBe('code');
    expect(normalizeLegacyAgentMode('reviewer')).toBe('reviewer');
    expect(normalizeLegacyAgentMode('')).toBe('');
    expect(normalizeLegacyAgentMode(null)).toBe('');
    expect(normalizeLegacyAgentMode(undefined)).toBe('');
  });
});

describe('isRedundantAgentSlug', () => {
  it('matches a slug that repeats the name in lowercase', () => {
    expect(isRedundantAgentSlug('Reviewer', 'reviewer')).toBe(true);
    expect(isRedundantAgentSlug('Triager', 'triager')).toBe(true);
  });

  it('matches across the separators a name uses and a slug cannot', () => {
    expect(isRedundantAgentSlug('Code Reviewer', 'code-reviewer')).toBe(true);
    expect(isRedundantAgentSlug('code_reviewer', 'code-reviewer')).toBe(true);
    expect(isRedundantAgentSlug('  Code   Reviewer ', 'code--reviewer')).toBe(true);
  });

  it('keeps a slug that names something the display name does not', () => {
    expect(isRedundantAgentSlug('Reviewer', 'review')).toBe(false);
    expect(isRedundantAgentSlug('Code Reviewer', 'reviewer')).toBe(false);
    expect(isRedundantAgentSlug('Reviewer', 'reviewer-pro')).toBe(false);
    expect(isRedundantAgentSlug('Reviewer 2', 'reviewer')).toBe(false);
  });

  it('keeps the slug of a name the slug alphabet cannot spell', () => {
    expect(isRedundantAgentSlug('مراجع', 'reviewer')).toBe(false);
    expect(isRedundantAgentSlug('主代理', 'main')).toBe(false);
  });

  it('never treats an empty slug as redundant', () => {
    expect(isRedundantAgentSlug('', '')).toBe(false);
    expect(isRedundantAgentSlug('Reviewer', '')).toBe(false);
  });
});

describe('PERMISSION_TOOLS', () => {
  it('keeps the canonical list of disableable agent tools', () => {
    expect(PERMISSION_TOOLS).toEqual([
      'read',
      'edit',
      'bash',
      'glob',
      'grep',
      'list',
      'task',
      'skill',
      'webfetch',
      'websearch',
      'codesearch',
      'mcp',
    ]);
  });
});

describe('readDisabledTools', () => {
  it('marks only tools whose stored rule is a plain denial', () => {
    const disabled = readDisabledTools({
      edit: 'deny',
      bash: { 'git *': 'allow', '*': 'ask' },
      read: 'ask',
      grep: 'allow',
    });

    expect([...disabled]).toEqual(['edit']);
  });

  it('treats an absent, action-only, or whole-agent permission consistently', () => {
    expect(readDisabledTools(undefined).size).toBe(0);
    expect(readDisabledTools(null).size).toBe(0);
    expect(readDisabledTools('allow').size).toBe(0);
    expect(readDisabledTools('ask').size).toBe(0);
    expect([...readDisabledTools('deny')]).toEqual([...PERMISSION_TOOLS]);
  });
});

describe('readWholeToolAction', () => {
  it('reports the stored single-rule action and nothing for a tool map', () => {
    expect(readWholeToolAction('deny')).toBe('deny');
    expect(readWholeToolAction('ask')).toBe('ask');
    expect(readWholeToolAction({ edit: 'deny' })).toBeUndefined();
    expect(readWholeToolAction(undefined)).toBeUndefined();
    expect(readWholeToolAction(null)).toBeUndefined();
  });
});

describe('mergePermissions', () => {
  it('preserves ask, allow, per-pattern maps, null sentinels, and unlisted keys', () => {
    const loaded = {
      bash: { 'git *': 'allow', '*': 'ask' },
      read: 'ask',
      webfetch: 'allow',
      external_directory: null,
      custom: 'deny',
    } as const;

    expect(mergePermissions(loaded, new Set<PermissionTool>())).toEqual(loaded);
  });

  it('keeps stored rules after a tool is toggled off and back on', () => {
    const loaded = {
      bash: { 'git *': 'allow', '*': 'ask' },
      read: 'ask',
    } as const;
    const after = new Set(readDisabledTools(loaded));
    after.add('bash');
    after.delete('bash');
    after.add('read');
    after.delete('read');

    expect(mergePermissions(loaded, after)).toEqual(loaded);
  });

  it('writes deny for disabled tools and clears stored denials for re-enabled tools', () => {
    expect(
      mergePermissions({ bash: 'deny', read: 'ask' }, new Set<PermissionTool>(['read']))
    ).toEqual({ read: 'deny' });
    expect(mergePermissions({ bash: 'deny', read: 'ask' }, ['read'])).toEqual({ read: 'deny' });
    expect(
      mergePermissions({ edit: 'deny', glob: 'deny' }, new Set<PermissionTool>())
    ).toBeUndefined();
    expect(mergePermissions(undefined, new Set<PermissionTool>())).toBeUndefined();
  });

  it('returns a whole-agent action unchanged instead of rewriting it per tool', () => {
    expect(mergePermissions('deny', new Set<PermissionTool>(['read']))).toBe('deny');
    expect(mergePermissions('ask', new Set<PermissionTool>())).toBe('ask');
  });
});

describe('agent validation bounds', () => {
  it('shares the slug pattern and server length caps', () => {
    expect(AGENT_SLUG_PATTERN.test('reviewer')).toBe(true);
    expect(AGENT_SLUG_PATTERN.test('Bad Slug')).toBe(false);
    expect(AGENT_SLUG_PATTERN.test('1agent')).toBe(false);
    expect(MAX_AGENT_SLUG_LENGTH).toBe(50);
    expect(MAX_AGENT_NAME_LENGTH).toBe(100);
    expect(MAX_AGENT_DESCRIPTION_LENGTH).toBe(2000);
  });
});

describe('profile validation contract', () => {
  it('shares the collection caps across server storage, transport, and clients', () => {
    expect(MAX_PROFILE_VARS).toBe(50);
    expect(MAX_PROFILE_COMMANDS).toBe(20);
    expect(MAX_PROFILE_SKILLS).toBe(50);
    expect(MAX_PROFILE_AGENTS).toBe(20);
    expect(MAX_PROFILE_MCP_SERVERS).toBe(20);
    expect(MAX_PROFILE_KILO_COMMANDS).toBe(50);
    expect(MAX_ENVIRONMENT_VARS).toBe(MAX_PROFILE_VARS);
  });

  it('shares field, command, key, and skill-name bounds', () => {
    expect(PROFILE_NAME_MAX_LENGTH).toBe(100);
    expect(PROFILE_DESCRIPTION_MAX_LENGTH).toBe(500);
    expect(MAX_ENVIRONMENT_KEY_LENGTH).toBe(128);
    expect(VARIABLE_KEY_MAX_LENGTH).toBe(MAX_ENVIRONMENT_KEY_LENGTH);
    expect(MAX_SESSION_ENV_VAR_KEY_LENGTH).toBe(256);
    expect(MAX_SESSION_ENV_VAR_VALUE_LENGTH).toBe(256);
    expect(MAX_PROFILE_COMMAND_LENGTH).toBe(500);
    expect(MAX_SETUP_COMMAND_LENGTH).toBe(MAX_PROFILE_COMMAND_LENGTH);
    expect(MAX_SETUP_COMMANDS).toBe(MAX_PROFILE_COMMANDS);
    expect(MAX_SKILL_NAME_LENGTH).toBe(100);
    expect(SKILL_NAME_PATTERN.test('code-review')).toBe(true);
    expect(SKILL_NAME_PATTERN.test('Code Review')).toBe(false);
  });
});

describe('reserved environment keys', () => {
  const reservedNames = [
    'HOME',
    'SESSION_ID',
    'SESSION_HOME',
    'pnpm_config_store_dir',
    'SANDBOX_CONTROL_CREDENTIAL',
    'SANDBOX_CONTROL_URL',
    'PROVIDER_INSTANCE_ID',
    'CONTROL_LOG_UPLOAD_URL',
    'CONTROL_LOG_UPLOAD_GRANT',
    'CONTROL_WRAPPER_INSTANCE_ID',
    'CLOUD_AGENT_SENTRY_DSN',
    'CLOUD_AGENT_SENTRY_ENVIRONMENT',
    'SANDBOX_TRANSFER_URL',
    'SANDBOX_TRANSFER_GRANT',
    'CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE',
  ];

  it('exposes the full runtime-reserved name and prefix sets', () => {
    expect([...RESERVED_ENV_VAR_NAMES]).toEqual(reservedNames);
    expect(RESERVED_ENV_VAR_PREFIXES).toEqual(['XDG_', 'KILO', 'OPENCODE']);
  });

  it('matches reserved names and prefixes case-sensitively', () => {
    for (const key of reservedNames) {
      expect(isReservedEnvironmentKey(key)).toBe(true);
    }
    for (const key of ['XDG_DATA_HOME', 'KILOCODE_TOKEN', 'OPENCODE_CONFIG_CONTENT']) {
      expect(isReservedEnvironmentKey(key)).toBe(true);
    }
    for (const key of ['home', 'PNPM_CONFIG_STORE_DIR', 'MY_VAR', 'SENTRY_DSN']) {
      expect(isReservedEnvironmentKey(key)).toBe(false);
    }
  });
});

const noManual = { hasManualEnvVars: false, hasManualSetupCommands: false };

describe('buildProfileConfigIndicatorState', () => {
  it('orders repo, selected, and manual layers semantically', () => {
    expect(
      buildProfileConfigIndicatorState({
        selectedProfileName: 'Backend',
        repoBoundProfileName: 'Repo profile',
        hasSelectedProfileId: true,
        hasManualEnvVars: true,
        hasManualSetupCommands: true,
      })
    ).toEqual({
      kind: 'profiles-active',
      layers: [
        { kind: 'repo-profile', profileName: 'Repo profile' },
        { kind: 'selected-profile', profileName: 'Backend' },
        { kind: 'manual-overrides', hasManualEnvVars: true, hasManualSetupCommands: true },
      ],
      needsAttention: false,
    });
  });

  it('counts unique profile names for the active kind', () => {
    const state = buildProfileConfigIndicatorState({
      selectedProfileName: 'Same',
      repoBoundProfileName: 'Same',
      hasSelectedProfileId: true,
      ...noManual,
    });
    expect(state?.kind).toBe('profile-active');

    const manual = buildProfileConfigIndicatorState({
      selectedProfileName: 'Backend',
      repoBoundProfileName: null,
      hasSelectedProfileId: true,
      hasManualEnvVars: true,
      hasManualSetupCommands: false,
    });
    expect(manual?.kind).toBe('custom-config-active');
    expect(manual?.layers[1]).toEqual({
      kind: 'manual-overrides',
      hasManualEnvVars: true,
      hasManualSetupCommands: false,
    });
  });

  it('prefers attention states and suppresses loading profile-only states', () => {
    expect(
      buildProfileConfigIndicatorState({
        selectedProfileName: null,
        repoBoundProfileName: null,
        hasSelectedProfileId: true,
        ...noManual,
      })
    ).toEqual({
      kind: 'config-needs-attention',
      layers: [{ kind: 'profile-selection-attention' }],
      needsAttention: true,
    });

    expect(
      buildProfileConfigIndicatorState({
        selectedProfileName: null,
        repoBoundProfileName: null,
        hasSelectedProfileId: false,
        ...noManual,
        hasRepoBindingError: true,
      })
    ).toEqual({
      kind: 'config-needs-attention',
      layers: [{ kind: 'repo-profile-attention' }],
      needsAttention: true,
    });

    expect(
      buildProfileConfigIndicatorState({
        selectedProfileName: null,
        repoBoundProfileName: null,
        hasSelectedProfileId: true,
        ...noManual,
        isProfilesLoading: true,
      })
    ).toBeNull();
  });
});
