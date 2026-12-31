/**
 * Pure helpers for the profile Skills screen.
 *
 * No React and no React Native imports. The frontmatter parser and the input
 * validation both live in the s2 form module (`@/lib/agent-profile-forms`);
 * this module owns the mapping from a validation error to the `profiles.skill*`
 * copy key plus the row subtitle's copy key.
 */

import {
  SKILL_DESCRIPTION_MAX_LENGTH,
  SKILL_MARKDOWN_MAX_LENGTH,
  SKILL_NAME_MAX_LENGTH,
  type SkillInputError,
} from '@/lib/agent-profile-forms';

/** The `profiles.*` copy key for each `validateSkillInput` error code. */
const SKILL_ERROR_KEYS = {
  empty: 'profiles.skillNameRequired',
  'too-long': 'profiles.skillNameTooLong',
  'bad-name': 'profiles.skillNameInvalid',
  'no-content': 'profiles.skillContentRequired',
  'content-too-long': 'profiles.tooLong',
  'description-too-long': 'profiles.tooLong',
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
  'content-too-long': 'content',
  'description-too-long': 'content',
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

/** The bound the active error's copy names, or `undefined` for bounds-free errors. */
export function skillErrorMax(error: SkillInputError): number | undefined {
  switch (error) {
    case 'too-long': {
      return SKILL_NAME_MAX_LENGTH;
    }
    case 'content-too-long': {
      return SKILL_MARKDOWN_MAX_LENGTH;
    }
    case 'description-too-long': {
      return SKILL_DESCRIPTION_MAX_LENGTH;
    }
    case 'empty':
    case 'bad-name':
    case 'no-content': {
      return undefined;
    }
    default: {
      return undefined;
    }
  }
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
