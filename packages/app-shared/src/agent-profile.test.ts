import { describe, expect, it } from 'vitest';

import {
  AGENT_SLUG_PATTERN,
  BUILTIN_AGENT_MODES,
  BUILTIN_COMMAND_NAMES,
  buildProfileConfigIndicatorState,
  CLOUD_AGENT_MODES,
  COMMAND_NAME_PATTERN,
  DIRECT_CLOUD_AGENT_MODES,
  INTERNAL_CLOUD_AGENT_MODES,
  isRedundantAgentSlug,
  LEGACY_AGENT_MODE_ALIASES,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  locateFrontmatterBlock,
  mergePermissions,
  normalizeLegacyAgentMode,
  PERMISSION_TOOLS,
  readDisabledTools,
  readSkillFrontmatter,
  readWholeToolAction,
  SKILL_NAME_PATTERN,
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
    expect(MAX_SKILL_MARKDOWN_LENGTH).toBe(100_000);
    expect(MAX_SKILL_DESCRIPTION_LENGTH).toBe(2000);
    expect(MAX_SKILL_COMPANION_FILES).toBe(40);
    expect(MAX_SKILL_COMPANION_FILE_SIZE).toBe(100_000);
    expect(MAX_SKILL_COMPANION_FILES_TOTAL).toBe(500_000);
    expect(MAX_SKILL_COMPANION_PATH_LENGTH).toBe(200);
  });
});

describe('shared skill frontmatter', () => {
  it('locates matching --- and +++ blocks and exposes the document body', () => {
    expect(locateFrontmatterBlock('---\nname: deploy\n---\nBody')).toEqual({
      status: 'ok',
      delimiter: '---',
      block: 'name: deploy',
      body: 'Body',
    });
    expect(locateFrontmatterBlock('+++\nname: deploy\n+++\nBody')).toEqual({
      status: 'ok',
      delimiter: '+++',
      block: 'name: deploy',
      body: 'Body',
    });
    expect(locateFrontmatterBlock('---\nname: deploy\n+++\nBody')).toEqual({
      status: 'unterminated',
      delimiter: '---',
    });
  });

  it('parses both delimiter styles with quotes and CRLF intact', () => {
    expect(
      readSkillFrontmatter(
        '+++\r\nname: "deploy"\r\ndescription: \'Deploys services\'\r\n+++\r\nBody'
      )
    ).toEqual({ status: 'ok', name: 'deploy', description: 'Deploys services' });
    expect(readSkillFrontmatter('--- \t\nname: deploy\n--- \t\nBody')).toEqual({
      status: 'ok',
      name: 'deploy',
      description: null,
    });
  });

  it('treats missing, mismatched, and unterminated frontmatter as absent', () => {
    expect(readSkillFrontmatter('# No frontmatter')).toEqual({ status: 'none' });
    expect(readSkillFrontmatter('---\nname: deploy\n+++\nBody')).toEqual({ status: 'none' });
    expect(readSkillFrontmatter('---\nname: deploy')).toEqual({ status: 'none' });
  });
});
