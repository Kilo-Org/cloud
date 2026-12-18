import * as z from 'zod';
import { BUILTIN_AGENT_SLUGS } from '../contracts/agents';
import { overLimitMessage, overTotalMessage } from '../contracts/limit-copy';
import { skillCompanionFileIssues } from '../contracts/skill-companion-files';

/**
 * Field constraints for the session (runtime) delivery contract, mirrored from
 * `services/cloud-agent-next/src/persistence/schemas.ts`. The web package must
 * not import that service (it pulls drizzle/trpc), so this module mirrors the
 * runtime shapes and a parity test in the service asserts behavioural
 * equivalence. Import validation must satisfy the intersection of these
 * constraints and the profile storage validators.
 *
 * Cap relationships with the storage contract: the runtime command name cap
 * (100) is looser than the profile cap (50); the kilo command `agent` (50) and
 * `model` (200) caps are the same in both contracts.
 */
export const RUNTIME_LIMITS = {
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
  MAX_RUNTIME_AGENT_DESCRIPTION: 2_000,
  MAX_RUNTIME_AGENT_MODEL_LENGTH: 200,
  MAX_RUNTIME_AGENT_PERMISSION_TOOLS: 128,
  MAX_RUNTIME_AGENT_PERMISSION_TOOL_KEY_LENGTH: 100,
  MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_PER_TOOL: 256,
  MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_TOTAL: 512,
  MAX_RUNTIME_AGENT_PERMISSION_PATTERN_KEY_LENGTH: 500,
  MAX_RUNTIME_AGENT_OPTIONS_KEYS: 100,
  MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH: 100,
  MAX_RUNTIME_AGENT_OPTIONS_DEPTH: 8,
  MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES: 16_384,
  MAX_RUNTIME_KILO_COMMANDS: 50,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: 100,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: 100_000,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: 2_000,
} as const;

/** Built-in mode slugs recognized by the CLI; the same reserved set as the profile contract. */
export const RUNTIME_BUILTIN_AGENT_SLUGS = new Set<string>(BUILTIN_AGENT_SLUGS);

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

const RUNTIME_PERMISSION_ACTIONS = new Set(['allow', 'ask', 'deny']);

function isRuntimePermissionAction(value: unknown): value is 'allow' | 'ask' | 'deny' {
  return typeof value === 'string' && RUNTIME_PERMISSION_ACTIONS.has(value);
}

function isPermissionRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPermissionConfig(value: unknown): boolean {
  if (isRuntimePermissionAction(value)) return true;
  if (!isPermissionRecord(value)) return false;
  const tools = Object.keys(value);
  if (tools.length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PERMISSION_TOOLS) return false;
  let totalPatterns = 0;
  for (const tool of tools) {
    if (tool.length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PERMISSION_TOOL_KEY_LENGTH) return false;
    const toolValue = value[tool];
    if (toolValue === null || isRuntimePermissionAction(toolValue)) continue;
    if (!isPermissionRecord(toolValue)) return false;
    const patterns = Object.keys(toolValue);
    if (patterns.length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_PER_TOOL) {
      return false;
    }
    totalPatterns += patterns.length;
    if (totalPatterns > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_TOTAL) return false;
    for (const pattern of patterns) {
      if (pattern.length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PERMISSION_PATTERN_KEY_LENGTH) {
        return false;
      }
      const action = toolValue[pattern];
      if (action !== null && !isRuntimePermissionAction(action)) return false;
    }
  }
  return true;
}

const PermissionConfigContractSchema = z.custom<
  'allow' | 'ask' | 'deny' | Record<string, unknown>
>(isValidPermissionConfig, 'Invalid runtime agent permission configuration');

type BoundedJsonState = { bytes: number; seen: WeakSet<object> };

function addJsonBytes(state: BoundedJsonState, amount: number): boolean {
  if (state.bytes + amount > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES) return false;
  state.bytes += amount;
  return true;
}

function addJsonStringBytes(value: string, state: BoundedJsonState): boolean {
  if (!addJsonBytes(state, 2)) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    let cost: number;
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x0c ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x09
    ) {
      cost = 2;
    } else if (code < 0x20) {
      cost = 6;
    } else if (code < 0x80) {
      cost = 1;
    } else if (code < 0x800) {
      cost = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cost = 4;
        index += 1;
      } else {
        cost = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      cost = 6;
    } else {
      cost = 3;
    }
    if (!addJsonBytes(state, cost)) return false;
  }
  return true;
}

function walkBoundedJson(value: unknown, depth: number, state: BoundedJsonState): boolean {
  if (depth > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_OPTIONS_DEPTH) return false;
  if (value === null) return addJsonBytes(state, 4);
  if (typeof value === 'string') return addJsonStringBytes(value, state);
  if (typeof value === 'boolean') return addJsonBytes(state, value ? 4 : 5);
  if (typeof value === 'number') return addJsonBytes(state, String(value).length);
  if (typeof value !== 'object') return false;
  if (state.seen.has(value)) return false;
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (!addJsonBytes(state, 2)) return false;
      for (let index = 0; index < value.length; index++) {
        if (index > 0 && !addJsonBytes(state, 1)) return false;
        if (!walkBoundedJson(value[index], depth + 1, state)) return false;
      }
      return true;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if (!addJsonBytes(state, 2)) return false;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (key.length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH) return false;
      if (index > 0 && !addJsonBytes(state, 1)) return false;
      if (!addJsonStringBytes(key, state)) return false;
      if (!addJsonBytes(state, 1)) return false;
      if (!walkBoundedJson(record[key], depth + 1, state)) return false;
    }
    return true;
  } finally {
    state.seen.delete(value);
  }
}

function isValidRuntimeAgentOptions(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.keys(value).length > RUNTIME_LIMITS.MAX_RUNTIME_AGENT_OPTIONS_KEYS) return false;
  return walkBoundedJson(value, 0, { bytes: 0, seen: new WeakSet<object>() });
}

const RuntimeAgentOptionsContractSchema = z.custom<Record<string, unknown>>(
  isValidRuntimeAgentOptions,
  'Invalid runtime agent options'
);

/**
 * Every agent config field the runtime contract accepts. The schema below is
 * built from this map, and the import derives its allowed field sets from the
 * same keys, so a field added here is a field the import can carry.
 */
const RUNTIME_AGENT_CONFIG_SHAPE = {
  prompt: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_PROMPT).optional(),
  description: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_DESCRIPTION).optional(),
  mode: z.enum(['subagent', 'primary', 'all']).optional(),
  model: z.string().max(RUNTIME_LIMITS.MAX_RUNTIME_AGENT_MODEL_LENGTH).nullable().optional(),
  variant: z.string().max(50).optional(),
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
    .regex(/^[a-z][a-z0-9-]*$/, 'Agent slug must start with a letter')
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
    .regex(/^[a-z][a-z0-9-]*$/, 'Command name must start with a letter and be a slug'),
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
