import * as z from 'zod';
import { CLOUD_AGENT_RULES_INSTRUCTION_NAME } from './cloud-agent-rules';

/**
 * Canonical agent permission, visibility, and permission-response vocabularies.
 * The wrapper build copies only `src/shared` and `wrapper`, so this list cannot
 * come from a workspace package; a parity test keeps it equal to
 * `@kilocode/session-ingest-contracts`.
 */
export const AGENT_PERMISSION_ACTIONS = ['allow', 'ask', 'deny'] as const;
export type AgentPermissionAction = (typeof AGENT_PERMISSION_ACTIONS)[number];
export const agentPermissionActionSchema = z.enum(AGENT_PERMISSION_ACTIONS);
const AGENT_PERMISSION_ACTION_SET: ReadonlySet<string> = new Set(AGENT_PERMISSION_ACTIONS);
/** True when `value` is one of the canonical agent permission actions. */
export function isAgentPermissionAction(value: unknown): value is AgentPermissionAction {
  return typeof value === 'string' && AGENT_PERMISSION_ACTION_SET.has(value);
}

export const AGENT_VISIBILITY_MODES = ['subagent', 'primary', 'all'] as const;
export type AgentVisibilityMode = (typeof AGENT_VISIBILITY_MODES)[number];
export const agentVisibilityModeSchema = z.enum(AGENT_VISIBILITY_MODES);

export const PERMISSION_RESPONSES = ['once', 'always', 'reject'] as const;
export type PermissionResponse = (typeof PERMISSION_RESPONSES)[number];
export const permissionResponseSchema = z.enum(PERMISSION_RESPONSES);

/**
 * Agent ids the Kilo CLI owns, plus the cloud mode aliases that resolve to them.
 * The wrapper build copies only `src/shared` and `wrapper`, so this list cannot
 * come from a workspace package; a parity test keeps it equal to
 * `RESERVED_AGENT_SLUGS` in `@kilocode/app-shared/agent-profile`.
 */
export const RESERVED_RUNTIME_AGENT_SLUGS = [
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

/** True when an agent id belongs to the CLI's own agents. */
export function isReservedRuntimeAgentSlug(slug: string): boolean {
  return RESERVED_RUNTIME_AGENT_SLUGS.some(reserved => reserved === slug);
}

export const RuntimeProfileLimits = {
  MAX_RUNTIME_INSTRUCTIONS: 50,
  MAX_RUNTIME_INSTRUCTION_NAME_LENGTH: 100,
  MAX_RUNTIME_INSTRUCTION_CONTENT: 100_000,
  MAX_RUNTIME_SKILLS: 50,
  MAX_RUNTIME_SKILL_MARKDOWN: 100_000,
  MAX_RUNTIME_SKILL_NAME_LENGTH: 100,
  MAX_RUNTIME_SKILL_COMPANION_FILES: 40,
  MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE: 100_000,
  MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL: 500_000,
  MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH: 200,
  MAX_RUNTIME_AGENTS: 20,
  MAX_RUNTIME_AGENT_SLUG_LENGTH: 50,
  MAX_RUNTIME_AGENT_NAME_LENGTH: 100,
  MAX_RUNTIME_AGENT_PROMPT: 50_000,
  MAX_RUNTIME_AGENT_DESCRIPTION: 2000,
  MAX_RUNTIME_AGENT_MODEL_LENGTH: 200,
  MAX_RUNTIME_AGENT_VARIANT_LENGTH: 50,
  MAX_RUNTIME_KILO_COMMANDS: 50,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: 100,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: 100_000,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: 2000,
  MAX_MODEL_CONTEXT_LIMITS: 50,
  MAX_MODEL_CONTEXT_LIMIT_MODEL_LENGTH: 200,
  MIN_MODEL_CONTEXT_TOKENS: 1_000,
  MAX_MODEL_CONTEXT_TOKENS: 10_000_000,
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

/** Profile rules share the legacy rules directory with the reserved built-in file. */
export const RuntimeInstructionSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(RuntimeProfileLimits.MAX_RUNTIME_INSTRUCTION_NAME_LENGTH)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Instruction name must be a lowercase slug')
    .refine(name => name !== CLOUD_AGENT_RULES_INSTRUCTION_NAME, {
      message:
        'Instruction name conflicts with the Cloud-Agent-owned rules file; choose another name',
    }),
  content: z.string().min(1).max(RuntimeProfileLimits.MAX_RUNTIME_INSTRUCTION_CONTENT),
});

export const RuntimeInstructionsSchema = z
  .array(RuntimeInstructionSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_INSTRUCTIONS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_INSTRUCTIONS} runtime instructions allowed`
  );

export type RuntimeInstructionInput = z.infer<typeof RuntimeInstructionSchema>;

const SKILL_FILE_PATH_PATTERN = /^[a-zA-Z0-9._\-/]+$/;

/** Shared by schema validation and the writer that keeps only accepted paths. */
export function isSafeSkillFilePath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH &&
    SKILL_FILE_PATH_PATTERN.test(path) &&
    path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..') &&
    !path.includes('..') &&
    path.toLowerCase() !== 'skill.md'
  );
}

export type AcceptedRuntimeSkillFiles = {
  accepted: Record<string, string>;
  rejected: Array<{ path: string; reason: 'path' | 'duplicate' }>;
};

/** Split a companion-file map into the entries the writer keeps and why the rest are dropped. */
export function acceptedRuntimeSkillFiles(
  files: Record<string, string>
): AcceptedRuntimeSkillFiles {
  const accepted: Array<[string, string]> = [];
  const rejected: AcceptedRuntimeSkillFiles['rejected'] = [];
  const seen = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    if (!isSafeSkillFilePath(path)) {
      rejected.push({ path, reason: 'path' });
      continue;
    }
    const folded = path.toLowerCase();
    if (seen.has(folded)) {
      rejected.push({ path, reason: 'duplicate' });
      continue;
    }
    seen.add(folded);
    accepted.push([path, content]);
  }
  return { accepted: Object.fromEntries(accepted), rejected };
}

/** Validate a map of companion files bundled with a skill. */
const RuntimeSkillFilesSchema = z
  .record(
    z.string().min(1).max(RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_PATH_LENGTH),
    z.string().max(RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_FILE_SIZE)
  )
  .refine(
    files => Object.keys(files).length <= RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_FILES,
    `A skill may have at most ${RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_FILES} companion files`
  )
  .superRefine((files, ctx) => {
    const { accepted, rejected } = acceptedRuntimeSkillFiles(files);
    const first = rejected[0];
    if (first) {
      ctx.addIssue({
        code: 'custom',
        message:
          first.reason === 'path'
            ? `Skill file path rejected: ${first.path}`
            : `Skill file path duplicates another companion file: ${first.path}`,
      });
      return;
    }
    let total = 0;
    for (const content of Object.values(accepted)) {
      total += content.length;
    }
    if (total > RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL) {
      ctx.addIssue({
        code: 'custom',
        message: `Skill companion files total ${total} characters, over the limit of ${RuntimeProfileLimits.MAX_RUNTIME_SKILL_COMPANION_FILES_TOTAL} characters`,
      });
    }
  });

const RuntimeSkillNameSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_SKILL_NAME_LENGTH)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'Skill name must be a slug');

export const RuntimeSkillSchema = z.union([
  z.object({
    name: RuntimeSkillNameSchema,
    rawMarkdown: z.string().min(1).max(RuntimeProfileLimits.MAX_RUNTIME_SKILL_MARKDOWN),
    files: RuntimeSkillFilesSchema.optional(),
    source: z.never().optional(),
  }),
  z.strictObject({
    name: RuntimeSkillNameSchema,
    source: z
      .string()
      .max(140)
      .regex(
        /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9._][a-z0-9._-]{0,99}$/,
        'Skill source must be a GitHub owner/repo'
      )
      .refine(source => !source.includes('..') && !source.endsWith('/.')),
  }),
]);

export const RuntimeSkillsSchema = z
  .array(RuntimeSkillSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_SKILLS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_SKILLS} runtime skills allowed`
  );

/** Keep only the companion files the current path rule accepts, whatever the stored shape. */
export function projectStoredRuntimeSkills(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const skills: unknown[] = value;
  let changed = false;
  const projected = skills.map(skill => {
    if (typeof skill !== 'object' || skill === null || !('files' in skill)) return skill;
    const files = skill.files;
    if (typeof files !== 'object' || files === null || Array.isArray(files)) return skill;
    const companions: Array<[string, string]> = [];
    let filesChanged = false;
    for (const [path, content] of Object.entries(files as Record<string, unknown>)) {
      if (typeof content === 'string') {
        companions.push([path, content]);
      } else {
        filesChanged = true;
      }
    }
    const accepted = acceptedRuntimeSkillFiles(Object.fromEntries(companions));
    if (accepted.rejected.length > 0) filesChanged = true;
    if (!filesChanged) return skill;
    changed = true;
    return { ...skill, files: accepted.accepted };
  });
  return changed ? projected : skills;
}

/** Drop stored runtime agents whose slug the CLI owns, whatever the stored shape. */
export function projectStoredRuntimeAgents(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const agents: unknown[] = value;
  const projected = agents.filter(agent => {
    if (typeof agent !== 'object' || agent === null) return true;
    if (!('slug' in agent)) return true;
    const slug = agent.slug;
    return typeof slug !== 'string' || !isReservedRuntimeAgentSlug(slug);
  });
  return projected.length === agents.length ? agents : projected;
}

/**
 * Route spec read back from storage: its runtime skills keep the entries the
 * current path rule accepts and its runtime agents keep the entries whose slug
 * the CLI leaves to the profile, so a spec written under an earlier rule still
 * loads. A spec that arrives on the wire is parsed with
 * `controlPlaneRouteSpecSchema` and stays strict.
 */
export function projectStoredRouteSpec(spec: unknown): unknown {
  if (typeof spec !== 'object' || spec === null) return spec;
  if (!('runtimeSkills' in spec) && !('runtimeAgents' in spec)) return spec;
  let projected = spec;
  if ('runtimeSkills' in projected) {
    const runtimeSkills = projectStoredRuntimeSkills(projected.runtimeSkills);
    if (runtimeSkills !== projected.runtimeSkills) {
      projected = { ...projected, runtimeSkills };
    }
  }
  if ('runtimeAgents' in projected) {
    const runtimeAgents = projectStoredRuntimeAgents(projected.runtimeAgents);
    if (runtimeAgents !== projected.runtimeAgents) {
      projected = { ...projected, runtimeAgents };
    }
  }
  return projected;
}

function parseStoredFirst<T extends z.ZodType>(
  schema: T,
  project: (value: unknown) => unknown
): z.ZodType<z.output<T>> {
  return z
    .unknown()
    .optional()
    .transform((value, ctx) => {
      const strict = schema.safeParse(value);
      if (strict.success) return strict.data;
      const projected = schema.safeParse(project(value));
      if (projected.success) return projected.data;
      for (const issue of projected.error.issues) {
        ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
      }
      return z.NEVER;
    });
}

/**
 * Runtime skills read back from storage. A bundle written under an earlier path
 * rule keeps the companion files the current rule accepts, so a stored session
 * or registration parses with the rest of its configuration. Anything a caller
 * supplies is validated with `RuntimeSkillsSchema` instead.
 */
export const PersistedRuntimeSkillsSchema = parseStoredFirst(
  RuntimeSkillsSchema,
  projectStoredRuntimeSkills
).optional();

export type RuntimeSkillInput = z.infer<typeof RuntimeSkillSchema>;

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
  if (rule === null || isAgentPermissionAction(rule)) return null;
  if (!isPlainJsonObject(rule)) {
    return 'Permission rules must be an action, null, or a pattern map';
  }
  const keys = Object.keys(rule);
  if (keys.length > RuntimeProfileLimits.MAX_PERMISSION_PATTERN_ENTRIES) {
    return `Permission rules may contain at most ${RuntimeProfileLimits.MAX_PERMISSION_PATTERN_ENTRIES} patterns`;
  }
  if (keys.some(key => key.length > RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH)) {
    return `Permission keys may be at most ${RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH} characters`;
  }
  for (const key of keys) {
    const action = rule[key];
    if (action !== null && !isAgentPermissionAction(action)) {
      return 'Permission rule values must be an action or null';
    }
  }
  if (serializedJsonByteLength(rule) > RuntimeProfileLimits.MAX_PERMISSION_RULE_JSON_BYTES) {
    return `Permission rules must serialize to at most ${RuntimeProfileLimits.MAX_PERMISSION_RULE_JSON_BYTES} bytes`;
  }
  return null;
}

function permissionConfigIssues(permission: Record<string, unknown>, ctx: z.RefinementCtx): void {
  const keys = Object.keys(permission);
  if (keys.length > RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config may contain at most ${RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES} tools`,
    });
    return;
  }
  if (keys.some(key => key.length > RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH)) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission keys may be at most ${RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH} characters`,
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
  if (
    serializedJsonByteLength(permission) > RuntimeProfileLimits.MAX_PERMISSION_CONFIG_JSON_BYTES
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `Permission config must serialize to at most ${RuntimeProfileLimits.MAX_PERMISSION_CONFIG_JSON_BYTES} bytes`,
    });
  }
}

// Flat permissive shape — the runtime tolerates any shape the CLI accepts
// (bare action string, per-tool map with per-pattern maps, null sentinels).
// Validation bounds match the profile storage contract without importing it,
// since the isolated wrapper build copies only `src/shared`.
const PermissionConfigSchema = z.union([
  agentPermissionActionSchema,
  z.record(z.string(), z.unknown()).superRefine(permissionConfigIssues),
]);

const StoredPermissionConfigSchema = z.union([
  agentPermissionActionSchema,
  z.record(z.string(), z.unknown()),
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
  if (topLevelKeys.length > RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS) {
    return `Agent options may contain at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS} top-level keys`;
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
    if (nodes > RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES) {
      return `Agent options may contain at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
    }

    const { value, depth } = entry;
    if (value === null) {
      bytes += 4;
    } else if (typeof value === 'string') {
      if (value.length + 2 > RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES - bytes) {
        return `Agent options must serialize to at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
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
      if (depth >= RuntimeProfileLimits.MAX_AGENT_OPTIONS_NESTING_DEPTH) {
        return `Agent options may not nest deeper than ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_NESTING_DEPTH} levels`;
      }

      if (Array.isArray(value)) {
        if (nodes + queued + value.length > RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, value.length - 1);
        if (bytes + value.length > RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        const items: readonly unknown[] = value;
        for (let index = items.length - 1; index >= 0; index -= 1) {
          stack.push({ kind: 'value', value: items[index], depth: depth + 1 });
        }
        queued += value.length;
      } else if (isPlainJsonObject(value)) {
        const keys = Object.keys(value);
        if (nodes + queued + keys.length > RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES) {
          return `Agent options may contain at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES} values`;
        }
        bytes += 2 + Math.max(0, keys.length - 1);
        if (bytes > RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES) {
          return `Agent options must serialize to at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
        }
        for (const key of keys.reverse()) {
          if (key.length > RuntimeProfileLimits.MAX_AGENT_OPTIONS_KEY_LENGTH) {
            return `Agent option keys may be at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_KEY_LENGTH} characters`;
          }
          bytes += serializedJsonByteLength(key) + 1;
          if (bytes > RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES) {
            return `Agent options must serialize to at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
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

    if (bytes > RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES) {
      return `Agent options must serialize to at most ${RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES} bytes`;
    }
  }

  return null;
}

const RuntimeAgentOptionsSchema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  const message = validateAgentOptions(value);
  if (message !== null) {
    ctx.addIssue({ code: 'custom', message });
  }
});

/**
 * Runtime agent schema. Each entry is materialized into
 * `KILO_CONFIG_CONTENT.agent.<slug>` at session preparation time. Mirrors the
 * CLI's AgentConfig shape so we pass through verbatim.
 *
 * A runtime agent slug uses an id of its own. The CLI's own agent ids
 * (`build`, `plan`, `general`, `explore`, `compaction`, `title`, `summary`) and
 * the cloud mode aliases that resolve to them (`code`, `debug`, `orchestrator`,
 * `ask`, `architect`, `custom`) stay reserved, for an inline runtime agent and
 * for a stored one alike. The web-side profile service applies the same rule
 * when persisting agents.
 */
const RuntimeAgentSlugSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Agent slug must start with a letter')
  .refine(slug => !isReservedRuntimeAgentSlug(slug), {
    message: 'Slug conflicts with a built-in agent; choose a different slug',
  });

const RuntimeAgentNameSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_NAME_LENGTH);

const RuntimeAgentConfigBaseShape = {
  prompt: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PROMPT).optional(),
  description: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_DESCRIPTION).optional(),
  mode: agentVisibilityModeSchema.optional(),
  model: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_MODEL_LENGTH).nullable().optional(),
  variant: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_VARIANT_LENGTH).optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  steps: z.number().int().positive().optional(),
  hidden: z.boolean().optional(),
  disable: z.boolean().optional(),
  color: z.string().max(50).optional(),
};

// Variant keys are model-specific, so a `variant` without a `model`
// has no anchor — mirror the web-side AgentConfigSchema invariant.
const RuntimeAgentConfigSchema = z
  .object({
    ...RuntimeAgentConfigBaseShape,
    permission: PermissionConfigSchema.optional(),
    options: RuntimeAgentOptionsSchema.optional(),
  })
  .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

export const RuntimeAgentSchema = z.object({
  slug: RuntimeAgentSlugSchema,
  name: RuntimeAgentNameSchema,
  config: RuntimeAgentConfigSchema,
});

const StoredRuntimeAgentConfigSchema = z
  .object({
    ...RuntimeAgentConfigBaseShape,
    permission: StoredPermissionConfigSchema.optional(),
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(c => !c.variant || (typeof c.model === 'string' && c.model.length > 0), {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

const StoredRuntimeAgentSchema = z.object({
  slug: RuntimeAgentSlugSchema,
  name: RuntimeAgentNameSchema,
  config: StoredRuntimeAgentConfigSchema,
});

export const RuntimeAgentsSchema = z
  .array(RuntimeAgentSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_AGENTS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_AGENTS} runtime agents allowed`
  );

/**
 * Tolerant runtime agent list for stored sessions and server-composed route
 * specs, where permission maps narrowed against a session command guard can
 * exceed the user-profile write bounds. Entries still keep the strict slug and
 * scalar field checks. Anything a caller supplies is validated with
 * `RuntimeAgentsSchema` instead.
 */
export const StoredRuntimeAgentsSchema = z
  .array(StoredRuntimeAgentSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_AGENTS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_AGENTS} runtime agents allowed`
  )
  .optional();

/**
 * Runtime agents read back from storage. A bundle written under an earlier
 * slug rule keeps loading: entries whose slug the CLI owns are dropped, so a
 * stored session or registration parses with the rest of its configuration.
 */
export const PersistedRuntimeAgentsSchema = parseStoredFirst(
  StoredRuntimeAgentsSchema,
  projectStoredRuntimeAgents
).optional();

export type RuntimeAgentInput = z.infer<typeof RuntimeAgentSchema>;

/**
 * Built-in CLI agents whose model or visibility a Cloud Agent user may tune.
 * Keep this list in sync with `CLOUD_AGENT_BUILTIN_AGENTS` in
 * `@kilocode/cloud-agent-profile`; a parity test asserts they match.
 */
export const RUNTIME_BUILTIN_AGENT_SLUGS = [
  'code',
  'plan',
  'debug',
  'orchestrator',
  'ask',
  'explore',
  'compaction',
] as const;

/** Agents whose visibility the user may turn off. `code` is the session default. */
export const RUNTIME_DISABLEABLE_BUILTIN_AGENT_SLUGS = [
  'plan',
  'debug',
  'orchestrator',
  'ask',
] as const;

const RuntimeBuiltinAgentOverrideSchema = z
  .strictObject({
    model: z
      .string()
      .trim()
      .min(1)
      .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_MODEL_LENGTH)
      .nullable()
      .optional(),
    variant: z
      .string()
      .trim()
      .min(1)
      .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_VARIANT_LENGTH)
      .optional(),
    disable: z.boolean().optional(),
  })
  .refine(override => !override.variant || typeof override.model === 'string', {
    message: 'variant requires a model — variants are model-specific',
    path: ['variant'],
  });

/**
 * User-scoped overrides for CLI built-in agents. Unlike `runtimeAgents`, these
 * entries target existing agents and may be disabled rather than replacing
 * their prompt. Materialized into `KILO_CONFIG_CONTENT.agent.<slug>` beside
 * custom runtime agents.
 */
export const RuntimeBuiltinAgentsSchema = z
  .partialRecord(z.enum(RUNTIME_BUILTIN_AGENT_SLUGS), RuntimeBuiltinAgentOverrideSchema)
  .superRefine((agents, ctx) => {
    for (const [slug, override] of Object.entries(agents)) {
      if (
        override.disable === true &&
        !RUNTIME_DISABLEABLE_BUILTIN_AGENT_SLUGS.includes(
          slug as (typeof RUNTIME_DISABLEABLE_BUILTIN_AGENT_SLUGS)[number]
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: [slug, 'disable'],
          message: 'This built-in agent cannot be disabled',
        });
      }
    }
  });
export type RuntimeBuiltinAgents = z.infer<typeof RuntimeBuiltinAgentsSchema>;

/**
 * User-scoped per-model context-window caps, keyed by gateway model id without
 * the `kilo/` prefix. Materialized into `KILO_CONFIG_CONTENT.provider.kilo.models`
 * at session preparation time. Keep the bounds in sync with
 * `ModelContextLimitsSchema` in `@kilocode/cloud-agent-profile`; a parity test
 * asserts they match.
 */
export const RuntimeModelContextLimitsSchema = z
  .record(
    z.string().min(1).max(RuntimeProfileLimits.MAX_MODEL_CONTEXT_LIMIT_MODEL_LENGTH),
    z
      .number()
      .int()
      .min(RuntimeProfileLimits.MIN_MODEL_CONTEXT_TOKENS)
      .max(RuntimeProfileLimits.MAX_MODEL_CONTEXT_TOKENS)
  )
  .refine(
    limits => Object.keys(limits).length <= RuntimeProfileLimits.MAX_MODEL_CONTEXT_LIMITS,
    `Maximum ${RuntimeProfileLimits.MAX_MODEL_CONTEXT_LIMITS} model context limits allowed`
  );
export type RuntimeModelContextLimits = z.infer<typeof RuntimeModelContextLimitsSchema>;

export const RuntimeKiloCommandSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(RuntimeProfileLimits.MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH)
    .regex(/^[a-z][a-z0-9-]*$/, 'Command name must start with a letter and be a slug'),
  template: z.string().min(1).max(RuntimeProfileLimits.MAX_RUNTIME_KILO_COMMAND_TEMPLATE),
  description: z
    .string()
    .max(RuntimeProfileLimits.MAX_RUNTIME_KILO_COMMAND_DESCRIPTION)
    .nullable()
    .optional(),
  agent: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH).nullable().optional(),
  model: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_MODEL_LENGTH).nullable().optional(),
  subtask: z.boolean().optional(),
});

export const RuntimeKiloCommandsSchema = z
  .array(RuntimeKiloCommandSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_KILO_COMMANDS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_KILO_COMMANDS} runtime kilo commands allowed`
  );

export type RuntimeKiloCommandInput = z.infer<typeof RuntimeKiloCommandSchema>;
