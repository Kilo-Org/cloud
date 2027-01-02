import { z } from 'zod';

/**
 * Longest branch name the wire contracts carry.
 *
 * A git ref has no small limit of its own, and the producers that report one
 * send the developer's branch, so the value is shortened rather than refused:
 * a branch is display metadata, and a contract that rejects one fails the
 * message that carries it. 256 matches the Cloud Agent create-session
 * contract's `gitBranch`/`baseBranch` bound and the per-session heartbeat row.
 */
export const MAX_GIT_BRANCH_LENGTH = 256;

/**
 * A branch shortened to `MAX_GIT_BRANCH_LENGTH`. The cut counts UTF-16 code
 * units, the unit a producer slices with, and never leaves a lone high
 * surrogate, so the shortened value stays valid text.
 */
export function shortenGitBranch(value: string): string {
  if (value.length <= MAX_GIT_BRANCH_LENGTH) {
    return value;
  }
  return value.slice(0, MAX_GIT_BRANCH_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
}

/** A branch field that shortens an over-long value instead of failing the message. */
export const gitBranchValueSchema = z.string().transform(shortenGitBranch);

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
 * Upper bound enforced by `branchNameSchema`. It intentionally stays below
 * `MAX_GIT_BRANCH_LENGTH`: branch fields that only carry display metadata
 * truncate to 256, while validated branch inputs have always rejected values
 * longer than 255. Widening this bound would change which existing requests
 * those endpoints accept.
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
