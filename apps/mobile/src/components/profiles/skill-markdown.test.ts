import { describe, expect, it } from 'vitest';

import {
  skillContentErrorKey,
  skillErrorField,
  skillErrorKey,
  skillNameErrorShown,
  skillRowSubtitle,
  skillsShErrorKey,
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

describe('skillsShErrorKey', () => {
  it('maps each skills.sh validation code to its copy key', () => {
    expect(skillsShErrorKey('empty')).toBe('profiles.skillSourceRequired');
    expect(skillsShErrorKey('invalid')).toBe('profiles.skillSourceInvalid');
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
