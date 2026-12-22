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

/** Built-in agent mode slugs shown in the web and mobile pickers, in picker order. */
export const BUILTIN_AGENT_MODES = ['code', 'plan', 'debug', 'orchestrator', 'ask'] as const;

export type BuiltinAgentMode = (typeof BUILTIN_AGENT_MODES)[number];

/** Legacy client mode aliases mapped to their canonical picker slug. */
export const LEGACY_AGENT_MODE_ALIASES = {
  build: 'code',
  architect: 'plan',
} as const satisfies Record<string, BuiltinAgentMode>;

const LEGACY_AGENT_MODE_SLUGS = Object.keys(LEGACY_AGENT_MODE_ALIASES) as Array<
  keyof typeof LEGACY_AGENT_MODE_ALIASES
>;

/** Accepted Cloud Agent mode slugs except `custom`, including the legacy aliases. */
export const DIRECT_CLOUD_AGENT_MODES = [
  ...BUILTIN_AGENT_MODES,
  ...LEGACY_AGENT_MODE_SLUGS,
] as const;

export type DirectCloudAgentMode = (typeof DIRECT_CLOUD_AGENT_MODES)[number];

/** Accepted Cloud Agent mode slugs, including the legacy aliases. */
export const CLOUD_AGENT_MODES = [...DIRECT_CLOUD_AGENT_MODES, 'custom'] as const;

export type CloudAgentMode = (typeof CLOUD_AGENT_MODES)[number];

/** Cloud Agent session modes stored or dispatched internally, including `custom`. */
export const INTERNAL_CLOUD_AGENT_MODES = [...BUILTIN_AGENT_MODES, 'custom'] as const;

export type InternalCloudAgentMode = (typeof INTERNAL_CLOUD_AGENT_MODES)[number];

/**
 * Map a legacy mode alias to its canonical built-in slug. Every other value
 * passes through unchanged; empty and nullish values stay empty.
 */
export function normalizeLegacyAgentMode(mode: string | null | undefined): string {
  if (mode === null || mode === undefined) return '';
  return Object.prototype.hasOwnProperty.call(LEGACY_AGENT_MODE_ALIASES, mode)
    ? LEGACY_AGENT_MODE_ALIASES[mode as keyof typeof LEGACY_AGENT_MODE_ALIASES]
    : mode;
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

/** Cloud Agent instruction limits shared by profile storage, import, and clients. */
export const MAX_INSTRUCTION_COUNT = 50;
export const MAX_INSTRUCTION_NAME_LENGTH = 100;
export const MAX_INSTRUCTION_CONTENT_LENGTH = 100_000;

/** Instruction names the Cloud-Agent-owned rules file reserves. */
export const RESERVED_INSTRUCTION_NAMES: Set<string> = new Set(['cloud-agent']);

/** Profile config import categories, in display order. */
export const IMPORT_CATEGORIES = ['agents', 'commands', 'skills', 'instructions'] as const;

export type ImportCategory = (typeof IMPORT_CATEGORIES)[number];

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

export type ProfileConfigIndicatorKind =
  | 'profile-active'
  | 'profiles-active'
  | 'custom-config-active'
  | 'config-needs-attention';

export type ProfileConfigIndicatorLayer =
  | { kind: 'repo-profile'; profileName: string }
  | { kind: 'selected-profile'; profileName: string }
  | { kind: 'manual-overrides'; hasManualEnvVars: boolean; hasManualSetupCommands: boolean }
  | { kind: 'repo-profile-attention' }
  | { kind: 'profile-selection-attention' };

export type ProfileConfigIndicatorState = {
  kind: ProfileConfigIndicatorKind;
  layers: ProfileConfigIndicatorLayer[];
  needsAttention: boolean;
};

export type BuildProfileConfigIndicatorStateInput = {
  selectedProfileName?: string | null;
  repoBoundProfileName?: string | null;
  hasManualEnvVars: boolean;
  hasManualSetupCommands: boolean;
  hasSelectedProfileId: boolean;
  isProfilesLoading?: boolean;
  hasProfileError?: boolean;
  hasRepoBindingError?: boolean;
};

/**
 * Copy-agnostic precedence state machine for the profile configuration
 * indicator shared by web and mobile. Layer ordering, unique profile-name
 * counting, attention precedence, profiles-loading suppression, and active-kind
 * selection live here; each surface maps the semantic kinds and layers to its
 * own labels and translation keys.
 */
export function buildProfileConfigIndicatorState({
  selectedProfileName,
  repoBoundProfileName,
  hasManualEnvVars,
  hasManualSetupCommands,
  hasSelectedProfileId,
  isProfilesLoading = false,
  hasProfileError = false,
  hasRepoBindingError = false,
}: BuildProfileConfigIndicatorStateInput): ProfileConfigIndicatorState | null {
  const hasManualConfig = hasManualEnvVars || hasManualSetupCommands;
  const layers: ProfileConfigIndicatorLayer[] = [];

  if (repoBoundProfileName) {
    layers.push({ kind: 'repo-profile', profileName: repoBoundProfileName });
  }
  if (selectedProfileName) {
    layers.push({ kind: 'selected-profile', profileName: selectedProfileName });
  }
  if (hasManualConfig) {
    layers.push({ kind: 'manual-overrides', hasManualEnvVars, hasManualSetupCommands });
  }

  const selectedProfileNeedsAttention =
    hasSelectedProfileId && !selectedProfileName && !isProfilesLoading;
  const profileNames = new Set<string>();
  if (repoBoundProfileName) profileNames.add(repoBoundProfileName);
  if (selectedProfileName) profileNames.add(selectedProfileName);
  const profileLayerCount = profileNames.size;
  const hasKnownProfileOrSelection = profileLayerCount > 0 || hasSelectedProfileId;
  const profileErrorNeedsAttention = hasProfileError && hasKnownProfileOrSelection;
  const repoBindingNeedsAttention = hasRepoBindingError && !repoBoundProfileName;
  const fallbackAttentionLayer: ProfileConfigIndicatorLayer = repoBindingNeedsAttention
    ? { kind: 'repo-profile-attention' }
    : { kind: 'profile-selection-attention' };

  if (profileErrorNeedsAttention || repoBindingNeedsAttention || selectedProfileNeedsAttention) {
    return {
      kind: 'config-needs-attention',
      layers: layers.length > 0 ? layers : [fallbackAttentionLayer],
      needsAttention: true,
    };
  }

  if (layers.length === 0) {
    return null;
  }
  if (isProfilesLoading && !hasManualConfig) {
    return null;
  }

  const kind: ProfileConfigIndicatorKind =
    profileLayerCount > 1
      ? 'profiles-active'
      : profileLayerCount === 1 && !hasManualConfig
        ? 'profile-active'
        : 'custom-config-active';

  return { kind, layers, needsAttention: false };
}

// ---------------------------------------------------------------------------
// Skill profile contract: limits, SKILL.md frontmatter, and companion files.
// Shared by cloud-agent-profile (server), the web ZIP extractor, and mobile.
// ---------------------------------------------------------------------------

export const MAX_PROFILE_SKILLS = 50;
export const MAX_SKILL_NAME_LENGTH = 100;
export const MAX_SKILL_MARKDOWN_LENGTH = 100_000;
export const MAX_SKILL_DESCRIPTION_LENGTH = 2000;
/** Companion-file limits for multi-file skills (SKILL.md itself is stored in raw_markdown). */
export const MAX_SKILL_COMPANION_FILES = 40;
export const MAX_SKILL_COMPANION_FILE_SIZE = 100_000;
export const MAX_SKILL_COMPANION_FILES_TOTAL = 500_000;
export const MAX_SKILL_COMPANION_PATH_LENGTH = 200;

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
 * Supports both --- and +++ delimiters.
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

/** Limits and wording for one caller's companion-file rules. */
export type SkillCompanionFileSpec = {
  maxFiles: number;
  maxFileSize: number;
  maxTotalSize: number;
  /** Key-length rule. Omit where the schema enforces key length itself. */
  pathLength?: { max: number; tooLong: (path: string) => string };
  tooManyFiles: string;
  pathInvalidCharacters: (path: string) => string;
  pathRejected: (path: string) => string;
  manifestInFiles: string;
  duplicatePath: (path: string) => string;
  fileTooLarge: (path: string) => string;
  totalTooLarge: (total: number) => string;
};

const SKILL_FILE_PATH_PATTERN = /^[a-zA-Z0-9._\-/]+$/;
const SKILL_MANIFEST_FILE_NAME = 'skill.md';

/**
 * The one segmentation rule for a companion-file key, shared by validation and
 * the session projection: a relative POSIX path whose segments are all
 * non-empty and neither `.` nor `..`.
 */
export function skillCompanionFileSegments(path: string): string[] | null {
  const segments = path.split('/');
  return segments.some(segment => segment === '' || segment === '.' || segment === '..')
    ? null
    : segments;
}

/**
 * Companion files to deliver for a stored skill: entries outside the path rule
 * are dropped, and the first spelling wins when two keys share a case-folded
 * value.
 */
export function acceptedSkillCompanionFiles(files: Record<string, string>): Record<string, string> {
  const accepted: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    const segments = skillCompanionFileSegments(path);
    if (segments === null) continue;
    const joined = segments.join('/');
    const folded = joined.toLowerCase();
    if (folded === SKILL_MANIFEST_FILE_NAME || seen.has(folded)) continue;
    seen.add(folded);
    accepted.push([joined, content]);
  }
  return Object.fromEntries(accepted);
}

/**
 * Report companion-file violations for a skill's `files` map.
 *
 * The profile storage schema and the runtime mirror both call this, so a path
 * rule cannot reach only one side of the intersection that admits an imported
 * skill. Limits and wording stay the caller's: they differ per side and are
 * supplied through `spec`.
 */
export function skillCompanionFileIssues(
  files: Record<string, string>,
  spec: SkillCompanionFileSpec,
  addIssue: (message: string) => void
): void {
  const entries = Object.entries(files);
  if (entries.length > spec.maxFiles) {
    addIssue(spec.tooManyFiles);
  }

  const pathLength = spec.pathLength;
  const seen = new Set<string>();
  let total = 0;
  for (const [path, content] of entries) {
    if (pathLength && (path.length === 0 || path.length > pathLength.max)) {
      addIssue(pathLength.tooLong(path));
      return;
    }
    if (!SKILL_FILE_PATH_PATTERN.test(path)) {
      addIssue(spec.pathInvalidCharacters(path));
      return;
    }
    const segments = skillCompanionFileSegments(path);
    if (segments === null) {
      addIssue(spec.pathRejected(path));
      return;
    }
    if (path.includes('..')) {
      addIssue(spec.pathRejected(path));
      return;
    }
    const joined = segments.join('/');
    const folded = joined.toLowerCase();
    if (folded === SKILL_MANIFEST_FILE_NAME) {
      addIssue(spec.manifestInFiles);
      return;
    }
    if (seen.has(folded)) {
      addIssue(spec.duplicatePath(joined));
      return;
    }
    seen.add(folded);
    if (content.length > spec.maxFileSize) {
      addIssue(spec.fileTooLarge(joined));
      return;
    }
    total += content.length;
  }

  if (total > spec.maxTotalSize) {
    addIssue(spec.totalTooLarge(total));
  }
}
