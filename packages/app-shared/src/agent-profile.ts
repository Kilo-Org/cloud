/**
 * The built-in agent mode slugs, in picker order. Mobile's picker, web's mode
 * control, and cloud contracts all derive from this list.
 */
export const BUILTIN_AGENT_MODES = ['code', 'plan', 'debug', 'orchestrator', 'ask'] as const;

export type BuiltinAgentMode = (typeof BUILTIN_AGENT_MODES)[number];

/**
 * Legacy mode aliases that still arrive from stored sessions and old clients.
 * Each maps to the canonical built-in slug it resolves to.
 */
export const LEGACY_AGENT_MODE_SLUGS = ['build', 'architect'] as const;

export type LegacyAgentModeAlias = (typeof LEGACY_AGENT_MODE_SLUGS)[number];

export const LEGACY_AGENT_MODE_ALIASES = {
  build: 'code',
  architect: 'plan',
} as const satisfies Record<LegacyAgentModeAlias, BuiltinAgentMode>;

/**
 * Map a raw mode slug to its canonical form. Legacy aliases resolve to their
 * built-in target, any other non-empty slug passes through unchanged, and an
 * absent or empty value becomes the empty string.
 */
export function normalizeAgentModeAlias(mode: string | null | undefined): string {
  if (!mode) return '';
  if (Object.prototype.hasOwnProperty.call(LEGACY_AGENT_MODE_ALIASES, mode)) {
    return LEGACY_AGENT_MODE_ALIASES[mode as LegacyAgentModeAlias];
  }
  return mode;
}

const BUILTIN_AGENT_MODE_SET: ReadonlySet<string> = new Set(BUILTIN_AGENT_MODES);

/** True when `value` is one of the built-in slugs (not a legacy alias). */
export function isBuiltinAgentMode(value: string): value is BuiltinAgentMode {
  return BUILTIN_AGENT_MODE_SET.has(value);
}

/** Built-in modes plus their legacy aliases, in picker order. */
export const BUILTIN_AGENT_MODES_WITH_ALIASES = [
  ...BUILTIN_AGENT_MODES,
  ...LEGACY_AGENT_MODE_SLUGS,
] as const;

/**
 * Cloud Agent API accepted modes: the built-ins, their legacy aliases, and the
 * one-off `custom` mode.
 */
export const CLOUD_AGENT_MODES = [...BUILTIN_AGENT_MODES_WITH_ALIASES, 'custom'] as const;

export type CloudAgentMode = (typeof CLOUD_AGENT_MODES)[number];

/**
 * Agent ids the Kilo CLI owns, plus the cloud mode aliases that resolve to them.
 * A profile agent, runtime agent, or council specialist uses an id of its own,
 * so every id in this list stays reserved.
 *
 * The list derives the cloud mode names from the shared built-in modes and
 * legacy aliases above, and mirrors the agent registrations in the pinned CLI
 * core (`packages/core/src/plugin/agent.ts`: `build` via `AgentV2.defaultID`,
 * `plan`, `general`, `explore`, `compaction`, `title`, `summary`). Keep this
 * list in lockstep when the CLI adds an id.
 */
export const RESERVED_AGENT_SLUGS = [
  ...BUILTIN_AGENT_MODES,
  ...LEGACY_AGENT_MODE_SLUGS,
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
