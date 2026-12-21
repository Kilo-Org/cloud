import { describe, expect, it } from 'vitest';

import {
  AGENT_SLUG_PATTERN,
  isRedundantAgentSlug,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_MARKDOWN_LENGTH,
  mergePermissions,
  parseSkillFrontmatter,
  PERMISSION_TOOLS,
  readDisabledTools,
  readWholeToolAction,
  SKILL_NAME_PATTERN,
  type PermissionTool,
} from './agent-profile';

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

describe('parseSkillFrontmatter', () => {
  it('parses both --- and +++ frontmatter blocks identically', () => {
    const yaml = 'name: deploy\ndescription: "Deploy services"';
    expect(parseSkillFrontmatter(`---\n${yaml}\n---\nBody`)).toEqual({
      name: 'deploy',
      description: 'Deploy services',
    });
    expect(parseSkillFrontmatter(`+++\n${yaml}\n+++\nBody`)).toEqual({
      name: 'deploy',
      description: 'Deploy services',
    });
  });

  it('requires matching delimiters and reports missing fields as null', () => {
    expect(parseSkillFrontmatter('---\nname: deploy\n+++\nBody')).toEqual({
      name: null,
      description: null,
    });
    expect(parseSkillFrontmatter('+++\nname: deploy\n+++\nBody')).toEqual({
      name: 'deploy',
      description: null,
    });
    expect(parseSkillFrontmatter('# Just markdown')).toEqual({ name: null, description: null });
  });

  it('handles CRLF and trailing delimiter whitespace', () => {
    expect(parseSkillFrontmatter('--- \t\r\nname: deploy\r\n--- \r\nBody')).toEqual({
      name: 'deploy',
      description: null,
    });
  });
});

describe('skill contract constants', () => {
  it('keeps the canonical skill name pattern and companion limits', () => {
    expect(SKILL_NAME_PATTERN.test('code-review')).toBe(true);
    expect(SKILL_NAME_PATTERN.test('-bad')).toBe(false);
    expect(MAX_SKILL_COMPANION_FILES).toBe(40);
    expect(MAX_SKILL_MARKDOWN_LENGTH).toBe(100_000);
  });
});
