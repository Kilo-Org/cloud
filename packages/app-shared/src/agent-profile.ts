/**
 * Agent ids the Kilo CLI owns, plus the cloud mode aliases that resolve to them.
 * A profile agent, runtime agent, or council specialist uses an id of its own,
 * so every id in this list stays reserved.
 *
 * The list mirrors the agent registrations in the pinned CLI core
 * (`packages/core/src/plugin/agent.ts`: `build` via `AgentV2.defaultID`, `plan`,
 * `general`, `explore`, `compaction`, `title`, `summary`) and the cloud mode
 * names that resolve to them (`code`, `debug`, `orchestrator`, `ask`,
 * `architect`, `custom`). Keep this list in lockstep when the CLI adds an id.
 */
export const RESERVED_AGENT_SLUGS = [
  'code',
  'plan',
  'debug',
  'orchestrator',
  'ask',
  'build',
  'architect',
  'custom',
  'general',
  'explore',
  'compaction',
  'title',
  'summary',
] as const;

export type ReservedAgentSlug = (typeof RESERVED_AGENT_SLUGS)[number];

const RESERVED_AGENT_SLUG_SET: ReadonlySet<string> = new Set(RESERVED_AGENT_SLUGS);

/** True when an agent id belongs to the CLI's own agents. */
export function isReservedAgentSlug(slug: string): boolean {
  return RESERVED_AGENT_SLUG_SET.has(slug);
}

/**
 * Lowercase words of an agent name or slug, joined by single spaces.
 *
 * A slug is limited to `[a-z][a-z0-9-]*`, so its separators are hyphens; a name
 * may carry any punctuation or spacing. Comparing only the words lets
 * `Code Reviewer` and `code-reviewer` count as the same text.
 */
function words(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * True when an agent's slug only repeats its display name, so a list row can
 * leave the slug out instead of printing the same words twice.
 *
 * The match ignores case, hyphens and spacing (`Reviewer` / `reviewer`,
 * `Code Reviewer` / `code-reviewer`). A name in a script the Latin-only slug
 * alphabet cannot express never matches, so its slug keeps showing.
 */
export function isRedundantAgentSlug(name: string, slug: string): boolean {
  const slugWords = words(slug);
  return slugWords.length > 0 && slugWords === words(name);
}

/**
 * Agent validation bounds shared by the server contracts, database schema, and
 * editors. The slug pattern starts with a letter to match the kilocode
 * extension's import validator.
 */
export const AGENT_SLUG_PATTERN = /^[a-z][a-z0-9-]*$/;
export const MAX_AGENT_SLUG_LENGTH = 50;
export const MAX_AGENT_NAME_LENGTH = 100;
export const MAX_AGENT_DESCRIPTION_LENGTH = 2000;

/** Tools the editors expose as disableable per agent. */
export const PERMISSION_TOOLS = [
  'read',
  'edit',
  'bash',
  'glob',
  'grep',
  'list',
  'task',
  'skill',
  'webfetch',
  'websearch',
  'codesearch',
  'mcp',
] as const;

export type PermissionTool = (typeof PERMISSION_TOOLS)[number];

type AgentProfilePermissionAction = 'allow' | 'ask' | 'deny';
type AgentProfilePermissionRule =
  | AgentProfilePermissionAction
  | null
  | Record<string, AgentProfilePermissionAction | null>;
type AgentProfilePermissionMap = Record<string, AgentProfilePermissionRule>;
type AgentProfilePermissionInput =
  | AgentProfilePermissionAction
  | Readonly<Record<string, AgentProfilePermissionRule | undefined>>
  | null
  | undefined;

function isPermissionTool(value: string): value is PermissionTool {
  return (PERMISSION_TOOLS as readonly string[]).includes(value);
}

/** The whole-agent action a stored permission applies to every tool, if any. */
export function readWholeToolAction(
  permission: AgentProfilePermissionInput
): AgentProfilePermissionAction | undefined {
  return permission === 'allow' || permission === 'ask' || permission === 'deny'
    ? permission
    : undefined;
}

/**
 * Tools the stored permission denies today, which is how the checkboxes are
 * seeded. A whole-agent `deny` denies every tool; a whole-agent `ask`/`allow`
 * denies none. Other stored rules render as enabled because their action is
 * not a plain denial.
 */
export function readDisabledTools(permission: AgentProfilePermissionInput): Set<PermissionTool> {
  const out = new Set<PermissionTool>();
  if (permission === 'deny') {
    for (const tool of PERMISSION_TOOLS) out.add(tool);
    return out;
  }
  if (permission == null || typeof permission !== 'object') return out;
  for (const [key, rule] of Object.entries(permission)) {
    if (rule === 'deny' && isPermissionTool(key)) out.add(key);
  }
  return out;
}

function hasDisabledTool(
  disabledTools: ReadonlySet<PermissionTool> | readonly string[],
  tool: PermissionTool
): boolean {
  return 'has' in disabledTools ? disabledTools.has(tool) : disabledTools.includes(tool);
}

/**
 * Apply the UI's per-tool toggles onto the stored permission map.
 *
 * A tool the user turned off gets `deny`. A tool whose stored rule is `deny`
 * and is now on loses its entry. Every other stored rule keeps its loaded
 * value, including per-tool `ask`/`allow`, per-pattern maps, `null`, tool keys
 * this UI does not list, and a tool the user turned off and back on in the
 * same edit. Unrelated keys are retained.
 *
 * A whole-agent permission (one action for every tool) cannot be expressed by
 * these toggles, so it is returned untouched instead of being rewritten into a
 * per-tool map that would drop the tools this UI does not list.
 */
export function mergePermissions(
  existing: AgentProfilePermissionInput,
  disabledTools: ReadonlySet<PermissionTool> | readonly string[]
): AgentProfilePermissionAction | AgentProfilePermissionMap | undefined {
  if (typeof existing === 'string') return existing;
  const base: AgentProfilePermissionMap = {};
  if (existing) {
    for (const [key, rule] of Object.entries(existing)) {
      if (rule !== undefined) base[key] = rule;
    }
  }
  for (const tool of PERMISSION_TOOLS) {
    if (hasDisabledTool(disabledTools, tool)) {
      base[tool] = 'deny';
    } else if (base[tool] === 'deny') {
      delete base[tool];
    }
  }
  return Object.keys(base).length > 0 ? base : undefined;
}

/**
 * Skill bounds shared by the server contracts, database schema, importer, and
 * web/mobile editors. Keeping one copy prevents client validation from
 * drifting from the stored profile contract.
 */
export const MAX_PROFILE_SKILLS = 50;
export const MAX_SKILL_NAME_LENGTH = 100;
export const MAX_SKILL_MARKDOWN_LENGTH = 100_000;
export const MAX_SKILL_DESCRIPTION_LENGTH = 2000;
/** Companion-file limits for multi-file skills (SKILL.md itself is stored in raw_markdown). */
export const MAX_SKILL_COMPANION_FILES = 40;
export const MAX_SKILL_COMPANION_FILE_SIZE = 100_000;
export const MAX_SKILL_COMPANION_FILES_TOTAL = 500_000;
export const MAX_SKILL_COMPANION_PATH_LENGTH = 200;

/** Skill names are lowercase slugs starting with a letter or digit. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Allowed characters in a relative companion-file path. */
export const SKILL_FILE_PATH_PATTERN = /^[a-zA-Z0-9._\-/]+$/;

export type FrontmatterDelimiter = '---' | '+++';

export type FrontmatterBlock =
  | { status: 'none' }
  | { status: 'unterminated'; delimiter: FrontmatterDelimiter }
  | { status: 'ok'; delimiter: FrontmatterDelimiter; block: string; body: string };

/** The delimiter a line carries, ignoring one trailing `\r` and trailing blanks. */
function delimiterOf(line: string): FrontmatterDelimiter | null {
  const end = line.endsWith('\r') ? line.length - 1 : line.length;
  if (end < 3) return null;
  const prefix = line.slice(0, 3);
  if (prefix !== '---' && prefix !== '+++') return null;
  for (let i = 3; i < end; i++) {
    const char = line.charCodeAt(i);
    if (char !== 0x20 && char !== 0x09) return null;
  }
  return prefix;
}

/**
 * Locate the frontmatter block of a markdown document. The closing line must
 * carry the same delimiter as the opening line.
 */
export function locateFrontmatterBlock(markdown: string): FrontmatterBlock {
  const firstLineEnd = markdown.indexOf('\n');
  if (firstLineEnd === -1) return { status: 'none' };

  const delimiter = delimiterOf(markdown.slice(0, firstLineEnd));
  if (delimiter === null) return { status: 'none' };

  let lineStart = firstLineEnd + 1;
  while (lineStart <= markdown.length) {
    const lineEnd = markdown.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? markdown.length : lineEnd;
    if (delimiterOf(markdown.slice(lineStart, end)) === delimiter) {
      return {
        status: 'ok',
        delimiter,
        block: markdown.slice(firstLineEnd + 1, lineStart - 1),
        body: lineEnd === -1 ? '' : markdown.slice(lineEnd + 1),
      };
    }
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }

  return { status: 'unterminated', delimiter };
}

function getFrontmatterValue(frontmatter: string, key: string): string | null {
  for (const rawLine of frontmatter.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith(key)) {
      continue;
    }

    let index = key.length;
    while (line[index] === ' ' || line[index] === '\t') {
      index += 1;
    }
    if (line[index] !== ':') {
      continue;
    }

    index += 1;
    const valueStart = index;
    while (line[index] === ' ' || line[index] === '\t') {
      index += 1;
    }
    if (index >= line.length) {
      if (valueStart < line.length) {
        return '';
      }
      continue;
    }

    return line.slice(index);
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
 * Extract YAML frontmatter `name` and `description` from SKILL.md.
 * Supports both `---` and `+++` delimiters, matching the server contract.
 */
export function parseSkillFrontmatter(rawMarkdown: string): {
  name: string | null;
  description: string | null;
} {
  const located = locateFrontmatterBlock(rawMarkdown);
  if (located.status !== 'ok') {
    return { name: null, description: null };
  }

  const block = located.block;
  const name = getFrontmatterValue(block, 'name');
  const description = getFrontmatterValue(block, 'description');
  return {
    name: name === null ? null : stripFrontmatterQuotes(name),
    description: description === null ? null : stripFrontmatterQuotes(description),
  };
}
