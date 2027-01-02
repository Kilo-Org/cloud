import {
  AGENT_PERMISSION_ACTIONS,
  agentPermissionActionSchema,
  agentVisibilityModeSchema,
  isAgentPermissionAction,
  type AgentPermissionAction,
} from '@kilocode/session-ingest-contracts';
import * as z from 'zod';
import {
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  overLimitMessage,
  overTotalMessage,
  skillCompanionFileIssues,
} from './skill-contract';

export { AGENT_PERMISSION_ACTIONS, isAgentPermissionAction };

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

/** Minimal agent shape whose flags determine picker visibility. */
export type AgentPickerVisibilityEntry = Readonly<{
  slug?: string;
  config: Readonly<{
    disable?: boolean | null;
    hidden?: boolean | null;
    mode?: string | null;
  }>;
}>;

/**
 * Shared picker visibility predicate: disabled, hidden, and subagent-only
 * agents never surface in the mode picker. Profile agents additionally hide
 * reserved slugs; runtime agents are already filtered by profile reads.
 */
export function isAgentVisibleInPicker(agent: Pick<AgentPickerVisibilityEntry, 'config'>): boolean {
  return !agent.config.disable && !agent.config.hidden && agent.config.mode !== 'subagent';
}

/** Profile agent visibility: the shared picker rule plus reserved-slug exclusion. */
export function isProfileAgentVisibleInPicker(
  agent: AgentPickerVisibilityEntry & Readonly<{ slug: string }>
): boolean {
  return isAgentVisibleInPicker(agent) && !isReservedAgentSlug(agent.slug);
}

/** Structural profile-agent shape accepted by the shared pin resolver. */
export type PinnedProfileAgent = Readonly<{
  slug: string;
  name?: string | null;
  config: Readonly<{
    model?: string | null;
    variant?: string | null;
  }>;
}>;

/** Structural runtime-agent shape accepted by the shared pin resolver. */
export type PinnedRuntimeAgent = Readonly<{
  slug: string;
  name?: string | null;
  model?: string | null;
  variant?: string | null;
}>;

export type PinnedAgentSelection = {
  model?: string;
  variant?: string;
  agentName?: string;
};

function trimPinnedValue(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolve the model + variant pinned by the agent whose slug matches, plus the
 * agent's display name. Profile agents win over runtime agents on the same
 * slug. A variant is only honored when a model is pinned (variants are
 * model-specific).
 */
export function resolvePinnedAgentModel(input: {
  slug: string;
  profileAgents?: readonly PinnedProfileAgent[];
  runtimeAgents?: readonly PinnedRuntimeAgent[];
}): PinnedAgentSelection {
  const profileAgent = input.profileAgents?.find(agent => agent.slug === input.slug);
  const runtimeAgent = input.runtimeAgents?.find(agent => agent.slug === input.slug);

  const rawModel = profileAgent ? profileAgent.config.model : runtimeAgent?.model;
  const model = trimPinnedValue(rawModel);
  const rawVariant = profileAgent ? profileAgent.config.variant : runtimeAgent?.variant;
  const variant = model ? trimPinnedValue(rawVariant) : undefined;
  const agentName = profileAgent?.name ?? runtimeAgent?.name;

  return {
    ...(model ? { model } : {}),
    ...(variant ? { variant } : {}),
    ...(agentName ? { agentName } : {}),
  };
}

/** Built-in agent mode slugs shown in the web and mobile pickers, in picker order. */
export const BUILTIN_AGENT_MODES = ['code', 'plan', 'debug', 'orchestrator', 'ask'] as const;

export type BuiltinAgentMode = (typeof BUILTIN_AGENT_MODES)[number];

const BUILTIN_AGENT_MODE_SET: ReadonlySet<string> = new Set(BUILTIN_AGENT_MODES);

/** True when `value` is one of the canonical built-in agent mode slugs. */
export function isBuiltinAgentMode(value: string): value is BuiltinAgentMode {
  return BUILTIN_AGENT_MODE_SET.has(value);
}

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

/** Minimal picker-option shape shared by the web and mobile clients. */
export type AgentModePickerOption<T extends string = string> = {
  value: T;
  label: string;
  description: string;
};

/**
 * Drop custom-mode options that have an empty slug, collide with a built-in
 * slug (or any extra reserved slug), or repeat an earlier value. The first
 * occurrence wins.
 */
export function dedupeCustomModeOptions<T extends AgentModePickerOption>(
  options: readonly T[],
  reservedValues: readonly string[] = BUILTIN_AGENT_MODES
): T[] {
  const reserved = new Set(reservedValues);
  const seen = new Set<string>();
  const result: T[] = [];
  for (const option of options) {
    if (
      option.value === '' ||
      isBuiltinAgentMode(option.value) ||
      reserved.has(option.value) ||
      seen.has(option.value)
    ) {
      continue;
    }
    seen.add(option.value);
    result.push(option);
  }
  return result;
}

/**
 * Append the selected custom slug once when it is neither a built-in nor
 * already listed. Callers supply the row shape so web can label it by slug
 * while mobile leaves the label empty for its translated fallback.
 */
export function ensureSelectedCustomModeOption<T extends AgentModePickerOption>(
  custom: T[],
  selected: string,
  createOption: (value: string) => T
): T[] {
  if (
    !selected ||
    isBuiltinAgentMode(selected) ||
    custom.some(option => option.value === selected)
  ) {
    return custom;
  }
  return [...custom, createOption(selected)];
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

/** Per-profile collection caps shared by profile storage, import, and clients. */
export const MAX_PROFILE_AGENTS = 20;
export const MAX_PROFILE_MCP_SERVERS = 20;
export const MAX_PROFILE_SKILLS = 50;
export const MAX_PROFILE_KILO_COMMANDS = 50;
export const MAX_PROFILE_COMMANDS = 20;
export const MAX_PROFILE_COMMAND_LENGTH = 500;
export const MAX_PROFILE_VARS = 50;

/** Profile MCP server input bounds shared by server contracts and client editors. */
export const MAX_MCP_SERVER_NAME_LENGTH = 100;
export const MAX_MCP_ENV_OR_HEADERS = 50;
export const MCP_SERVER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
export const MIN_MCP_TIMEOUT_MS = 1;
export const MAX_MCP_TIMEOUT_MS = 3_600_000;
export const MAX_MCP_URL_LENGTH = 2048;
export const MAX_MCP_COMMAND_ARGS = 50;
export const MAX_MCP_COMMAND_ARG_LENGTH = 500;
export const MAX_MCP_ENV_OR_HEADER_KEY_LENGTH = 128;
export const MAX_MCP_ENV_OR_HEADER_VALUE_LENGTH = 4096;

/** User-supplied local MCP config: env values are plaintext strings, encrypted at-rest on write. */
export const mcpLocalConfigInputSchema = z.object({
  command: z.array(z.string().max(MAX_MCP_COMMAND_ARG_LENGTH)).min(1).max(MAX_MCP_COMMAND_ARGS),
  environment: z
    .record(
      z.string().max(MAX_MCP_ENV_OR_HEADER_KEY_LENGTH),
      z.string().max(MAX_MCP_ENV_OR_HEADER_VALUE_LENGTH)
    )
    .refine(
      obj => Object.keys(obj).length <= MAX_MCP_ENV_OR_HEADERS,
      `Maximum ${MAX_MCP_ENV_OR_HEADERS} environment entries per MCP server`
    )
    .optional(),
});

export const mcpRemoteConfigInputSchema = z.object({
  url: z.string().url().max(MAX_MCP_URL_LENGTH),
  headers: z
    .record(
      z.string().max(MAX_MCP_ENV_OR_HEADER_KEY_LENGTH),
      z.string().max(MAX_MCP_ENV_OR_HEADER_VALUE_LENGTH)
    )
    .refine(
      obj => Object.keys(obj).length <= MAX_MCP_ENV_OR_HEADERS,
      `Maximum ${MAX_MCP_ENV_OR_HEADERS} header entries per MCP server`
    )
    .optional(),
});

const mcpServerInputBase = z.object({
  name: z
    .string()
    .min(1)
    .max(MAX_MCP_SERVER_NAME_LENGTH)
    .regex(
      MCP_SERVER_NAME_PATTERN,
      'Name must contain only letters, numbers, underscores, and dashes'
    ),
  enabled: z.boolean().optional(),
  timeout: z.number().int().min(MIN_MCP_TIMEOUT_MS).max(MAX_MCP_TIMEOUT_MS).optional(),
});

export const mcpLocalServerInputSchema = mcpServerInputBase.extend({
  type: z.literal('local'),
  config: mcpLocalConfigInputSchema,
});

export const mcpRemoteServerInputSchema = mcpServerInputBase.extend({
  type: z.literal('remote'),
  config: mcpRemoteConfigInputSchema,
});

export const mcpServerFullInputSchema = z.discriminatedUnion('type', [
  mcpLocalServerInputSchema,
  mcpRemoteServerInputSchema,
]);

export type McpServerInput = z.infer<typeof mcpServerFullInputSchema>;

/** Profile metadata bounds shared by server contracts and client editors. */
export const MAX_PROFILE_NAME_LENGTH = 100;
export const MAX_PROFILE_DESCRIPTION_LENGTH = 500;

export const PROFILE_NAME_TAKEN_MESSAGE = 'A profile with this name already exists';

/** Environment variable key and prepare-session value bounds shared by contracts and clients. */
export const MAX_ENVIRONMENT_KEY_LENGTH = 128;
export const MAX_SESSION_ENV_VAR_VALUE_LENGTH = 256;

/** Kilo command limits shared by server contracts and client editors. */
export const MAX_KILO_COMMAND_NAME_LENGTH = 50;
export const MAX_KILO_COMMAND_TEMPLATE_LENGTH = 100_000;
export const MAX_KILO_COMMAND_DESCRIPTION_LENGTH = 2000;

/** Skill name limits shared by server contracts and client editors. */
export const MAX_SKILL_NAME_LENGTH = 100;

/** Profile command name shape shared by server validation and client editors. */
export const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** Profile skill name shape shared by server validation and client editors. */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Command names the CLI reserves as built-ins. */
export const BUILTIN_COMMAND_NAMES: Set<string> = new Set([
  'init',
  'review',
  'local-review',
  'local-review-uncommitted',
]);

/** Cloud Agent instruction limits shared by profile storage, import, and clients. */
export const MAX_INSTRUCTION_COUNT = 50;
export const MAX_INSTRUCTION_NAME_LENGTH = 100;
export const MAX_INSTRUCTION_CONTENT_LENGTH = 100_000;

/** Instruction name shape shared by profile storage, import, and clients. */
export const INSTRUCTION_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** Instruction names the Cloud-Agent-owned rules file reserves. */
export const RESERVED_INSTRUCTION_NAMES: Set<string> = new Set(['cloud-agent']);

export type InstructionNameError = 'empty' | 'too-long' | 'bad-name' | 'reserved';

/**
 * Validate an instruction name in the order the server contracts and clients
 * both apply: empty, over the length bound, not a slug, then reserved.
 */
export function validateInstructionName(name: string): InstructionNameError | null {
  if (name.length === 0) {
    return 'empty';
  }
  if (name.length > MAX_INSTRUCTION_NAME_LENGTH) {
    return 'too-long';
  }
  if (!INSTRUCTION_NAME_PATTERN.test(name)) {
    return 'bad-name';
  }
  if (RESERVED_INSTRUCTION_NAMES.has(name)) {
    return 'reserved';
  }
  return null;
}

/**
 * Environment keys the sandbox runtime owns, mirrored from
 * `RESERVED_ENV_VARS` and `CONTROL_RUNTIME_RESERVED_ENV_VARS` in the Cloud Agent
 * runtime environment module. Matching is case-sensitive; callers that
 * normalize keys before checking (for example the mobile form) apply their own
 * normalization first.
 */
export const RESERVED_ENVIRONMENT_KEY_NAMES = [
  'HOME',
  'SESSION_ID',
  'SESSION_HOME',
  'pnpm_config_store_dir',
  'SANDBOX_CONTROL_CREDENTIAL',
  'SANDBOX_CONTROL_URL',
  'PROVIDER_INSTANCE_ID',
  'CONTROL_LOG_UPLOAD_URL',
  'CONTROL_LOG_UPLOAD_GRANT',
  'CONTROL_WRAPPER_INSTANCE_ID',
  'CLOUD_AGENT_SENTRY_DSN',
  'CLOUD_AGENT_SENTRY_ENVIRONMENT',
  'SANDBOX_TRANSFER_URL',
  'SANDBOX_TRANSFER_GRANT',
  'CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE',
  'BUN_OPTIONS',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'LD_DEBUG',
  'LD_DYNAMIC_WEAK',
  'LD_ORIGIN_PATH',
  'LD_PROFILE',
  'ENV',
  'BASH_ENV',
  'PROMPT_COMMAND',
  'IFS',
  'CDPATH',
  'SHELLOPTS',
  'BASHOPTS',
  'ZDOTDIR',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'GCONV_PATH',
  'SHINIT',
  'PS4',
  'FPATH',
  'GLOBIGNORE',
  'PATH',
] as const;

export const RESERVED_ENVIRONMENT_KEY_PREFIXES = [
  'XDG_',
  'KILO',
  'OPENCODE',
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
] as const;

const RESERVED_ENVIRONMENT_KEY_NAME_SET: ReadonlySet<string> = new Set(
  RESERVED_ENVIRONMENT_KEY_NAMES
);

/** Whether the sandbox runtime owns this environment variable key. */
export function isReservedEnvironmentKey(key: string): boolean {
  return (
    RESERVED_ENVIRONMENT_KEY_NAME_SET.has(key) ||
    RESERVED_ENVIRONMENT_KEY_PREFIXES.some(prefix => key.startsWith(prefix))
  );
}

/** Root config file name packaged by clients and recognized by import parsing. */
export const CONFIG_ARCHIVE_FILE_NAME = 'kilo.json';

/** Maximum base64 encoded import body accepted by the server and packaged by clients. */
export const MAX_IMPORT_ENCODED_LENGTH = 8 * 1024 * 1024;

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

type AgentProfilePermissionAction = AgentPermissionAction;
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
  return isAgentPermissionAction(permission) ? permission : undefined;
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

export type ProfileSelectorOwnerType = 'organization' | 'user';

/** One profile as the web and mobile selectors list it. */
export type ProfileSelectorProfile = Readonly<{
  id: string;
  name: string;
  varCount: number;
  commandCount: number;
  isDefault: boolean;
  ownerType: ProfileSelectorOwnerType;
}>;

export type ProfileSelectorGroupKey = 'organization' | 'personal';

export type ProfileSelectorGroupItem = Readonly<{
  profile: ProfileSelectorProfile;
  isEffectiveDefault: boolean;
}>;

export type ProfileSelectorGroup = Readonly<{
  key: ProfileSelectorGroupKey;
  items: readonly ProfileSelectorGroupItem[];
}>;

export type ProfileSelectorModel = Readonly<{
  groups: ProfileSelectorGroup[];
  selectedProfile: ProfileSelectorProfile | null;
  selectedIsEffectiveDefault: boolean;
  effectiveDefaultProfile: ProfileSelectorProfile | null;
}>;

export type BuildProfileSelectorModelInput = Readonly<{
  /** The route's organization scope; `undefined` is a personal context. */
  organizationId?: string;
  /** Organization profiles; ignored in personal context. */
  orgProfiles: readonly ProfileSelectorProfile[];
  /** Personal profiles (the `list` result in personal context). */
  personalProfiles: readonly ProfileSelectorProfile[];
  /** `listCombined.effectiveDefaultId`, used in organization context. */
  effectiveDefaultId: string | null;
  /** The profile the form currently holds as an override, or null for none. */
  selectedProfileId: string | null;
}>;

/**
 * Whether a profile is the effective default in the selector's context. In
 * organization context the server-computed `effectiveDefaultId` drives both
 * groups; in personal context the profile's own `isDefault` flag does.
 */
export function isEffectiveProfileSelectorDefault(
  profile: Pick<ProfileSelectorProfile, 'id' | 'isDefault'>,
  organizationId: string | undefined,
  effectiveDefaultId: string | null
): boolean {
  return organizationId !== undefined ? profile.id === effectiveDefaultId : profile.isDefault;
}

/**
 * Shared selector model for web and mobile: organization then personal groups
 * (empty groups omitted, organization profiles only in organization context),
 * effective-default resolution, and selected-profile resolution.
 */
export function buildProfileSelectorModel({
  organizationId,
  orgProfiles,
  personalProfiles,
  effectiveDefaultId,
  selectedProfileId,
}: BuildProfileSelectorModelInput): ProfileSelectorModel {
  const isOrganization = organizationId !== undefined;
  const itemsFor = (profiles: readonly ProfileSelectorProfile[]): ProfileSelectorGroupItem[] =>
    profiles.map(profile => ({
      profile,
      isEffectiveDefault: isEffectiveProfileSelectorDefault(
        profile,
        organizationId,
        effectiveDefaultId
      ),
    }));

  const groups: ProfileSelectorGroup[] = [];
  if (isOrganization && orgProfiles.length > 0) {
    groups.push({ key: 'organization', items: itemsFor(orgProfiles) });
  }
  if (personalProfiles.length > 0) {
    groups.push({ key: 'personal', items: itemsFor(personalProfiles) });
  }

  // Personal context reads the personal list alone: organization profiles are
  // not selectable there, even if a caller passed them.
  const contextProfiles = isOrganization ? [...orgProfiles, ...personalProfiles] : personalProfiles;
  const selectedProfile = contextProfiles.find(profile => profile.id === selectedProfileId) ?? null;
  const effectiveDefaultProfile =
    contextProfiles.find(profile =>
      isEffectiveProfileSelectorDefault(profile, organizationId, effectiveDefaultId)
    ) ?? null;

  return {
    groups,
    selectedProfile,
    selectedIsEffectiveDefault:
      selectedProfile !== null &&
      isEffectiveProfileSelectorDefault(selectedProfile, organizationId, effectiveDefaultId),
    effectiveDefaultProfile,
  };
}

export {
  LIMIT_UNIT,
  overLimitMessage,
  overTotalMessage,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  locateFrontmatterBlock,
  parseSkillFrontmatter,
  skillCompanionFileSegments,
  acceptedSkillCompanionFiles,
  skillCompanionFileIssues,
  type FrontmatterDelimiter,
  type FrontmatterBlock,
  type SkillCompanionFileSpec,
} from './skill-contract';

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

/**
 * Shared, pure resolution of which profile(s) apply to a session.
 *
 * Conceptually there are up to two profile layers, applied bottom-up:
 *   - base: the repo-bound profile (when the session targets a repo with a
 *     binding). Always applied as the base when present.
 *   - top:  the user's explicit pick if they made one for this task,
 *     otherwise the effective default (personal default, falling back to the
 *     org default in an org context). The explicit pick *replaces* the
 *     default in this slot — it does not replace the repo base.
 *
 * If `top` would be the same profile as `base`, it is dropped to avoid
 * applying the same profile twice.
 */
export type ProfileLayerSource = 'repo-binding' | 'default' | 'explicit';

export type ProfileLayer = {
  profileId: string;
  source: ProfileLayerSource;
};

export type ResolvedProfileLayers = {
  /** Repo-bound profile, if any. Always the base layer when present. */
  base: ProfileLayer | null;
  /**
   * Top layer applied on top of `base`. Filled by the explicit pick if any,
   * otherwise by the effective default. `null` when neither applies, or when
   * it would duplicate the base (same profile id).
   */
  top: ProfileLayer | null;
};

export type ResolveProfileLayersInput = {
  /** The profile bound to the current repo, if any. */
  repoBindingProfileId: string | null;
  /**
   * The effective default profile for the caller (personal default beats org
   * default in an org context). Used when no explicit pick was made.
   */
  effectiveDefaultProfileId: string | null;
  /** The profile the user explicitly selected for this task, if any. */
  explicitOverrideProfileId: string | null;
};

/**
 * Resolve which profile(s) apply for this session.
 *
 * Rules:
 *  - A repo binding always claims the `base` slot.
 *  - The `top` slot is the explicit pick if any, else the effective default.
 *  - `top` is dropped when it equals `base` to avoid applying the same
 *    profile twice.
 */
export function resolveProfileLayers({
  repoBindingProfileId,
  effectiveDefaultProfileId,
  explicitOverrideProfileId,
}: ResolveProfileLayersInput): ResolvedProfileLayers {
  const base: ProfileLayer | null = repoBindingProfileId
    ? { profileId: repoBindingProfileId, source: 'repo-binding' }
    : null;

  let top: ProfileLayer | null = null;
  if (explicitOverrideProfileId) {
    top = { profileId: explicitOverrideProfileId, source: 'explicit' };
  } else if (effectiveDefaultProfileId) {
    top = { profileId: effectiveDefaultProfileId, source: 'default' };
  }

  if (top && base && top.profileId === base.profileId) {
    top = null;
  }

  return { base, top };
}

/**
 * Field constraints for the session (runtime) delivery contract, shared by
 * the profile import mapper and the runtime schemas. Transport schemas remain
 * mirrored in `services/cloud-agent-next` for its isolated wrapper build; a
 * parity test there keeps the mirror aligned with these bounds.
 */
export const RUNTIME_LIMITS = {
  MAX_RUNTIME_SKILLS: MAX_PROFILE_SKILLS,
  MAX_RUNTIME_SKILL_MARKDOWN: MAX_SKILL_MARKDOWN_LENGTH,
  MAX_RUNTIME_SKILL_NAME_LENGTH: MAX_SKILL_NAME_LENGTH,
  MAX_RUNTIME_SKILL_COMPANION_FILES: MAX_SKILL_COMPANION_FILES,
  MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE: MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL: MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH: MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_RUNTIME_AGENTS: MAX_PROFILE_AGENTS,
  MAX_RUNTIME_AGENT_SLUG_LENGTH: MAX_AGENT_SLUG_LENGTH,
  MAX_RUNTIME_AGENT_NAME_LENGTH: MAX_AGENT_NAME_LENGTH,
  MAX_RUNTIME_AGENT_PROMPT: 50_000,
  MAX_RUNTIME_AGENT_DESCRIPTION: MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_RUNTIME_AGENT_MODEL_LENGTH: 200,
  MAX_RUNTIME_AGENT_VARIANT_LENGTH: 50,
  MAX_RUNTIME_KILO_COMMANDS: MAX_PROFILE_KILO_COMMANDS,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: 100,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_PERMISSION_TOOL_ENTRIES: 64,
  MAX_PERMISSION_PATTERN_ENTRIES: 128,
  MAX_PERMISSION_KEY_LENGTH: 256,
  MAX_PERMISSION_RULE_JSON_BYTES: 16 * 1024,
  MAX_PERMISSION_CONFIG_JSON_BYTES: 64 * 1024,
  MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS: 64,
  MAX_AGENT_OPTIONS_TOTAL_NODES: 2048,
  MAX_AGENT_OPTIONS_KEY_LENGTH: 256,
  MAX_AGENT_OPTIONS_NESTING_DEPTH: 32,
  MAX_AGENT_OPTIONS_JSON_BYTES: 64 * 1024,
} as const;

/** Built-in mode slugs recognized by the CLI; the same reserved set as the profile contract. */
export const RUNTIME_BUILTIN_AGENT_SLUGS = new Set<string>(RESERVED_AGENT_SLUGS);

const RuntimeSkillFilesContractSchema = z
  .record(z.string().min(1).max(RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH), z.string())
  .superRefine((files, ctx) => {
    skillCompanionFileIssues(
      files,
      {
        maxFiles: RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILES,
        maxFileSize: RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE,
        maxTotalSize: RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL,
        tooManyFiles: `A skill may have at most ${RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILES} companion files`,
        pathInvalidCharacters: path => `Skill file path rejected: ${path}`,
        pathRejected: path => `Skill file path rejected: ${path}`,
        manifestInFiles: 'SKILL.md must be passed as rawMarkdown, not inside files',
        duplicatePath: path => `Skill companion file path duplicates another file: ${path}`,
        fileTooLarge: () =>
          overLimitMessage(
            'Skill companion file',
            RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE
          ),
        totalTooLarge: total =>
          overTotalMessage(
            'Skill companion files',
            total,
            RUNTIME_LIMITS.MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL
          ),
      },
      message => ctx.addIssue({ code: 'custom', message })
    );
  });

export const RuntimeSkillContractSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(RUNTIME_LIMITS.MAX_RUNTIME_SKILL_NAME_LENGTH)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Skill name must be a slug'),
  rawMarkdown: z
    .string()
    .min(1)
    .max(
      RUNTIME_LIMITS.MAX_RUNTIME_SKILL_MARKDOWN,
      overLimitMessage('Skill markdown', RUNTIME_LIMITS.MAX_RUNTIME_SKILL_MARKDOWN)
    ),
  files: RuntimeSkillFilesContractSchema.optional(),
});

const PermissionActionContractSchema = agentPermissionActionSchema;

const jsonByteEncoder = new TextEncoder();

function serializedJsonByteLength(value: unknown): number {
  return jsonByteEncoder.encode(JSON.stringify(value) ?? '').length;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function permissionRuleIssue(rule: unknown): string | null {
  if (rule === null || agentPermissionActionSchema.safeParse(rule).success) return null;
  if (!isPlainJsonObject(rule)) {
    return 'Permission rules must be an action, null, or a pattern map';
  }
  const keys = Object.keys(rule);
  if (keys.length > RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES) {
    return `Permission rules may contain at most ${RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES} patterns`;
  }
  if (keys.some(key => key.length > RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH)) {
    return `Permission keys may be at most ${RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH} characters`;
  }
  for (const key of keys) {
    const action = rule[key];
    if (action !== null && !agentPermissionActionSchema.safeParse(action).success) {
      return 'Permission rule values must be an action or null';
    }
  }
  if (serializedJsonByteLength(rule) > RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES) {
    return `Permission rules must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES} bytes`;
  }
  return null;
}

function permissionConfigIssues(permission: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const keys = Object.keys(permission);
  if (keys.length > RUNTIME_LIMITS.MAX_PERMISSION_TOOL_ENTRIES) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config may contain at most ${RUNTIME_LIMITS.MAX_PERMISSION_TOOL_ENTRIES} tools`,
    });
    return;
  }
  if (keys.some(key => key.length > RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH)) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission keys may be at most ${RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH} characters`,
    });
    return;
  }
  for (const key of keys) {
    const issue = permissionRuleIssue(permission[key]);
    if (issue !== null) {
      ctx.addIssue({ code: 'custom', path: [key], message: issue });
      return;
    }
  }
  if (serializedJsonByteLength(permission) > RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`,
    });
  }
}

const PermissionConfigContractSchema = z.union([
  PermissionActionContractSchema,
  z.record(z.string(), z.unknown()).superRefine(permissionConfigIssues),
]);

type AgentOptionStackEntry =
  | { kind: 'value'; value: unknown; depth: number }
  | { kind: 'leave'; value: object };

/**
 * Validate an agent `options` bag iteratively. Rejects non-JSON values,
 * active reference cycles, excessive nesting, key/node counts, key lengths,
 * and serialized byte size. Budgets are checked before children are queued
 * and bytes are accumulated during traversal, so oversized payloads do not
 * allocate a stack entry per item or trigger a full serialization.
 */
function validateAgentOptions(root: Record<string, unknown>): string | null {
  const topLevelKeys = Object.keys(root);
  if (topLevelKeys.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS) {
    return `Agent options may contain at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS} top-level keys`;
  }

  const active = new Set<object>();
  let nodes = 0;
  let queued = 1;
  let bytes = 0;
  const stack: AgentOptionStackEntry[] = [{ kind: 'value', value: root, depth: 0 }];

  while (stack.length > 0) {
    const entry = stack.pop();
    if (entry === undefined) continue;
    if (entry.kind === 'leave') {
      active.delete(entry.value);
      continue;
    }
    queued -= 1;
    nodes += 1;
    if (nodes > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES) {
      return `Agent options may contain at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
    }

    const { value, depth } = entry;
    if (value === null) {
      bytes += 4;
    } else if (typeof value === 'string') {
      if (value.length + 2 > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES - bytes) {
        return `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
      }
      bytes += serializedJsonByteLength(value);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'Agent options must contain only JSON-compatible values';
      bytes += String(value).length;
    } else if (typeof value === 'boolean') {
      bytes += value ? 4 : 5;
    } else if (typeof value === 'object') {
      if (active.has(value)) return 'Agent options must not contain cycles';
      active.add(value);
      stack.push({ kind: 'leave', value });
      if (depth >= RUNTIME_LIMITS.MAX_AGENT_OPTIONS_NESTING_DEPTH) {
        return `Agent options may not nest deeper than ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_NESTING_DEPTH} levels`;
      }

      if (Array.isArray(value)) {
        if (nodes + queued + value.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, value.length - 1);
        if (bytes + value.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        const items: readonly unknown[] = value;
        for (let index = items.length - 1; index >= 0; index -= 1) {
          stack.push({ kind: 'value', value: items[index], depth: depth + 1 });
        }
        queued += value.length;
      } else if (isPlainJsonObject(value)) {
        const keys = Object.keys(value);
        if (nodes + queued + keys.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, keys.length - 1);
        if (bytes > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        for (const key of keys.reverse()) {
          if (key.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH) {
            return `Agent option keys may be at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH} characters`;
          }
          bytes += serializedJsonByteLength(key) + 1;
          if (bytes > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES) {
            return `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
          }
          stack.push({ kind: 'value', value: value[key], depth: depth + 1 });
        }
        queued += keys.length;
      } else {
        return 'Agent options must contain only JSON-compatible values';
      }
    } else {
      return 'Agent options must contain only JSON-compatible values';
    }

    if (bytes > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES) {
      return `Agent options must serialize to at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
    }
  }

  return null;
}

const RuntimeAgentOptionsContractSchema = z
  .record(z.string(), z.unknown())
  .superRefine((value, ctx) => {
    const message = validateAgentOptions(value);
    if (message !== null) {
      ctx.addIssue({ code: 'custom', message });
    }
  });

/**
 * Every agent config field the runtime contract accepts. The schema below is
 * built from this map, and the import derives its allowed field sets from the
 * same keys, so a field added here is a field the import can carry.
 */
const RUNTIME_AGENT_CONFIG_SHAPE = {
  prompt: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PROMPT).optional(),
  description: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_DESCRIPTION).optional(),
  mode: agentVisibilityModeSchema.optional(),
  model: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_MODEL_LENGTH).nullable().optional(),
  variant: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_VARIANT_LENGTH).optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  steps: z.number().int().positive().optional(),
  hidden: z.boolean().optional(),
  disable: z.boolean().optional(),
  color: z.string().max(50).optional(),
  permission: PermissionConfigContractSchema.optional(),
  options: RuntimeAgentOptionsContractSchema.optional(),
} satisfies z.ZodRawShape;

/** The agent config keys of {@link RUNTIME_AGENT_CONFIG_SHAPE}. */
export const RUNTIME_AGENT_CONFIG_KEYS = Object.keys(RUNTIME_AGENT_CONFIG_SHAPE);

export const RuntimeAgentContractSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_SLUG_LENGTH)
    .regex(AGENT_SLUG_PATTERN, 'Agent slug must start with a letter')
    .refine(slug => !RUNTIME_BUILTIN_AGENT_SLUGS.has(slug), {
      message: 'Slug conflicts with a built-in agent; choose a different slug',
    }),
  name: z.string().min(1).max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_NAME_LENGTH),
  config: z
    .object(RUNTIME_AGENT_CONFIG_SHAPE)
    .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
      message: 'variant requires a model — variants are model-specific',
      path: ['variant'],
    }),
});

/** Every kilo command field the runtime contract accepts. */
const RUNTIME_KILO_COMMAND_SHAPE = {
  name: z
    .string()
    .min(1)
    .max(RUNTIME_LIMITS.MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH)
    .regex(AGENT_SLUG_PATTERN, 'Command name must start with a letter and be a slug'),
  template: z
    .string()
    .min(1)
    .max(
      RUNTIME_LIMITS.MAX_RUNTIME_KILO_COMMAND_TEMPLATE,
      overLimitMessage('Command template', RUNTIME_LIMITS.MAX_RUNTIME_KILO_COMMAND_TEMPLATE)
    ),
  description: z
    .string()
    .max(RUNTIME_LIMITS.MAX_RUNTIME_KILO_COMMAND_DESCRIPTION)
    .nullable()
    .optional(),
  agent: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_SLUG_LENGTH).nullable().optional(),
  model: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_MODEL_LENGTH).nullable().optional(),
  subtask: z.boolean().optional(),
} satisfies z.ZodRawShape;

/** The kilo command keys of {@link RUNTIME_KILO_COMMAND_SHAPE}, including `name`. */
export const RUNTIME_KILO_COMMAND_KEYS = Object.keys(RUNTIME_KILO_COMMAND_SHAPE);

export const RuntimeKiloCommandContractSchema = z.object(RUNTIME_KILO_COMMAND_SHAPE);

export const RuntimeAgentsContractSchema = z
  .array(RuntimeAgentContractSchema)
  .max(RUNTIME_LIMITS.MAX_RUNTIME_AGENTS);

export const RuntimeSkillsContractSchema = z
  .array(RuntimeSkillContractSchema)
  .max(RUNTIME_LIMITS.MAX_RUNTIME_SKILLS);

export const RuntimeKiloCommandsContractSchema = z
  .array(RuntimeKiloCommandContractSchema)
  .max(RUNTIME_LIMITS.MAX_RUNTIME_KILO_COMMANDS);
