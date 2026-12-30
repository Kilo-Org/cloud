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

type FrontmatterDelimiter = '---' | '+++';

type FrontmatterHeader = {
  /** Exact header text from the opening through the closing delimiter line. */
  key: string;
  blockStart: number;
  blockEnd: number;
};

/** The delimiter a line carries, ignoring one trailing `\r` and trailing blanks. */
function frontmatterDelimiterOf(line: string): FrontmatterDelimiter | null {
  const end = line.endsWith('\r') ? line.length - 1 : line.length;
  if (end < 3) {
    return null;
  }
  const prefix = line.slice(0, 3);
  if (prefix !== '---' && prefix !== '+++') {
    return null;
  }
  for (let i = 3; i < end; i += 1) {
    const char = line.codePointAt(i);
    if (char !== 0x20 && char !== 0x09) {
      return null;
    }
  }
  return prefix;
}

/**
 * Locate only a closed frontmatter header, stopping at its closing delimiter.
 * This never slices or scans the markdown body that follows the header.
 */
function locateFrontmatterHeader(markdown: string): FrontmatterHeader | null {
  const firstLineEnd = markdown.indexOf('\n');
  if (firstLineEnd === -1) {
    return null;
  }

  const delimiter = frontmatterDelimiterOf(markdown.slice(0, firstLineEnd));
  if (delimiter === null) {
    return null;
  }

  let lineStart = firstLineEnd + 1;
  while (lineStart <= markdown.length) {
    const lineEnd = markdown.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? markdown.length : lineEnd;
    if (frontmatterDelimiterOf(markdown.slice(lineStart, end)) === delimiter) {
      return {
        key: markdown.slice(0, end),
        blockStart: firstLineEnd + 1,
        blockEnd: lineStart - 1,
      };
    }
    if (lineEnd === -1) {
      break;
    }
    lineStart = lineEnd + 1;
  }

  return null;
}

/** A parsed line value, or `undefined` when the line does not define `key`. */
function getFrontmatterLineValue(line: string, key: string): string | undefined {
  if (!line.startsWith(key)) {
    return undefined;
  }
  let index = key.length;
  while (line[index] === ' ' || line[index] === '\t') {
    index += 1;
  }
  if (line[index] !== ':') {
    return undefined;
  }
  index += 1;
  const valueStart = index;
  while (line[index] === ' ' || line[index] === '\t') {
    index += 1;
  }
  if (index >= line.length) {
    return valueStart < line.length ? '' : undefined;
  }
  return line.slice(index);
}

function getFrontmatterValue(frontmatter: string, key: string): string | null {
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const value = getFrontmatterLineValue(line, key);
    if (value !== undefined) {
      return value;
    }
  }

  return null;
}

function stripFrontmatterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse frontmatter `name` and `description` out of a SKILL.md body.
 * Ported from the web editor's minimal parser
 * (`apps/web/src/components/cloud-agent/profile-editor/SkillsTab.tsx`): only a
 * leading `---` block, only these two fields, quotes stripped.
 */
export type SkillFrontmatter = { name?: string; description?: string };

export function parseSkillFrontmatter(markdown: string): SkillFrontmatter {
  const header = locateFrontmatterHeader(markdown);
  if (header === null) {
    return {};
  }
  const block = markdown.slice(header.blockStart, header.blockEnd);
  const name = getFrontmatterValue(block, 'name');
  const description = getFrontmatterValue(block, 'description');
  return {
    name: name === null ? undefined : stripFrontmatterQuotes(name),
    description: description === null ? undefined : stripFrontmatterQuotes(description),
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
function skillNameSlug(rawName: string | null): string | undefined {
  if (rawName === null) {
    return undefined;
  }
  const slug = foldForSearch(stripFrontmatterQuotes(rawName))
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, SKILL_NAME_MAX_LENGTH)
    .replace(/-+$/, '');
  return SKILL_NAME_PATTERN.test(slug) ? slug : undefined;
}

/**
 * The autofill candidate for one SKILL.md: the frontmatter header key and the
 * slug derived from its `name`. When the previous candidate carries the same
 * header key the slug is reused without reparsing the header.
 */
export type SkillNameAutofillCandidate = {
  /** Identifies the closed frontmatter header, or `null` when there is none. */
  headerKey: string | null;
  name: string | undefined;
};

export function skillNameCandidateFromMarkdown(
  markdown: string,
  previous: SkillNameAutofillCandidate | null = null
): SkillNameAutofillCandidate {
  const header = locateFrontmatterHeader(markdown);
  if (header === null) {
    return { headerKey: null, name: undefined };
  }
  if (previous !== null && previous.headerKey === header.key) {
    return { headerKey: header.key, name: previous.name };
  }
  const block = markdown.slice(header.blockStart, header.blockEnd);
  return {
    headerKey: header.key,
    name: skillNameSlug(getFrontmatterValue(block, 'name')),
  };
}

export function skillNameFromMarkdown(markdown: string): string | undefined {
  return skillNameCandidateFromMarkdown(markdown).name;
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
