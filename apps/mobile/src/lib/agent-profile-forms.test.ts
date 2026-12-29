/* eslint-disable max-lines -- one pure module suite covers every profile form validation mirror */
import { describe, expect, it } from 'vitest';
import {
  MAX_ENVIRONMENT_KEY_LENGTH as SHARED_MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH as SHARED_MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH as SHARED_MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH as SHARED_MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PROFILE_AGENTS as SHARED_MAX_PROFILE_AGENTS,
  MAX_PROFILE_COMMAND_LENGTH as SHARED_MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS as SHARED_MAX_PROFILE_COMMANDS,
  MAX_PROFILE_DESCRIPTION_LENGTH as SHARED_MAX_PROFILE_DESCRIPTION_LENGTH,
  MAX_PROFILE_KILO_COMMANDS as SHARED_MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS as SHARED_MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_NAME_LENGTH as SHARED_MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILE_SKILLS as SHARED_MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS as SHARED_MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH as SHARED_MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SKILL_NAME_LENGTH as SHARED_MAX_SKILL_NAME_LENGTH,
} from '@kilocode/app-shared/agent-profile';

import {
  addCommand,
  cleanVariableKey,
  isValidVariableKey,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SETUP_COMMAND_LENGTH,
  MAX_SETUP_COMMANDS,
  moveCommand,
  parseSkillFrontmatter,
  parseSkillsShSource,
  PROFILE_DESCRIPTION_MAX_LENGTH,
  PROFILE_NAME_MAX_LENGTH,
  removeCommand,
  replaceCommand,
  SKILL_NAME_MAX_LENGTH,
  skillNameFromMarkdown,
  validateProfileDescription,
  validateProfileName,
  validateSkillInput,
  validateSkillsShSource,
  VARIABLE_KEY_MAX_LENGTH,
} from '@/lib/agent-profile-forms';
import {
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
} from '@/components/profiles/profile-kilo-commands-model';

describe('validateProfileName', () => {
  it('accepts a trimmed name within the 1..100 bound', () => {
    expect(validateProfileName('Backend debugging')).toBeNull();
    expect(validateProfileName('  padded  ')).toBeNull();
  });

  it('reports an empty name after trimming', () => {
    expect(validateProfileName('')).toBe('empty');
    expect(validateProfileName('   ')).toBe('empty');
  });

  it('reports a name longer than 100 characters', () => {
    expect(validateProfileName('a'.repeat(100))).toBeNull();
    expect(validateProfileName('a'.repeat(101))).toBe('too-long');
  });
});

describe('validateProfileDescription', () => {
  it('accepts a trimmed description within the 500 bound', () => {
    expect(validateProfileDescription('Reviews a diff')).toBeNull();
    expect(validateProfileDescription('  padded  ')).toBeNull();
    expect(validateProfileDescription('')).toBeNull();
    expect(validateProfileDescription('a'.repeat(500))).toBeNull();
  });

  it('reports a description longer than 500 characters', () => {
    expect(validateProfileDescription('a'.repeat(501))).toBe('too-long');
  });

  it('measures the trimmed length, not the raw length', () => {
    expect(validateProfileDescription(`  ${'a'.repeat(500)}  `)).toBeNull();
    expect(validateProfileDescription(`  ${'a'.repeat(501)}  `)).toBe('too-long');
  });
});

describe('parseSkillFrontmatter', () => {
  it('parses unquoted name and description', () => {
    const markdown = ['---', 'name: code-review', 'description: Reviews a diff', '---', ''].join(
      '\n'
    );
    expect(parseSkillFrontmatter(markdown)).toEqual({
      name: 'code-review',
      description: 'Reviews a diff',
    });
  });

  it('strips matching double and single quotes', () => {
    expect(
      parseSkillFrontmatter(
        ['---', 'name: "code-review"', "description: 'Reviews a diff'", '---', ''].join('\n')
      )
    ).toEqual({ name: 'code-review', description: 'Reviews a diff' });
  });

  it('handles CRLF line endings', () => {
    const markdown = '---\r\nname: crlf-skill\r\ndescription: Windows file\r\n---\r\nbody';
    expect(parseSkillFrontmatter(markdown)).toEqual({
      name: 'crlf-skill',
      description: 'Windows file',
    });
  });

  it('returns nothing without a leading frontmatter block', () => {
    expect(parseSkillFrontmatter('# Just markdown')).toEqual({});
    expect(parseSkillFrontmatter('')).toEqual({});
  });

  it('accepts +++ delimiters and a closing delimiter at EOF', () => {
    expect(parseSkillFrontmatter('+++\nname: plus-skill\ndescription: Plus block\n+++')).toEqual({
      name: 'plus-skill',
      description: 'Plus block',
    });
    expect(parseSkillFrontmatter('---\nname: eof-skill\n---')).toEqual({
      name: 'eof-skill',
      description: undefined,
    });
  });

  it('ignores unrelated frontmatter fields and missing fields', () => {
    expect(parseSkillFrontmatter(['---', 'name: only-name', '---', ''].join('\n'))).toEqual({
      name: 'only-name',
      description: undefined,
    });
    expect(parseSkillFrontmatter(['---', 'license: MIT', '---', ''].join('\n'))).toEqual({
      name: undefined,
      description: undefined,
    });
  });
});

describe('validateSkillInput', () => {
  const content = ['---', 'name: my-skill', 'description: Does a thing', '---', 'Body'].join('\n');

  it('accepts a valid name and content', () => {
    expect(validateSkillInput({ name: 'my-skill', content })).toEqual({
      error: null,
      description: 'Does a thing',
    });
  });

  it('accepts valid input without frontmatter and returns no description', () => {
    expect(validateSkillInput({ name: 'my-skill', content: 'Body only' })).toEqual({ error: null });
  });

  it('reports an empty name even with content present', () => {
    expect(validateSkillInput({ name: '   ', content })).toEqual({ error: 'empty' });
  });

  it('reports a name the server pattern rejects', () => {
    expect(validateSkillInput({ name: 'My Skill', content })).toEqual({ error: 'bad-name' });
    expect(validateSkillInput({ name: '-leading-dash', content })).toEqual({ error: 'bad-name' });
    expect(validateSkillInput({ name: 'Upper', content })).toEqual({ error: 'bad-name' });
  });

  it('reports a name over the server length bound', () => {
    expect(validateSkillInput({ name: 'a'.repeat(101), content })).toEqual({ error: 'too-long' });
    expect(validateSkillInput({ name: 'a'.repeat(120), content })).toEqual({ error: 'too-long' });
  });

  it('accepts a name at the server length bound', () => {
    expect(validateSkillInput({ name: 'a'.repeat(SKILL_NAME_MAX_LENGTH), content })).toEqual({
      error: null,
      description: 'Does a thing',
    });
  });

  it('reports the length rule, not the pattern, for an over-long name the pattern also rejects', () => {
    expect(validateSkillInput({ name: 'A'.repeat(120), content })).toEqual({ error: 'too-long' });
  });

  it('reports empty content', () => {
    expect(validateSkillInput({ name: 'my-skill', content: '   ' })).toEqual({
      error: 'no-content',
    });
  });
});

/** A SKILL.md whose frontmatter carries `name`. */
function skillMarkdown(name: string): string {
  return ['---', `name: ${name}`, 'description: Does a thing', '---', 'Body'].join('\n');
}

describe('skillNameFromMarkdown', () => {
  it('reduces a frontmatter name to the server name rule', () => {
    expect(skillNameFromMarkdown(skillMarkdown('My Skill'))).toBe('my-skill');
    expect(skillNameFromMarkdown(skillMarkdown('-leading-dash'))).toBe('leading-dash');
    expect(skillNameFromMarkdown(skillMarkdown('code_review.v2'))).toBe('code-review-v2');
  });

  it('keeps a name that already satisfies the rule', () => {
    expect(skillNameFromMarkdown(skillMarkdown('code-review'))).toBe('code-review');
  });

  it('folds an accented name into one word instead of splitting it', () => {
    expect(skillNameFromMarkdown(skillMarkdown('naïve café'))).toBe('naive-cafe');
  });

  it('folds a compatibility form into the letters it stands for', () => {
    // It reduced to '' and filled nothing before the fold mapped
    // compatibility forms; the letters are what the reader pasted.
    expect(skillNameFromMarkdown(skillMarkdown('Ｍｙ Ｓｋｉｌｌ'))).toBe('my-skill');
    expect(skillNameFromMarkdown(skillMarkdown('ﬁle'))).toBe('file');
  });

  it('fills nothing for a name written in another script', () => {
    expect(skillNameFromMarkdown(skillMarkdown('مراجعة الجودة'))).toBeUndefined();
  });

  it('fills nothing without frontmatter or without a name', () => {
    expect(skillNameFromMarkdown('# Just markdown')).toBeUndefined();
    expect(
      skillNameFromMarkdown(['---', 'description: Only a description', '---', 'Body'].join('\n'))
    ).toBeUndefined();
  });

  it('accepts the slug it returns', () => {
    const name = skillNameFromMarkdown(skillMarkdown('Quality Review'));
    expect(name).toBe('quality-review');
    expect(
      validateSkillInput({ name: name ?? '', content: skillMarkdown('Quality Review') })
    ).toMatchObject({ error: null });
  });
});

describe('parseSkillsShSource', () => {
  it('accepts owner/repo@skill, owner/repo/skill, and canonical URLs', () => {
    expect(parseSkillsShSource('anthropics/skills@frontend-design')).toEqual({
      owner: 'anthropics',
      repo: 'skills',
      skill: 'frontend-design',
      ownerRepo: 'anthropics/skills',
      sourceUrl: 'https://skills.sh/anthropics/skills/frontend-design',
    });
    expect(parseSkillsShSource('anthropics/skills/frontend-design')).toMatchObject({
      ownerRepo: 'anthropics/skills',
      skill: 'frontend-design',
    });
    expect(
      parseSkillsShSource('https://skills.sh/anthropics/skills/frontend-design')
    ).toMatchObject({
      ownerRepo: 'anthropics/skills',
      sourceUrl: 'https://skills.sh/anthropics/skills/frontend-design',
    });
    expect(
      parseSkillsShSource('https://www.skills.sh/anthropics/skills/frontend-design')
    ).toMatchObject({ sourceUrl: 'https://skills.sh/anthropics/skills/frontend-design' });
  });

  it('trims and lowercases owner and repo', () => {
    expect(parseSkillsShSource('  Anthropics/Skills@frontend-design  ')).toMatchObject({
      owner: 'anthropics',
      repo: 'skills',
      skill: 'frontend-design',
    });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    [`anthropics/skills@${'a'.repeat(502)}`, 'over-long'],
    ['-owner/repo@skill', 'leading dash'],
    [String.raw`owner/repo@skill\x`, 'backslash'],
    ['owner/repo@skill?x=1', 'query'],
    ['owner/repo@skill#x', 'fragment'],
    ['owner/repo@skill%20', 'encoded space'],
    ['owner/../repo@skill', 'dot segment'],
    ['https://skills.sh:8443/owner/repo/skill', 'port'],
    [`https://user${String.fromCodePoint(64)}skills.sh/owner/repo/skill`, 'userinfo'],
    ['http://skills.sh/owner/repo/skill', 'non-https'],
    ['https://other.example/owner/repo/skill', 'other host'],
    ['https://skills.sh/owner/repo/skill?x=1', 'url query'],
    ['https://skills.sh/owner/repo/skill#x', 'url fragment'],
    ['https://skills.sh/owner/repo', 'short url'],
    ['https://skills.sh/owner/repo/skill/extra', 'long url'],
    ['owner-/repo@skill', 'bad owner'],
    ['owner/-repo@skill', 'leading-dash repo'],
    ['owner/bad!repo@skill', 'bad repo'],
    ['owner/repo@Frontend', 'bad skill case'],
    ['owner/repo@-skill', 'bad skill start'],
    [`owner/repo@${'a'.repeat(SKILL_NAME_MAX_LENGTH + 1)}`, 'long skill'],
    ['owner/repo@skill@extra', 'two at signs'],
    ['owner/repo/skill/extra', 'four segments'],
  ])('rejects %j (%s)', input => {
    expect(parseSkillsShSource(input)).toBeNull();
  });
});

describe('validateSkillsShSource', () => {
  it('reports empty and invalid references separately', () => {
    expect(validateSkillsShSource('')).toEqual({ error: 'empty' });
    expect(validateSkillsShSource('   ')).toEqual({ error: 'empty' });
    expect(validateSkillsShSource('not a reference')).toEqual({ error: 'invalid' });
  });

  it('returns the trimmed source for a valid reference', () => {
    expect(validateSkillsShSource('  anthropics/skills@frontend-design  ')).toEqual({
      error: null,
      source: 'anthropics/skills@frontend-design',
    });
  });
});

describe('variable keys', () => {
  it('cleans a typed key into the stored shape', () => {
    expect(cleanVariableKey('api key')).toBe('API_KEY');
    expect(cleanVariableKey('api-key.v2')).toBe('API_KEY_V2');
    expect(cleanVariableKey('ALREADY_OK')).toBe('ALREADY_OK');
  });

  it('keeps a cleaned key starting with a digit acceptable to the server', () => {
    expect(cleanVariableKey('1var')).toBe('_1VAR');
    expect(cleanVariableKey('2.0-version')).toBe('_2_0_VERSION');
    expect(cleanVariableKey('_1VAR')).toBe('_1VAR');
  });

  it('validates the 1..128 non-empty bound', () => {
    expect(isValidVariableKey('API_KEY')).toBe(true);
    expect(isValidVariableKey('a'.repeat(128))).toBe(true);
    expect(isValidVariableKey('a'.repeat(129))).toBe(false);
    expect(isValidVariableKey('   ')).toBe(false);
  });
});

describe('setup command list operations', () => {
  const commands = ['pnpm install', 'pnpm build', 'pnpm test'];

  it('appends a blank command', () => {
    expect(addCommand(commands)).toEqual(['pnpm install', 'pnpm build', 'pnpm test', '']);
    expect(addCommand([])).toEqual(['']);
  });

  it('refuses a command beyond the server list cap', () => {
    const atCap = Array.from({ length: MAX_SETUP_COMMANDS }, (_, index) => `cmd ${index}`);
    expect(addCommand(atCap)).toEqual(atCap);
  });

  it('replaces the command at an index', () => {
    expect(replaceCommand(commands, 1, 'pnpm lint')).toEqual([
      'pnpm install',
      'pnpm lint',
      'pnpm test',
    ]);
    expect(replaceCommand(commands, 7, 'ignored')).toEqual(commands);
  });

  it('removes the command at an index without touching the source list', () => {
    expect(removeCommand(commands, 0)).toEqual(['pnpm build', 'pnpm test']);
    expect(removeCommand(commands, 7)).toEqual(commands);
    expect(commands).toEqual(['pnpm install', 'pnpm build', 'pnpm test']);
  });

  it('moves a command up and down', () => {
    expect(moveCommand(commands, 2, -1)).toEqual(['pnpm install', 'pnpm test', 'pnpm build']);
    expect(moveCommand(commands, 0, 1)).toEqual(['pnpm build', 'pnpm install', 'pnpm test']);
  });

  it('clamps a move at both edges and returns new arrays', () => {
    expect(moveCommand(commands, 0, -1)).toEqual(commands);
    expect(moveCommand(commands, 2, 1)).toEqual(commands);
    expect(moveCommand(commands, 5, -1)).toEqual(commands);
    expect(moveCommand(commands, 0, -1)).not.toBe(commands);
    expect(commands).toEqual(['pnpm install', 'pnpm build', 'pnpm test']);
  });
});

describe('profile list caps', () => {
  it('re-exports the shared agent, MCP server, skill, slash command and variable caps unchanged', () => {
    expect(MAX_PROFILE_AGENTS).toBe(SHARED_MAX_PROFILE_AGENTS);
    expect(MAX_PROFILE_MCP_SERVERS).toBe(SHARED_MAX_PROFILE_MCP_SERVERS);
    expect(MAX_PROFILE_SKILLS).toBe(SHARED_MAX_PROFILE_SKILLS);
    expect(MAX_PROFILE_KILO_COMMANDS).toBe(SHARED_MAX_PROFILE_KILO_COMMANDS);
    expect(MAX_PROFILE_VARS).toBe(SHARED_MAX_PROFILE_VARS);
    expect(MAX_SETUP_COMMANDS).toBe(SHARED_MAX_PROFILE_COMMANDS);
    expect(MAX_SETUP_COMMAND_LENGTH).toBe(SHARED_MAX_PROFILE_COMMAND_LENGTH);
    expect(SKILL_NAME_MAX_LENGTH).toBe(SHARED_MAX_SKILL_NAME_LENGTH);
    expect(PROFILE_NAME_MAX_LENGTH).toBe(SHARED_MAX_PROFILE_NAME_LENGTH);
    expect(PROFILE_DESCRIPTION_MAX_LENGTH).toBe(SHARED_MAX_PROFILE_DESCRIPTION_LENGTH);
    expect(VARIABLE_KEY_MAX_LENGTH).toBe(SHARED_MAX_ENVIRONMENT_KEY_LENGTH);
    expect(MAX_SESSION_ENV_VAR_VALUE_LENGTH).toBe(SHARED_MAX_SESSION_ENV_VAR_VALUE_LENGTH);
  });

  it('re-exports the shared slash command field limits unchanged', () => {
    expect(MAX_KILO_COMMAND_NAME_LENGTH).toBe(SHARED_MAX_KILO_COMMAND_NAME_LENGTH);
    expect(MAX_KILO_COMMAND_DESCRIPTION_LENGTH).toBe(SHARED_MAX_KILO_COMMAND_DESCRIPTION_LENGTH);
    expect(MAX_KILO_COMMAND_TEMPLATE_LENGTH).toBe(SHARED_MAX_KILO_COMMAND_TEMPLATE_LENGTH);
  });
});
