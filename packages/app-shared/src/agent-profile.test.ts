import { describe, expect, it } from 'vitest';

import {
  AGENT_SLUG_PATTERN,
  BUILTIN_AGENT_MODES,
  BUILTIN_COMMAND_NAMES,
  buildProfileConfigIndicatorState,
  buildProfileSelectorModel,
  CLOUD_AGENT_MODES,
  COMMAND_NAME_PATTERN,
  CONFIG_ARCHIVE_FILE_NAME,
  dedupeCustomModeOptions,
  DIRECT_CLOUD_AGENT_MODES,
  ensureSelectedCustomModeOption,
  INSTRUCTION_NAME_PATTERN,
  INTERNAL_CLOUD_AGENT_MODES,
  isAgentVisibleInPicker,
  isBuiltinAgentMode,
  isProfileAgentVisibleInPicker,
  isRedundantAgentSlug,
  resolvePinnedAgentModel,
  resolveProfileLayers,
  isReservedEnvironmentKey,
  LEGACY_AGENT_MODE_ALIASES,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_IMPORT_ENCODED_LENGTH,
  MAX_INSTRUCTION_NAME_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_MCP_ENV_OR_HEADERS,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_DESCRIPTION_LENGTH,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  MASKED_SECRET_VALUE,
  commandParts,
  formatCommand,
  formatRecord,
  mcpLocalConfigInputSchema,
  mcpRemoteUrlInputSchema,
  mcpServerFullInputSchema,
  parseRecord,
  mergePermissions,
  parseSkillFrontmatter,
  normalizeLegacyAgentMode,
  PERMISSION_TOOLS,
  readDisabledTools,
  readWholeToolAction,
  RESERVED_ENVIRONMENT_KEY_NAMES,
  RESERVED_ENVIRONMENT_KEY_PREFIXES,
  SKILL_NAME_PATTERN,
  skillCompanionFileSegments,
  type PermissionTool,
  type ProfileSelectorProfile,
  validateInstructionName,
} from './agent-profile';

describe('config import contract', () => {
  it('exposes the shared root config filename and encoded import budget', () => {
    expect(CONFIG_ARCHIVE_FILE_NAME).toBe('kilo.json');
    expect(MAX_IMPORT_ENCODED_LENGTH).toBe(8 * 1024 * 1024);
  });
});

describe('reserved environment keys', () => {
  it('rejects every canonical runtime-owned name and prefix case-sensitively', () => {
    for (const key of RESERVED_ENVIRONMENT_KEY_NAMES) {
      expect(isReservedEnvironmentKey(key)).toBe(true);
    }
    for (const prefix of RESERVED_ENVIRONMENT_KEY_PREFIXES) {
      expect(isReservedEnvironmentKey(`${prefix}VALUE`)).toBe(true);
    }
    expect(isReservedEnvironmentKey('CLOUD_AGENT_SENTRY_DSN')).toBe(true);
    expect(isReservedEnvironmentKey('SANDBOX_TRANSFER_URL')).toBe(true);
    expect(isReservedEnvironmentKey('cloud_agent_sentry_dsn')).toBe(false);
    expect(isReservedEnvironmentKey('API_KEY')).toBe(false);
  });

  it('keeps the profile and session bounds canonical', () => {
    expect(MAX_PROFILE_NAME_LENGTH).toBe(100);
    expect(MAX_PROFILE_DESCRIPTION_LENGTH).toBe(500);
    expect(MAX_ENVIRONMENT_KEY_LENGTH).toBe(128);
    expect(MAX_SESSION_ENV_VAR_VALUE_LENGTH).toBe(256);
  });
});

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

  it('recognizes only the canonical built-in modes', () => {
    for (const mode of BUILTIN_AGENT_MODES) {
      expect(isBuiltinAgentMode(mode)).toBe(true);
    }
    expect(isBuiltinAgentMode('build')).toBe(false);
    expect(isBuiltinAgentMode('custom')).toBe(false);
    expect(isBuiltinAgentMode('')).toBe(false);
  });

  it('dedupes custom options by dropping built-ins, empty slugs, and later duplicates', () => {
    const options = [
      { value: '', label: '', description: '' },
      { value: 'code', label: 'Built-in', description: '' },
      { value: 'reviewer', label: 'Reviewer', description: 'First' },
      { value: 'reviewer', label: 'Reviewer again', description: 'Later' },
      { value: 'architect', label: 'Legacy', description: '' },
    ];
    expect(dedupeCustomModeOptions(options)).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: 'First' },
      { value: 'architect', label: 'Legacy', description: '' },
    ]);
    expect(dedupeCustomModeOptions(options, [...BUILTIN_AGENT_MODES, 'architect'])).toEqual([
      { value: 'reviewer', label: 'Reviewer', description: 'First' },
    ]);
  });

  it('appends a selected custom slug once and skips built-ins or empty values', () => {
    const createOption = (value: string) => ({ value, label: value, description: '' });
    expect(ensureSelectedCustomModeOption([], 'reviewer', createOption)).toEqual([
      { value: 'reviewer', label: 'reviewer', description: '' },
    ]);
    expect(ensureSelectedCustomModeOption([], 'code', createOption)).toEqual([]);
    expect(ensureSelectedCustomModeOption([], '', createOption)).toEqual([]);
    const existing = [{ value: 'reviewer', label: 'Reviewer', description: '' }];
    expect(ensureSelectedCustomModeOption(existing, 'reviewer', createOption)).toBe(existing);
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

describe('instruction name contract', () => {
  it('accepts slugs and rejects the reserved Cloud-Agent name last', () => {
    expect(validateInstructionName('rules-2024')).toBeNull();
    expect(INSTRUCTION_NAME_PATTERN.test('rules-2024')).toBe(true);
    expect(validateInstructionName('cloud-agent')).toBe('reserved');
  });

  it('checks empty, too-long, bad-name, and reserved in order', () => {
    expect(validateInstructionName('')).toBe('empty');
    expect(validateInstructionName('a'.repeat(MAX_INSTRUCTION_NAME_LENGTH + 1))).toBe('too-long');
    expect(validateInstructionName('Cloud Agent')).toBe('bad-name');
    expect(validateInstructionName('cloud-agent')).toBe('reserved');
    expect(validateInstructionName(`${'a'.repeat(MAX_INSTRUCTION_NAME_LENGTH)}-!.`)).toBe(
      'too-long'
    );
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

describe('profile validation contract', () => {
  it('exposes the shared built-in command names and command/skill patterns', () => {
    expect([...BUILTIN_COMMAND_NAMES].sort()).toEqual([
      'init',
      'local-review',
      'local-review-uncommitted',
      'review',
    ]);

    expect(COMMAND_NAME_PATTERN.test('release-notes')).toBe(true);
    expect(COMMAND_NAME_PATTERN.test('Bad Name')).toBe(false);
    expect(COMMAND_NAME_PATTERN.test('1cmd')).toBe(false);

    expect(SKILL_NAME_PATTERN.test('code-review')).toBe(true);
    expect(SKILL_NAME_PATTERN.test('1skill')).toBe(true);
    expect(SKILL_NAME_PATTERN.test('-leading-dash')).toBe(false);
  });

  it('keeps the shared per-profile collection and command limits', () => {
    expect(MAX_PROFILE_AGENTS).toBe(20);
    expect(MAX_PROFILE_MCP_SERVERS).toBe(20);
    expect(MAX_PROFILE_SKILLS).toBe(50);
    expect(MAX_PROFILE_KILO_COMMANDS).toBe(50);
    expect(MAX_PROFILE_COMMANDS).toBe(20);
    expect(MAX_PROFILE_COMMAND_LENGTH).toBe(500);
    expect(MAX_PROFILE_VARS).toBe(50);
    expect(MAX_KILO_COMMAND_NAME_LENGTH).toBe(50);
    expect(MAX_KILO_COMMAND_TEMPLATE_LENGTH).toBe(100_000);
    expect(MAX_KILO_COMMAND_DESCRIPTION_LENGTH).toBe(2000);
    expect(MAX_SKILL_NAME_LENGTH).toBe(100);
  });
});

describe('MCP server input contract', () => {
  it('validates local and remote MCP input within the shared bounds', () => {
    const environment = Object.fromEntries(
      Array.from({ length: MAX_MCP_ENV_OR_HEADERS }, (_, index) => [`KEY_${index}`, 'value'])
    );
    expect(
      mcpServerFullInputSchema.safeParse({
        type: 'local',
        name: 'local-server',
        config: { command: ['npx', '@example/mcp'], environment },
      }).success
    ).toBe(true);

    const tooMany = mcpLocalConfigInputSchema.safeParse({
      command: ['npx'],
      environment: { ...environment, EXTRA: 'value' },
    });
    expect(tooMany.success).toBe(false);
    expect(tooMany.error?.issues[0]?.message).toBe(
      `Maximum ${MAX_MCP_ENV_OR_HEADERS} environment entries per MCP server`
    );

    const badName = mcpServerFullInputSchema.safeParse({
      type: 'remote',
      name: 'bad name',
      config: { url: 'https://example.com/mcp' },
    });
    expect(badName.success).toBe(false);
    expect(badName.error?.issues[0]?.message).toBe(
      'Name must contain only letters, numbers, underscores, and dashes'
    );
  });
});

describe('MCP server form helpers', () => {
  it('keeps the masked secret placeholder unchanged', () => {
    expect(MASKED_SECRET_VALUE).toBe('\u2022\u2022\u2022\u2022');
  });

  it('parses and formats env/header JSON fragments', () => {
    expect(parseRecord('')).toEqual({ ok: true, value: undefined });
    expect(parseRecord('{}')).toEqual({ ok: true, value: undefined });
    expect(parseRecord('{"API_KEY":"sk-1"}')).toEqual({ ok: true, value: { API_KEY: 'sk-1' } });
    expect(parseRecord('{').ok).toBe(false);
    expect(parseRecord('[1,2]').ok).toBe(false);
    expect(parseRecord('{"PORT":8080}').ok).toBe(false);
    expect(formatRecord(undefined)).toBe('');
    expect(formatRecord({})).toBe('');
    const record = { API_KEY: MASKED_SECRET_VALUE, NODE_ENV: 'production' };
    expect(parseRecord(formatRecord(record))).toEqual({ ok: true, value: record });
  });

  it('applies the server URL length bound to the shared URL input schema', () => {
    expect(mcpRemoteUrlInputSchema.safeParse('https://example.com/mcp').success).toBe(true);
    expect(mcpRemoteUrlInputSchema.safeParse('not a url').success).toBe(false);
    const longUrl = `https://example.com/${'a'.repeat(2048)}`;
    expect(mcpRemoteUrlInputSchema.safeParse(longUrl).success).toBe(false);
  });

  it('round-trips quoted command arguments through formatCommand and commandParts', () => {
    expect(commandParts('  npx   @example/mcp  --flag ')).toEqual([
      'npx',
      '@example/mcp',
      '--flag',
    ]);
    expect(commandParts('   ')).toEqual([]);
    expect(commandParts(String.raw`tool "--label=foo bar" "say \"hi\"" ""`)).toEqual([
      'tool',
      '--label=foo bar',
      'say "hi"',
      '',
    ]);
    const parts = ['tool', '--label=foo bar', 'say "hi"', '', String.raw`C:\path\to`];
    expect(commandParts(formatCommand(parts))).toEqual(parts);
  });
});

describe('skill frontmatter and companion contract', () => {
  it('parses +++ delimiters, trailing whitespace, and a closing delimiter at EOF', () => {
    expect(parseSkillFrontmatter('+++\nname: deploy\ndescription: Deploys\n+++')).toEqual({
      name: 'deploy',
      description: 'Deploys',
    });
    expect(parseSkillFrontmatter('--- \t\nname: deploy\n--- \t')).toEqual({
      name: 'deploy',
      description: null,
    });
    expect(parseSkillFrontmatter('---\nname: deploy\n+++\nBody')).toEqual({
      name: null,
      description: null,
    });
  });

  it('rejects dot and empty path segments in companion files', () => {
    expect(skillCompanionFileSegments('scripts/run.sh')).toEqual(['scripts', 'run.sh']);
    for (const path of ['./SKILL.md', 'a/./b.md', 'a/../b.md', 'x/', '/x']) {
      expect(skillCompanionFileSegments(path)).toBeNull();
    }
  });
});

function selectorProfile(
  overrides: Partial<ProfileSelectorProfile> & { id: string; name: string }
): ProfileSelectorProfile {
  return {
    varCount: 0,
    commandCount: 0,
    isDefault: false,
    ownerType: 'user',
    ...overrides,
  };
}

describe('buildProfileSelectorModel', () => {
  const orgProfile = selectorProfile({
    id: 'org-1',
    name: 'Org Backend',
    ownerType: 'organization',
    isDefault: true,
  });
  const personalProfile = selectorProfile({ id: 'user-1', name: 'My Setup' });
  const personalDefault = selectorProfile({
    id: 'user-2',
    name: 'My Default',
    isDefault: true,
  });

  it('groups organization then personal profiles in organization context', () => {
    const model = buildProfileSelectorModel({
      organizationId: 'org-1',
      orgProfiles: [orgProfile],
      personalProfiles: [personalProfile, personalDefault],
      effectiveDefaultId: 'user-2',
      selectedProfileId: null,
    });

    expect(model.groups.map(group => group.key)).toEqual(['organization', 'personal']);
    expect(model.groups[0]?.items.map(item => item.profile.id)).toEqual(['org-1']);
    expect(model.groups[1]?.items.map(item => item.profile.id)).toEqual(['user-1', 'user-2']);
    // Organization context resolves the default from effectiveDefaultId for both groups.
    expect(model.groups[0]?.items[0]?.isEffectiveDefault).toBe(false);
    expect(model.groups[1]?.items[0]?.isEffectiveDefault).toBe(false);
    expect(model.groups[1]?.items[1]?.isEffectiveDefault).toBe(true);
    expect(model.effectiveDefaultProfile?.id).toBe('user-2');
  });

  it('uses profile.isDefault in personal context and ignores organization profiles', () => {
    const model = buildProfileSelectorModel({
      organizationId: undefined,
      orgProfiles: [orgProfile],
      personalProfiles: [personalProfile, personalDefault],
      // Even when effectiveDefaultId names another profile, personal context
      // must resolve the default from profile.isDefault.
      effectiveDefaultId: 'user-1',
      selectedProfileId: 'org-1',
    });

    expect(model.groups.map(group => group.key)).toEqual(['personal']);
    expect(model.groups[0]?.items.map(item => item.profile.id)).toEqual(['user-1', 'user-2']);
    expect(model.groups[0]?.items[0]?.isEffectiveDefault).toBe(false);
    expect(model.groups[0]?.items[1]?.isEffectiveDefault).toBe(true);
    expect(model.effectiveDefaultProfile?.id).toBe('user-2');
    // Organization profiles are not selectable in personal context.
    expect(model.selectedProfile).toBeNull();
    expect(model.selectedIsEffectiveDefault).toBe(false);
  });

  it('resolves a selected personal default without an effectiveDefaultId', () => {
    const model = buildProfileSelectorModel({
      organizationId: undefined,
      orgProfiles: [],
      personalProfiles: [personalProfile, personalDefault],
      effectiveDefaultId: null,
      selectedProfileId: 'user-2',
    });

    expect(model.selectedProfile?.id).toBe('user-2');
    expect(model.selectedIsEffectiveDefault).toBe(true);
  });
});

describe('agent picker visibility', () => {
  const config = { disable: false, hidden: false, mode: 'primary' };

  it('excludes disabled, hidden, and subagent-only agents from pickers', () => {
    expect(isAgentVisibleInPicker({ config })).toBe(true);
    expect(isAgentVisibleInPicker({ config: { ...config, disable: true } })).toBe(false);
    expect(isAgentVisibleInPicker({ config: { ...config, hidden: true } })).toBe(false);
    expect(isAgentVisibleInPicker({ config: { ...config, mode: 'subagent' } })).toBe(false);
  });

  it('additionally excludes reserved slugs only for profile agents', () => {
    const reserved = { slug: 'code', config };
    const custom = { slug: 'reviewer', config };
    expect(isProfileAgentVisibleInPicker(custom)).toBe(true);
    expect(isProfileAgentVisibleInPicker(reserved)).toBe(false);
    expect(isAgentVisibleInPicker(reserved)).toBe(true);
  });
});

describe('resolvePinnedAgentModel', () => {
  it('prefers profile pins over runtime pins and trims model and variant', () => {
    expect(
      resolvePinnedAgentModel({
        slug: 'locked-bot',
        profileAgents: [
          {
            slug: 'locked-bot',
            name: 'Profile Bot',
            config: { model: '  gpt-5  ', variant: '  fast  ' },
          },
        ],
        runtimeAgents: [
          { slug: 'locked-bot', name: 'Runtime Bot', model: 'runtime-model', variant: 'slow' },
        ],
      })
    ).toEqual({ model: 'gpt-5', variant: 'fast', agentName: 'Profile Bot' });
  });

  it('honors a runtime variant only when a model is pinned', () => {
    expect(
      resolvePinnedAgentModel({
        slug: 'plain',
        runtimeAgents: [{ slug: 'plain', name: 'Plain', model: '  ', variant: 'fast' }],
      })
    ).toEqual({ agentName: 'Plain' });
    expect(
      resolvePinnedAgentModel({
        slug: 'locked-bot',
        runtimeAgents: [
          { slug: 'locked-bot', name: 'Runtime Bot', model: 'gpt-5', variant: ' fast ' },
        ],
      })
    ).toEqual({ model: 'gpt-5', variant: 'fast', agentName: 'Runtime Bot' });
  });
});

describe('resolveProfileLayers', () => {
  it('fills base from the repo binding and top from the explicit pick over the default', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: 'repo',
        effectiveDefaultProfileId: 'default',
        explicitOverrideProfileId: 'picked',
      })
    ).toEqual({
      base: { profileId: 'repo', source: 'repo-binding' },
      top: { profileId: 'picked', source: 'explicit' },
    });
    expect(
      resolveProfileLayers({
        repoBindingProfileId: null,
        effectiveDefaultProfileId: 'default',
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: null,
      top: { profileId: 'default', source: 'default' },
    });
  });

  it('drops a top layer that duplicates the base', () => {
    expect(
      resolveProfileLayers({
        repoBindingProfileId: 'same',
        effectiveDefaultProfileId: 'same',
        explicitOverrideProfileId: null,
      })
    ).toEqual({
      base: { profileId: 'same', source: 'repo-binding' },
      top: null,
    });
  });
});
