import { describe, expect, it } from 'vitest';

import {
  skillContentErrorKey,
  skillErrorField,
  skillErrorKey,
  skillNameErrorShown,
  skillRowSubtitle,
  SKILLS_SH_SOURCE_MAX_LENGTH,
  skillsShErrorKey,
  validateSkillsShSource,
} from '@/components/profiles/skill-markdown';
import { validateSkillInput } from '@/lib/agent-profile-forms';

describe('skillErrorKey', () => {
  it('maps each validation code to its copy key', () => {
    expect(skillErrorKey('empty')).toBe('profiles.skillNameRequired');
    expect(skillErrorKey('bad-name')).toBe('profiles.skillNameInvalid');
    expect(skillErrorKey('no-content')).toBe('profiles.skillContentRequired');
  });

  it('maps an uppercase name to the invalid-name copy', () => {
    const result = validateSkillInput({ name: 'My-Skill', content: 'Body' });
    expect(result.error).toBe('bad-name');
    expect(skillErrorKey(result.error as 'bad-name')).toBe('profiles.skillNameInvalid');
  });

  it('maps whitespace-only content to the content-required copy', () => {
    const result = validateSkillInput({ name: 'my-skill', content: '   ' });
    expect(result.error).toBe('no-content');
    expect(skillErrorKey(result.error as 'no-content')).toBe('profiles.skillContentRequired');
  });
});

describe('skill field routing', () => {
  it('routes name errors to the name field and no-content to the content field', () => {
    expect(skillErrorField('empty')).toBe('name');
    expect(skillErrorField('too-long')).toBe('name');
    expect(skillErrorField('bad-name')).toBe('name');
    expect(skillErrorField('no-content')).toBe('content');

    expect(skillNameErrorShown('empty')).toBe(true);
    expect(skillNameErrorShown('too-long')).toBe(true);
    expect(skillNameErrorShown('bad-name')).toBe(true);
    expect(skillNameErrorShown('no-content')).toBe(false);
    expect(skillNameErrorShown(null)).toBe(false);

    expect(skillContentErrorKey('no-content')).toBe('profiles.skillContentRequired');
    expect(skillContentErrorKey('empty')).toBeNull();
    expect(skillContentErrorKey('too-long')).toBeNull();
    expect(skillContentErrorKey('bad-name')).toBeNull();
    expect(skillContentErrorKey(null)).toBeNull();
  });
});

const AT_SIGN = '@';

describe('validateSkillsShSource', () => {
  it.each([
    'owner/repo@deploy',
    'owner/repo/deploy',
    'https://skills.sh/owner/repo/deploy',
    'https://www.skills.sh/owner/repo/deploy',
    'https://skills.sh/owner/repo/deploy/',
    '  HTTPS://WWW.SKILLS.SH/Owner/Repo/deploy  ',
    'Kilo-Org/kilo.code@review-code',
  ])('accepts %s', source => {
    expect(validateSkillsShSource(source)).toBeNull();
  });

  it('reports empty and overlong references distinctly', () => {
    expect(validateSkillsShSource('   ')).toBe('empty');
    expect(validateSkillsShSource(`owner/repo@${'a'.repeat(SKILLS_SH_SOURCE_MAX_LENGTH)}`)).toBe(
      'too-long'
    );
  });

  it('rejects embedded account information', () => {
    expect(validateSkillsShSource(`https://anonymous${AT_SIGN}skills.sh/owner/repo/deploy`)).toBe(
      'invalid'
    );
  });

  it.each([
    'http://skills.sh/owner/repo/deploy',
    'https://evil.example/owner/repo/deploy',
    'https://skills.sh.evil.example/owner/repo/deploy',
    `https://skills.sh${AT_SIGN}evil.example/owner/repo/deploy`,
    'https://skills.sh:8443/owner/repo/deploy',
    'https://skills.sh/owner/repo/deploy?ref=main',
    'https://skills.sh/owner/repo/deploy#readme',
    'https://skills.sh/owner/re%70o/deploy',
    'https://skills.sh/owner/%2e%2e/deploy',
    'https://skills.sh/owner/../deploy',
    'owner/../repo@deploy',
    'owner/repo@../deploy',
    'owner/re..po@deploy',
    '-owner/repo@deploy',
    'owner/repo@--force',
    'owner/-repo@deploy',
    'owner/repo',
    'owner@deploy',
    'owner/repo@deploy/extra',
    'owner/repo/deploy/extra',
    'owner//deploy',
    'owner/repo@',
    '/repo@deploy',
    'owner/repo@@deploy',
    'owner/repo@Deploy',
    'owner/repo@deploy_script',
    'owner/repo@deploy script',
    String.raw`owner\repo@deploy`,
    'ftp://skills.sh/owner/repo/deploy',
    'https://www2.skills.sh/owner/repo/deploy',
  ])('rejects %s', source => {
    expect(validateSkillsShSource(source)).toBe('invalid');
  });

  it('maps each validation code to its copy key', () => {
    expect(skillsShErrorKey('empty')).toBe('profiles.skillsShSourceRequired');
    expect(skillsShErrorKey('too-long')).toBe('profiles.tooLong');
    expect(skillsShErrorKey('invalid')).toBe('profiles.skillsShSourceInvalid');
  });
});

describe('skillRowSubtitle', () => {
  it('maps each server source type to its copy key', () => {
    expect(skillRowSubtitle({ sourceType: 'custom' })).toBe('profiles.skillSourceCustom');
    expect(skillRowSubtitle({ sourceType: 'marketplace' })).toBe('profiles.skillSourceMarketplace');
    expect(skillRowSubtitle({ sourceType: 'skills-sh' })).toBe('profiles.skillSourceSkillsSh');
  });

  it('returns null for a source type without copy', () => {
    expect(skillRowSubtitle({ sourceType: 'imported' })).toBeNull();
  });
});
