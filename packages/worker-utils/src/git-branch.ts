import { z } from 'zod';

const forbiddenGitBranchCharacters = new Set(['~', '^', ':', '?', '*', '[', '\\']);

export type GitBranchNameValidationOptions = {
  maxLength?: number;
  rejectHead?: boolean;
  rejectRefsPrefix?: boolean;
  rejectLeadingPlus?: boolean;
  rejectApostrophe?: boolean;
};

export function isValidGitBranchName(
  value: string,
  options: GitBranchNameValidationOptions = {}
): boolean {
  if (value.length === 0 || value === '@' || (options.rejectHead && value === 'HEAD')) return false;
  if (options.maxLength !== undefined && value.length > options.maxLength) return false;
  if (value.startsWith('-') || (options.rejectLeadingPlus && value.startsWith('+'))) return false;
  if (options.rejectRefsPrefix && value.startsWith('refs/')) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) return false;
  if (value.includes('..') || value.includes('@{') || value.includes('//')) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (
      code <= 32 ||
      code === 127 ||
      forbiddenGitBranchCharacters.has(character) ||
      (options.rejectApostrophe && character === "'")
    ) {
      return false;
    }
  }
  return value
    .split('/')
    .every(segment => segment.length > 0 && !segment.startsWith('.') && !segment.endsWith('.lock'));
}

/**
 * Upper bound enforced by `branchNameSchema`. It intentionally differs from
 * `MAX_GIT_BRANCH_LENGTH`: validated branch inputs keep their historical
 * 255-code-unit limit while display-only branch values truncate to 256.
 */
const BRANCH_NAME_SCHEMA_MAX_LENGTH = 255;

export const branchNameSchema = z
  .string()
  .min(1, 'Branch name cannot be empty')
  .max(BRANCH_NAME_SCHEMA_MAX_LENGTH, 'Branch name too long')
  .refine(
    value => isValidGitBranchName(value, { rejectApostrophe: true }),
    'Branch name must be a valid shell-safe Git branch or review ref'
  );
