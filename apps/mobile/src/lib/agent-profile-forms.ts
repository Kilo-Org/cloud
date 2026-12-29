/* eslint-disable max-lines -- one pure module owns every profile form validation mirror, including skills.sh references */
/**
 * Pure form helpers for the mobile profile manager.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `agent-profile-forms.test.ts` and mirrors the server-side
 * validation the `agentProfiles.*` procedures apply, so the mobile form can
 * reject invalid input before it reaches the API.
 */

import {
  isReservedEnvironmentKey,
  MAX_ENVIRONMENT_KEY_LENGTH,
  MAX_INSTRUCTION_CONTENT_LENGTH,
  MAX_INSTRUCTION_COUNT,
  MAX_INSTRUCTION_NAME_LENGTH,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_DESCRIPTION_LENGTH,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_MCP_SERVERS,
  MAX_PROFILE_NAME_LENGTH,
  MAX_PROFILE_SKILLS,
  MAX_PROFILE_VARS,
  MAX_SESSION_ENV_VAR_VALUE_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  parseSkillFrontmatter as parseSharedSkillFrontmatter,
  SKILL_NAME_PATTERN,
  validateInstructionName,
} from '@kilocode/app-shared/agent-profile';

import { foldForSearch } from '@/i18n/fold-for-search';

/** Shared profile name bound. */
export const PROFILE_NAME_MAX_LENGTH = MAX_PROFILE_NAME_LENGTH;

/** Shared profile description bound. */
export const PROFILE_DESCRIPTION_MAX_LENGTH = MAX_PROFILE_DESCRIPTION_LENGTH;

/** Shared environment variable key bound. */
export const VARIABLE_KEY_MAX_LENGTH = MAX_ENVIRONMENT_KEY_LENGTH;

/**
 * Shared inline session layer env-var value bound. The prepare-session input
 * and persistence schemas use the same value, which is stricter than a
 * profile's own `VarSchema` (10000), so the manual editor under Advanced
 * Configuration applies this bound where the profile editor does not.
 */
export { MAX_SESSION_ENV_VAR_VALUE_LENGTH };

/** Server bound: `contracts/skills.ts`'s `MAX_SKILL_NAME_LENGTH`. */
export const SKILL_NAME_MAX_LENGTH = MAX_SKILL_NAME_LENGTH;

/**
 * Shared server rule: the sandbox runtime's reserved names and prefixes. A key
 * the sandbox runtime owns is refused when a profile stores it, so the form
 * refuses it before the request. The form stores keys upper-cased, so normalize
 * the input first; the canonical predicate stays case-sensitive.
 */
export function isReservedVariableKey(key: string): boolean {
  return isReservedEnvironmentKey(key.toUpperCase());
}

export { MAX_PROFILE_SKILLS, MAX_PROFILE_VARS };

export type ProfileNameError = 'empty' | 'too-long';

/**
 * Validate a profile name. Names are trimmed, matching the server's
 * `min(1)` after the form trims. Returns an error code, or `null` when valid.
 */
export function validateProfileName(value: string): ProfileNameError | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return 'empty';
  }
  if (trimmed.length > PROFILE_NAME_MAX_LENGTH) {
    return 'too-long';
  }
  return null;
}

export type ProfileDescriptionError = 'too-long';

/**
 * Validate a profile description against the server's `max(500)`. Descriptions
 * are trimmed first, matching the form's trim on submit. Returns an error code,
 * or `null` when valid.
 */
export function validateProfileDescription(value: string): ProfileDescriptionError | null {
  return value.trim().length > PROFILE_DESCRIPTION_MAX_LENGTH ? 'too-long' : null;
}

/**
 * Parse frontmatter `name` and `description` out of a SKILL.md body.
 * Ported from the web editor's minimal parser
 * (`apps/web/src/components/cloud-agent/profile-editor/SkillsTab.tsx`): only a
 * leading `---` block, only these two fields, quotes stripped.
 */
export type SkillFrontmatter = { name?: string; description?: string };

export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const { name, description } = parseSharedSkillFrontmatter(markdown);
  return {
    name: name ?? undefined,
    description: description ?? undefined,
  };
}

export type SkillInputError = 'empty' | 'too-long' | 'bad-name' | 'no-content';

/**
 * The skill name a pasted SKILL.md offers for the name field: its frontmatter
 * `name`, folded and reduced to the server's pattern. Case, diacritics and
 * compatibility forms are folded the way the app's search folds them, each run
 * outside `[a-z0-9]` becomes one dash, and edge dashes are dropped, so
 * `My Skill` fills `my-skill`, `Müller` fills `muller`, and a full-width
 * `Ｍｙ Ｓｋｉｌｌ` or `ﬁle` fills the letters they stand for. A name with no
 * ASCII letter or digit left — a name written in another script — fills
 * nothing, because filling it would only produce a value `validateSkillInput`
 * rejects.
 */
export function skillNameFromMarkdown(markdown: string): string | undefined {
  const { name } = parseSkillFrontmatter(markdown);
  if (name === undefined) {
    return undefined;
  }
  const slug = foldForSearch(name)
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, SKILL_NAME_MAX_LENGTH)
    .replace(/-+$/, '');
  return SKILL_NAME_PATTERN.test(slug) ? slug : undefined;
}

export type SkillInputValidation = { error: SkillInputError | null; description?: string };

/**
 * Validate a pasted custom skill. The name is checked against the server's
 * length bound and pattern, in the order the server's schema applies them, so a
 * name the server would refuse is refused here with the rule that covers it;
 * when the content carries frontmatter, its `description` is returned so the
 * caller can pass it through.
 */
export function validateSkillInput(input: { name: string; content: string }): SkillInputValidation {
  const name = input.name.trim();
  if (name.length === 0) {
    return { error: 'empty' };
  }
  if (name.length > SKILL_NAME_MAX_LENGTH) {
    return { error: 'too-long' };
  }
  if (!SKILL_NAME_PATTERN.test(name)) {
    return { error: 'bad-name' };
  }
  if (input.content.trim().length === 0) {
    return { error: 'no-content' };
  }
  const { description } = parseSkillFrontmatter(input.content);
  return description === undefined ? { error: null } : { error: null, description };
}

/** Server bound: `skills-sh.ts`'s `MAX_SKILLS_SH_SOURCE_LENGTH`. */
const MAX_SKILLS_SH_SOURCE_LENGTH = 500;
const SKILLS_SH_HOSTS = new Set(['skills.sh', 'www.skills.sh']);
const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;
const GITHUB_REPO_PATTERN = /^[a-z0-9._-]{1,100}$/;

type SkillsShSource = {
  owner: string;
  repo: string;
  skill: string;
  ownerRepo: string;
  sourceUrl: string;
};

function buildSkillsShSource(
  ownerInput: string,
  repoInput: string,
  skill: string
): SkillsShSource | null {
  const owner = ownerInput.toLowerCase();
  const repo = repoInput.toLowerCase();
  if (!GITHUB_OWNER_PATTERN.test(owner)) {
    return null;
  }
  if (!GITHUB_REPO_PATTERN.test(repo)) {
    return null;
  }
  if (repo === '.' || repo === '..' || repo.includes('..') || repo.startsWith('-')) {
    return null;
  }
  if (
    skill.length === 0 ||
    skill.length > SKILL_NAME_MAX_LENGTH ||
    !SKILL_NAME_PATTERN.test(skill)
  ) {
    return null;
  }
  return {
    owner,
    repo,
    skill,
    ownerRepo: `${owner}/${repo}`,
    sourceUrl: `https://skills.sh/${owner}/${repo}/${skill}`,
  };
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function parseSkillsShUrlSource(value: string): SkillsShSource | null {
  const url = parseUrl(value);
  if (url === null) {
    return null;
  }
  if (url.protocol !== 'https:') {
    return null;
  }
  if (!SKILLS_SH_HOSTS.has(url.hostname)) {
    return null;
  }
  if (url.port !== '') {
    return null;
  }
  if (url.username !== '' || url.password !== '') {
    return null;
  }
  if (url.search !== '' || url.hash !== '') {
    return null;
  }
  if (!url.pathname.startsWith('/') || url.pathname.startsWith('//')) {
    return null;
  }
  const segments = url.pathname.split('/').filter(segment => segment.length > 0);
  if (segments.length !== 3) {
    return null;
  }
  const [owner, repo, skill] = segments;
  if (owner === undefined || repo === undefined || skill === undefined) {
    return null;
  }
  if (segments.some(segment => segment === '.' || segment === '..')) {
    return null;
  }
  return buildSkillsShSource(owner, repo, skill);
}

/**
 * Normalize a skills.sh reference supplied by a user. Mirrors
 * `packages/cloud-agent-profile/src/skills-sh.ts`: accepts `owner/repo@skill`,
 * `owner/repo/skill`, and canonical skills.sh URLs.
 */
export function parseSkillsShSource(input: string): SkillsShSource | null {
  const value = input.trim();
  if (value.length === 0 || value.length > MAX_SKILLS_SH_SOURCE_LENGTH) {
    return null;
  }
  if (value.startsWith('-')) {
    return null;
  }
  if (
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('%') ||
    value.includes('..')
  ) {
    return null;
  }
  const lower = value.toLowerCase();
  if (lower.startsWith('https://')) {
    return parseSkillsShUrlSource(value);
  }
  if (lower.includes('://')) {
    return null;
  }
  if (value.includes('@')) {
    const parts = value.split('@');
    if (parts.length !== 2) {
      return null;
    }
    const [repository, skill] = parts;
    if (repository === undefined || skill === undefined) {
      return null;
    }
    const repositoryParts = repository.split('/');
    if (repositoryParts.length !== 2) {
      return null;
    }
    const [owner, repo] = repositoryParts;
    if (owner === undefined || repo === undefined) {
      return null;
    }
    return buildSkillsShSource(owner, repo, skill);
  }
  const segments = value.split('/');
  if (segments.length !== 3) {
    return null;
  }
  const [owner, repo, skill] = segments;
  if (owner === undefined || repo === undefined || skill === undefined) {
    return null;
  }
  return buildSkillsShSource(owner, repo, skill);
}

export type SkillsShSourceError = 'empty' | 'invalid';

type SkillsShSourceValidation = { error: null; source: string } | { error: SkillsShSourceError };

/** Trim and validate a skills.sh reference, mirroring the server's input schema. */
export function validateSkillsShSource(input: string): SkillsShSourceValidation {
  const source = input.trim();
  if (source.length === 0) {
    return { error: 'empty' };
  }
  return parseSkillsShSource(source) === null ? { error: 'invalid' } : { error: null, source };
}

/**
 * Server cap: `profile-instructions-service.ts`'s `MAX_PROFILE_INSTRUCTIONS`.
 * The server counts every instruction of a profile, enabled or not, so the
 * screen compares the loaded list's length against it before a create.
 */
export const MAX_PROFILE_INSTRUCTIONS = MAX_INSTRUCTION_COUNT;

/** Server bound shared with profile instruction storage and import. */
export const INSTRUCTION_NAME_MAX_LENGTH = MAX_INSTRUCTION_NAME_LENGTH;

/** Server bound shared with profile instruction storage and import. */
export const INSTRUCTION_CONTENT_MAX_LENGTH = MAX_INSTRUCTION_CONTENT_LENGTH;

export type InstructionInputError =
  | 'empty'
  | 'too-long'
  | 'bad-name'
  | 'reserved'
  | 'no-content'
  | 'content-too-long';

/**
 * Reduce a typed instruction name to the server's slug shape: ASCII lower case
 * with diacritics and compatibility forms folded, each run outside `[a-z0-9]`
 * becomes one dash, and edge dashes are dropped, so `Release Notes` becomes
 * `release-notes`. A name with nothing left in ASCII stays empty, because a
 * substituted value would be a different file name than the reader typed.
 */
export function cleanInstructionName(value: string): string {
  return foldForSearch(value)
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, INSTRUCTION_NAME_MAX_LENGTH)
    .replace(/-+$/, '');
}

/**
 * Validate the instruction name the reader typed against the server's create
 * schema: the slug shape, the reserved file name, and the content bounds, in
 * the order the server applies them, so a save it would refuse is refused here
 * with the rule that covers it. A field that is not empty but has nothing the
 * server's slug accepts is `bad-name`, not `empty`. This function checks the
 * stored slug, which `cleanInstructionName` already cuts to
 * `INSTRUCTION_NAME_MAX_LENGTH`, so a long typed name is stored cut and never
 * refused: it returns no `'too-long'` code.
 */
export function validateInstructionInput(input: {
  name: string;
  content: string;
}): InstructionInputError | null {
  const typed = input.name.trim();
  if (typed.length === 0) {
    return 'empty';
  }
  const name = cleanInstructionName(typed);
  const nameError = validateInstructionName(name);
  if (nameError === 'empty' || nameError === 'bad-name') {
    return 'bad-name';
  }
  if (nameError !== null) {
    return nameError;
  }
  if (input.content.trim().length === 0) {
    return 'no-content';
  }
  if (input.content.length > INSTRUCTION_CONTENT_MAX_LENGTH) {
    return 'content-too-long';
  }
  return null;
}

/**
 * Normalize a typed environment variable key to the shape the server stores:
 * upper case, with anything outside `A-Z0-9_` replaced by `_`, and a leading
 * `_` when the result would start with a digit, so the stored key satisfies the
 * server's key contract. Matches the web editor's `cleanKey`.
 */
export function cleanVariableKey(value: string): string {
  const cleaned = value.toUpperCase().replaceAll(/[^A-Z0-9_]/g, '_');
  return /^\d/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/** A key is valid when its trimmed length is within the server's 1..128 bound. */
export function isValidVariableKey(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= VARIABLE_KEY_MAX_LENGTH;
}

/** Server bound: each setup command is at most 500 characters. */
export const MAX_SETUP_COMMAND_LENGTH = MAX_PROFILE_COMMAND_LENGTH;

/** Server bound: a profile or session accepts at most 20 setup commands. */
export const MAX_SETUP_COMMANDS = MAX_PROFILE_COMMANDS;

export { MAX_PROFILE_AGENTS, MAX_PROFILE_KILO_COMMANDS, MAX_PROFILE_MCP_SERVERS };

/**
 * Append a blank setup command for the user to type into. The server caps the
 * list at `MAX_SETUP_COMMANDS` (`CommandsSchema`'s
 * `z.array(z.string().max(500)).max(20)`), so at the cap the list is returned
 * unchanged rather than producing a payload the server would reject.
 */
export function addCommand(commands: readonly string[]): string[] {
  if (commands.length >= MAX_SETUP_COMMANDS) {
    return [...commands];
  }
  return [...commands, ''];
}

/** Replace the command at `index`. Out-of-range indices leave the list intact. */
export function replaceCommand(
  commands: readonly string[],
  index: number,
  value: string
): string[] {
  return commands.map((command, current) => (current === index ? value : command));
}

/** Remove the command at `index`. Out-of-range indices leave the list intact. */
export function removeCommand(commands: readonly string[], index: number): string[] {
  return commands.filter((_, current) => current !== index);
}

/**
 * Move the command at `index` by `delta` positions (`-1` up, `+1` down),
 * clamped to the list's edges, returning a new array. The screen sends the
 * whole ordered list to `setCommands`, so order is the only state.
 */
export function moveCommand(commands: readonly string[], index: number, delta: number): string[] {
  if (index < 0 || index >= commands.length) {
    return [...commands];
  }
  const target = Math.max(0, Math.min(commands.length - 1, index + delta));
  if (target === index) {
    return [...commands];
  }
  const next = [...commands];
  const [moved] = next.splice(index, 1);
  if (moved === undefined) {
    return [...commands];
  }
  next.splice(target, 0, moved);
  return next;
}
