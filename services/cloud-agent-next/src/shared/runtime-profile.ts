import * as z from 'zod';
import { CLOUD_AGENT_RULES_INSTRUCTION_NAME } from './cloud-agent-rules';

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
  MAX_RUNTIME_AGENT_PERMISSION_TOOLS: 64,
  MAX_RUNTIME_AGENT_PERMISSION_PATTERNS: 256,
  MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH: 256,
  MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES: 64 * 1024,
  MAX_RUNTIME_AGENT_OPTIONS_DEPTH: 32,
  MAX_RUNTIME_AGENT_OPTIONS_TOTAL_KEYS: 2000,
  MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES: 5000,
  MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH: 256,
  MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES: 128 * 1024,
  MAX_RUNTIME_KILO_COMMANDS: 50,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: 100,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: 100_000,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: 2000,
  MAX_MODEL_CONTEXT_LIMITS: 50,
  MAX_MODEL_CONTEXT_LIMIT_MODEL_LENGTH: 200,
  MIN_MODEL_CONTEXT_TOKENS: 1_000,
  MAX_MODEL_CONTEXT_TOKENS: 10_000_000,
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
  return skills.map(skill => {
    if (typeof skill !== 'object' || skill === null || !('files' in skill)) return skill;
    const files = skill.files;
    if (typeof files !== 'object' || files === null || Array.isArray(files)) return skill;
    const companions = Object.fromEntries(
      Object.entries(files as Record<string, unknown>).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string'
      )
    );
    return { ...skill, files: acceptedRuntimeSkillFiles(companions).accepted };
  });
}

/**
 * Drop stored runtime agents whose slug the CLI owns, whatever the stored shape,
 * and trim over-limit legacy maps in the config of the agents that remain.
 */
export function projectStoredRuntimeAgents(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const agents: unknown[] = value;
  const projected: unknown[] = [];
  for (const agent of agents) {
    if (typeof agent !== 'object' || agent === null || Array.isArray(agent)) {
      projected.push(agent);
      continue;
    }
    const record = agent as Record<string, unknown>;
    const slug = record.slug;
    if (typeof slug === 'string' && isReservedRuntimeAgentSlug(slug)) continue;
    if ('config' in record) {
      const config = record.config;
      const nextConfig = projectStoredRuntimeAgentConfig(config);
      projected.push(nextConfig === config ? agent : { ...record, config: nextConfig });
      continue;
    }
    projected.push(agent);
  }
  return projected;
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
  let projected = spec;
  if ('runtimeSkills' in projected) {
    projected = {
      ...projected,
      runtimeSkills: projectStoredRuntimeSkills(projected.runtimeSkills),
    };
  }
  if ('runtimeAgents' in projected) {
    projected = {
      ...projected,
      runtimeAgents: projectStoredRuntimeAgents(projected.runtimeAgents),
    };
  }
  return projected;
}

/**
 * Runtime skills read back from storage. A bundle written under an earlier path
 * rule keeps the companion files the current rule accepts, so a stored session
 * or registration parses with the rest of its configuration. Anything a caller
 * supplies is validated with `RuntimeSkillsSchema` instead.
 */
export const PersistedRuntimeSkillsSchema = z.preprocess(
  projectStoredRuntimeSkills,
  RuntimeSkillsSchema.optional()
);

export type RuntimeSkillInput = z.infer<typeof RuntimeSkillSchema>;

const AGENT_OPTIONS_SIZE_MESSAGE = `options must be at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES} bytes of JSON`;

function jsonEncodedStringByteLength(value: string, max: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes > max) return bytes;
  }
  return bytes;
}

function jsonPrimitiveByteLength(value: unknown, max: number): number {
  if (value === null) return 4;
  if (typeof value === 'string') return jsonEncodedStringByteLength(value, max);
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === 'bigint') return String(value).length;
  return 4;
}

/** Bounds `options` before anything serializes it, without recursive descent. */
function runtimeAgentOptionsLimitError(options: Record<string, unknown>): string | null {
  let nodes = 0;
  let totalKeys = 0;
  let bytes = 0;
  const stack: Array<{ value: unknown; depth: number }> = [{ value: options, depth: 0 }];
  while (stack.length > 0) {
    const { value, depth } = stack.pop()!;
    nodes += 1;
    if (nodes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES) {
      return `options may contain at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES} values`;
    }
    if (depth > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_DEPTH) {
      return `options may be nested at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_DEPTH} levels deep`;
    }
    if (Array.isArray(value)) {
      bytes += 2 + Math.max(0, value.length - 1);
      if (bytes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES) {
        return AGENT_OPTIONS_SIZE_MESSAGE;
      }
      for (let index = value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: value[index], depth: depth + 1 });
      }
      continue;
    }
    if (typeof value === 'object' && value !== null) {
      const object = value as Record<string, unknown>;
      const keys = Object.keys(object);
      totalKeys += keys.length;
      if (totalKeys > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_KEYS) {
        return `options may contain at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_KEYS} keys`;
      }
      bytes += 2 + Math.max(0, keys.length - 1);
      if (bytes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES) {
        return AGENT_OPTIONS_SIZE_MESSAGE;
      }
      for (let index = keys.length - 1; index >= 0; index -= 1) {
        const key = keys[index];
        if (key.length > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH) {
          return `options keys may be at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH} characters`;
        }
        const remaining = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES - bytes;
        bytes += jsonEncodedStringByteLength(key, remaining) + 1;
        if (bytes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES) {
          return AGENT_OPTIONS_SIZE_MESSAGE;
        }
        stack.push({ value: object[key], depth: depth + 1 });
      }
      continue;
    }
    const remaining = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES - bytes;
    bytes += jsonPrimitiveByteLength(value, remaining);
    if (bytes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES) {
      return AGENT_OPTIONS_SIZE_MESSAGE;
    }
  }
  return null;
}

function isPlainConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function permissionActionByteLength(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === 'string') {
    return jsonEncodedStringByteLength(
      value,
      RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES
    );
  }
  return jsonPrimitiveByteLength(
    value,
    RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES
  );
}

function projectStoredPermissionRule(rule: unknown): unknown {
  if (!isPlainConfigObject(rule)) return rule;
  const kept: Array<[string, unknown]> = [];
  let changed = false;
  for (const [pattern, action] of Object.entries(rule)) {
    if (kept.length >= RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS) {
      changed = true;
      break;
    }
    if (pattern.length > RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH) {
      changed = true;
      continue;
    }
    kept.push([pattern, action]);
  }
  return changed ? Object.fromEntries(kept) : rule;
}

function permissionRuleByteLength(rule: unknown): number {
  if (!isPlainConfigObject(rule)) return permissionActionByteLength(rule);
  let bytes = 2 + Math.max(0, Object.keys(rule).length - 1);
  for (const [pattern, action] of Object.entries(rule)) {
    bytes +=
      jsonEncodedStringByteLength(
        pattern,
        RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES
      ) +
      1 +
      permissionActionByteLength(action);
  }
  return bytes;
}

function projectStoredPermissionConfig(permission: unknown): unknown {
  if (!isPlainConfigObject(permission)) return permission;
  const kept: Array<[string, unknown]> = [];
  let bytes = 2;
  let changed = false;
  for (const [tool, rule] of Object.entries(permission)) {
    if (kept.length >= RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS) {
      changed = true;
      break;
    }
    if (tool.length > RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH) {
      changed = true;
      continue;
    }
    const projectedRule = projectStoredPermissionRule(rule);
    if (projectedRule !== rule) changed = true;
    const entryBytes =
      jsonEncodedStringByteLength(
        tool,
        RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES
      ) +
      1 +
      permissionRuleByteLength(projectedRule) +
      (kept.length > 0 ? 1 : 0);
    if (bytes + entryBytes > RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES) {
      changed = true;
      break;
    }
    bytes += entryBytes;
    kept.push([tool, projectedRule]);
  }
  return changed ? Object.fromEntries(kept) : permission;
}

function projectStoredRuntimeAgentConfig(value: unknown): unknown {
  if (!isPlainConfigObject(value)) return value;
  let projected = value;
  if ('permission' in value) {
    const permission = projectStoredPermissionConfig(value.permission);
    if (permission !== value.permission) {
      projected = { ...projected, permission };
    }
  }
  if (
    'options' in value &&
    isPlainConfigObject(value.options) &&
    runtimeAgentOptionsLimitError(value.options) !== null
  ) {
    const withoutOptions = { ...projected };
    delete withoutOptions.options;
    projected = withoutOptions;
  }
  return projected;
}

const PermissionActionSchema = z.enum(['allow', 'ask', 'deny']);
const PermissionActionOrNullSchema = z.union([PermissionActionSchema, z.null()]);
const PermissionPatternMapSchema = z
  .record(
    z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH),
    PermissionActionOrNullSchema
  )
  .refine(
    patterns =>
      Object.keys(patterns).length <= RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS,
    `Permission rule may contain at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS} patterns`
  );
const PermissionRuleSchema = z.union([PermissionActionOrNullSchema, PermissionPatternMapSchema]);
const PermissionConfigSchema = z.union([
  PermissionActionSchema,
  z
    .record(
      z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH),
      PermissionRuleSchema
    )
    .superRefine((permission, ctx) => {
      const toolKeys = Object.keys(permission);
      if (toolKeys.length > RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS) {
        ctx.addIssue({
          code: 'custom',
          message: `Permission config may contain at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS} tools`,
        });
        return;
      }
      const serialized = new TextEncoder().encode(JSON.stringify(permission)).byteLength;
      if (serialized > RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES) {
        ctx.addIssue({
          code: 'custom',
          message: `Permission config must be at most ${RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES} bytes of JSON`,
        });
      }
    }),
]);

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
export const RuntimeAgentSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
    .regex(/^[a-z][a-z0-9-]*$/, 'Agent slug must start with a letter')
    .refine(slug => !isReservedRuntimeAgentSlug(slug), {
      message: 'Slug conflicts with a built-in agent; choose a different slug',
    }),
  name: z.string().min(1).max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_NAME_LENGTH),
  config: z
    .object({
      prompt: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PROMPT).optional(),
      description: z.string().max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_DESCRIPTION).optional(),
      mode: z.enum(['subagent', 'primary', 'all']).optional(),
      model: z
        .string()
        .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_MODEL_LENGTH)
        .nullable()
        .optional(),
      variant: z.string().max(50).optional(),
      temperature: z.number().optional(),
      top_p: z.number().optional(),
      steps: z.number().int().positive().optional(),
      hidden: z.boolean().optional(),
      disable: z.boolean().optional(),
      color: z.string().max(50).optional(),
      permission: PermissionConfigSchema.optional(),
      options: z.record(z.string(), z.unknown()).optional(),
    })
    // Variant keys are model-specific, so a `variant` without a `model`
    // has no anchor — mirror the web-side AgentConfigSchema invariant.
    .superRefine((config, ctx) => {
      if (config.variant && !(typeof config.model === 'string' && config.model.length > 0)) {
        ctx.addIssue({
          code: 'custom',
          message: 'variant requires a model — variants are model-specific',
          path: ['variant'],
        });
      }
      if (config.options !== undefined) {
        const optionsError = runtimeAgentOptionsLimitError(config.options);
        if (optionsError !== null) {
          ctx.addIssue({ code: 'custom', message: optionsError, path: ['options'] });
        }
      }
    }),
});

export const RuntimeAgentsSchema = z
  .array(RuntimeAgentSchema)
  .max(
    RuntimeProfileLimits.MAX_RUNTIME_AGENTS,
    `Maximum ${RuntimeProfileLimits.MAX_RUNTIME_AGENTS} runtime agents allowed`
  );

/**
 * Runtime agents read back from storage. A bundle written under an earlier
 * slug rule keeps loading: entries whose slug the CLI owns are dropped, so a
 * stored session or registration parses with the rest of its configuration.
 * Anything a caller supplies is validated with `RuntimeAgentsSchema` instead.
 */
export const PersistedRuntimeAgentsSchema = z.preprocess(
  projectStoredRuntimeAgents,
  RuntimeAgentsSchema.optional()
);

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
    variant: z.string().trim().min(1).max(50).optional(),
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
