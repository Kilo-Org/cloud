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
  MAX_SKILL_DESCRIPTION_LENGTH as SHARED_MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH as SHARED_MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH as SHARED_MAX_SKILL_NAME_LENGTH,
  parseSkillFrontmatter as sharedParseSkillFrontmatter,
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
  PROFILE_DESCRIPTION_MAX_LENGTH,
  PROFILE_NAME_MAX_LENGTH,
  removeCommand,
  replaceCommand,
  SKILL_NAME_MAX_LENGTH,
  skillNameCandidateFromMarkdown,
  skillNameFromMarkdown,
  validateProfileDescription,
  validateProfileName,
  validateSkillInput,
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
    expect(parseSkillFrontmatter('---\nname: unterminated')).toEqual({});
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

  it('matches the shared parser for absent, quoted, CRLF, EOF, and mismatched headers', () => {
    const cases = [
      '# Just markdown',
      '---\nname: unterminated',
      '---\r\nname: "Quoted"\r\ndescription: \'Single\'\r\n---\r\nBody',
      '+++\nname: plus\ndescription: Plus\n+++',
      '---\nname: eof\n---',
      '---\nname: mismatch\n+++\nBody',
      '--- \nname: trailing\n--- \t',
    ];
    for (const markdown of cases) {
      const shared = sharedParseSkillFrontmatter(markdown);
      expect(parseSkillFrontmatter(markdown)).toEqual({
        name: shared.name ?? undefined,
        description: shared.description ?? undefined,
      });
    }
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

  it('accepts content at the shared markdown bound and rejects one character over', () => {
    expect(
      validateSkillInput({
        name: 'my-skill',
        content: 'a'.repeat(SHARED_MAX_SKILL_MARKDOWN_LENGTH),
      })
    ).toEqual({ error: null });
    expect(
      validateSkillInput({
        name: 'my-skill',
        content: 'a'.repeat(SHARED_MAX_SKILL_MARKDOWN_LENGTH + 1),
      })
    ).toEqual({ error: 'content-too-long' });
  });

  it('accepts a description at the shared bound and rejects one character over', () => {
    const atBound = [
      '---',
      'name: my-skill',
      `description: ${'d'.repeat(SHARED_MAX_SKILL_DESCRIPTION_LENGTH)}`,
      '---',
      'Body',
    ].join('\n');
    expect(validateSkillInput({ name: 'my-skill', content: atBound })).toEqual({
      error: null,
      description: 'd'.repeat(SHARED_MAX_SKILL_DESCRIPTION_LENGTH),
    });
    const overBound = [
      '---',
      'name: my-skill',
      `description: ${'d'.repeat(SHARED_MAX_SKILL_DESCRIPTION_LENGTH + 1)}`,
      '---',
      'Body',
    ].join('\n');
    expect(validateSkillInput({ name: 'my-skill', content: overBound })).toEqual({
      error: 'description-too-long',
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

  it('keeps the slug rules for quoted, CRLF, +++, missing, and unterminated headers', () => {
    expect(skillNameFromMarkdown('---\r\nname: "CRLF Skill"\r\n---\r\nBody')).toBe('crlf-skill');
    expect(skillNameFromMarkdown('+++\nname: Plus Skill\n+++\nBody')).toBe('plus-skill');
    expect(skillNameFromMarkdown("---\nname: 'Single Quoted'\n---")).toBe('single-quoted');
    expect(skillNameFromMarkdown('---\nname: unterminated')).toBeUndefined();
    expect(skillNameFromMarkdown('---\n')).toBeUndefined();
  });

  it('locates only the frontmatter header without slicing the markdown body', () => {
    const header = ['---', 'name: fast-skill', 'description: Fast', '---'].join('\n');
    const markdown = `${header}\n${'Body line\n'.repeat(20_000)}`;
    const slices: { start: number; end: number }[] = [];
    const spy = {
      length: markdown.length,
      indexOf(search: string, position?: number) {
        return markdown.indexOf(search, position);
      },
      slice(start?: number, end?: number) {
        const from = start ?? 0;
        const to = end ?? markdown.length;
        slices.push({ start: from, end: to });
        return markdown.slice(start, end);
      },
    } as unknown as string;

    const candidate = skillNameCandidateFromMarkdown(spy);

    expect(candidate.name).toBe('fast-skill');
    expect(candidate.headerKey).toBe(header);
    expect(slices.length).toBeGreaterThan(0);
    expect(slices.every(slice => slice.start >= 0 && slice.end <= header.length)).toBe(true);
  });

  it('reuses the previous candidate while only the body changes and recomputes on a header edit', () => {
    const header = ['---', 'name: Actual Skill', '---'].join('\n');
    const first = skillNameCandidateFromMarkdown(`${header}\nBody one`);
    expect(first.name).toBe('actual-skill');

    const cached = { headerKey: first.headerKey, name: 'cached-name' };
    const bodyEdited = skillNameCandidateFromMarkdown(`${header}\nBody two`, cached);
    expect(bodyEdited).toEqual({ headerKey: first.headerKey, name: 'cached-name' });

    const headerEdited = skillNameCandidateFromMarkdown(
      ['---', 'name: New Skill', '---', 'Body two'].join('\n'),
      bodyEdited
    );
    expect(headerEdited.headerKey).not.toBe(first.headerKey);
    expect(headerEdited.name).toBe('new-skill');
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
