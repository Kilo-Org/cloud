/**
 * Pure helpers for the profile Skills screen.
 *
 * No React and no React Native imports. The frontmatter parser and the input
 * validation both live in the s2 form module (`@/lib/agent-profile-forms`);
 * this module owns the mapping from a validation error to the `profiles.skill*`
 * copy key plus the row subtitle's copy key.
 */

import { MAX_SKILL_NAME_LENGTH, SKILL_NAME_PATTERN } from '@kilocode/app-shared/agent-profile';

import { type SkillInputError } from '@/lib/agent-profile-forms';

/** Server bound on a skills.sh reference. */
export const SKILLS_SH_SOURCE_MAX_LENGTH = 500;

const SKILLS_SH_HOSTS: ReadonlySet<string> = new Set(['skills.sh', 'www.skills.sh']);
const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
const GITHUB_REPO_PATTERN = /^[a-z0-9._-]{1,100}$/;

export type SkillsShSourceError = 'empty' | 'too-long' | 'invalid';

const SKILLS_SH_ERROR_KEYS = {
  empty: 'profiles.skillsShSourceRequired',
  'too-long': 'profiles.tooLong',
  invalid: 'profiles.skillsShSourceInvalid',
} satisfies Record<SkillsShSourceError, string>;

/** The `profiles.*` copy key for each `validateSkillsShSource` error code. */
export function skillsShErrorKey(error: SkillsShSourceError): string {
  return SKILLS_SH_ERROR_KEYS[error];
}

function isValidSkillsShSkillName(skill: string): boolean {
  return skill.length <= MAX_SKILL_NAME_LENGTH && SKILL_NAME_PATTERN.test(skill);
}

function isValidSkillsShParts(ownerInput: string, repoInput: string, skill: string): boolean {
  const owner = ownerInput.toLocaleLowerCase();
  const repo = repoInput.toLocaleLowerCase();
  if (!GITHUB_OWNER_PATTERN.test(owner)) {
    return false;
  }
  if (!GITHUB_REPO_PATTERN.test(repo)) {
    return false;
  }
  if (repo === '.' || repo === '..' || repo.includes('..') || repo.startsWith('-')) {
    return false;
  }
  return isValidSkillsShSkillName(skill);
}

function isValidSkillsShUrl(value: string): boolean {
  const url = (() => {
    try {
      return new URL(value);
    } catch {
      return null;
    }
  })();
  if (url === null) {
    return false;
  }
  if (url.protocol !== 'https:') {
    return false;
  }
  if (!SKILLS_SH_HOSTS.has(url.hostname)) {
    return false;
  }
  if (url.port !== '') {
    return false;
  }
  if (url.username !== '' || url.password !== '') {
    return false;
  }
  if (url.search !== '' || url.hash !== '') {
    return false;
  }
  if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) {
    return false;
  }
  const segments = url.pathname.split('/').filter(segment => segment.length > 0);
  if (segments.length !== 3) {
    return false;
  }
  const [owner, repo, skill] = segments;
  if (owner === undefined || repo === undefined || skill === undefined) {
    return false;
  }
  if (segments.some(segment => segment === '.' || segment === '..')) {
    return false;
  }
  return isValidSkillsShParts(owner, repo, skill);
}

function isValidSkillsShSource(value: string): boolean {
  if (value.startsWith('-')) {
    return false;
  }
  if (
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('%') ||
    value.includes('..')
  ) {
    return false;
  }
  const lower = value.toLocaleLowerCase();
  if (lower.startsWith('https://')) {
    return isValidSkillsShUrl(value);
  }
  if (lower.includes('://')) {
    return false;
  }
  if (value.includes('@')) {
    const parts = value.split('@');
    if (parts.length !== 2) {
      return false;
    }
    const [repository, skill] = parts;
    if (repository === undefined || skill === undefined) {
      return false;
    }
    const repositoryParts = repository.split('/');
    if (repositoryParts.length !== 2) {
      return false;
    }
    const [owner, repo] = repositoryParts;
    if (owner === undefined || repo === undefined) {
      return false;
    }
    return isValidSkillsShParts(owner, repo, skill);
  }
  const segments = value.split('/');
  if (segments.length !== 3) {
    return false;
  }
  const [owner, repo, skill] = segments;
  if (owner === undefined || repo === undefined || skill === undefined) {
    return false;
  }
  return isValidSkillsShParts(owner, repo, skill);
}

/**
 * Validate a skills.sh reference against the server's `skillsShInputSchema`
 * rules: `owner/repo@skill`, `owner/repo/skill`, or a canonical skills.sh URL.
 */
export function validateSkillsShSource(source: string): SkillsShSourceError | null {
  const value = source.trim();
  if (value.length === 0) {
    return 'empty';
  }
  if (value.length > SKILLS_SH_SOURCE_MAX_LENGTH) {
    return 'too-long';
  }
  return isValidSkillsShSource(value) ? null : 'invalid';
}

/** The `profiles.*` copy key for each `validateSkillInput` error code. */
const SKILL_ERROR_KEYS = {
  empty: 'profiles.skillNameRequired',
  'too-long': 'profiles.skillNameTooLong',
  'bad-name': 'profiles.skillNameInvalid',
  'no-content': 'profiles.skillContentRequired',
} satisfies Record<SkillInputError, string>;

/**
 * The copy key the sheet shows for a refused skill input. The key names the
 * field at fault, so the sheet can render it under the right field.
 */
export function skillErrorKey(error: SkillInputError): string {
  return SKILL_ERROR_KEYS[error];
}

/** The form field that owns each `validateSkillInput` error code. */
const SKILL_ERROR_FIELDS = {
  empty: 'name',
  'too-long': 'name',
  'bad-name': 'name',
  'no-content': 'content',
} satisfies Record<SkillInputError, 'name' | 'content'>;

/** The field a refused skill input's error belongs under. */
export function skillErrorField(error: SkillInputError): 'name' | 'content' {
  return SKILL_ERROR_FIELDS[error];
}

/** Whether the name field's error should be shown, or `null` when content owns it. */
export function skillNameErrorShown(error: SkillInputError | null): boolean {
  return error !== null && SKILL_ERROR_FIELDS[error] === 'name';
}

/**
 * The copy key for an error that belongs under the content field, or `null`
 * for every error the name field owns.
 */
export function skillContentErrorKey(error: SkillInputError | null): string | null {
  return error !== null && SKILL_ERROR_FIELDS[error] === 'content' ? SKILL_ERROR_KEYS[error] : null;
}

/** The skill fields the row subtitle reads. Structural, so tests need no tRPC type. */
export type SkillRowSource = { sourceType: string };

/**
 * The muted second line of a skill row: the `profiles.*` copy key for the
 * server's `sourceType`, or `null` when the server sent a value this app has no
 * copy for, so the row can show that raw value instead of an empty line.
 */
export function skillRowSubtitle(skill: SkillRowSource): string | null {
  switch (skill.sourceType) {
    case 'custom': {
      return 'profiles.skillSourceCustom';
    }
    case 'marketplace': {
      return 'profiles.skillSourceMarketplace';
    }
    case 'skills-sh': {
      return 'profiles.skillSourceSkillsSh';
    }
    default: {
      return null;
    }
  }
}
