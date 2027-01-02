import {
  agentPermissionActionSchema,
  agentVisibilityModeSchema,
} from '@kilocode/app-shared/cloud-agent';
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
  MAX_RUNTIME_KILO_COMMANDS: 50,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH: 100,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: 100_000,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: 2_000,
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

const PermissionActionContractSchema = agentPermissionActionSchema;

/**
 * UTF-8 byte length of `JSON.stringify(value)` for a string, including its
 * surrounding quotes, without allocating the serialized string or its encoded
 * bytes. Matches JSON.stringify's escaping of control characters, quotes,
 * backslashes, and lone surrogates.
 */
function jsonStringUtf8ByteLength(value: string): number {
  let bytes = 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : -1;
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
  }
  return bytes;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

type PermissionRuleValidation = {
  issue: string | null;
  byteLength: number;
};

function validatePermissionRule(rule: unknown): PermissionRuleValidation {
  if (rule === null) return { issue: null, byteLength: 4 };
  if (agentPermissionActionSchema.safeParse(rule).success) {
    return { issue: null, byteLength: jsonStringUtf8ByteLength(rule as string) };
  }
  if (!isPlainJsonObject(rule)) {
    return {
      issue: 'Permission rules must be an action, null, or a pattern map',
      byteLength: 0,
    };
  }
  const keys = Object.keys(rule);
  if (keys.length > RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES) {
    return {
      issue: `Permission rules may contain at most ${RUNTIME_LIMITS.MAX_PERMISSION_PATTERN_ENTRIES} patterns`,
      byteLength: 0,
    };
  }
  if (keys.some(key => key.length > RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH)) {
    return {
      issue: `Permission keys may be at most ${RUNTIME_LIMITS.MAX_PERMISSION_KEY_LENGTH} characters`,
      byteLength: 0,
    };
  }
  let byteLength = 2 + Math.max(0, keys.length - 1);
  for (const key of keys) {
    const action = rule[key];
    if (action !== null && !agentPermissionActionSchema.safeParse(action).success) {
      return { issue: 'Permission rule values must be an action or null', byteLength: 0 };
    }
    byteLength +=
      jsonStringUtf8ByteLength(key) +
      1 +
      (action === null ? 4 : jsonStringUtf8ByteLength(action as string));
  }
  if (byteLength > RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES) {
    return {
      issue: `Permission rules must serialize to at most ${RUNTIME_LIMITS.MAX_PERMISSION_RULE_JSON_BYTES} bytes`,
      byteLength: 0,
    };
  }
  return { issue: null, byteLength };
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
  let byteLength = 2 + Math.max(0, keys.length - 1);
  for (const key of keys) {
    const rule = validatePermissionRule(permission[key]);
    if (rule.issue !== null) {
      ctx.addIssue({ code: 'custom', path: [key], message: rule.issue });
      return;
    }
    byteLength += jsonStringUtf8ByteLength(key) + 1 + rule.byteLength;
  }
  if (byteLength > RUNTIME_LIMITS.MAX_PERMISSION_CONFIG_JSON_BYTES) {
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
      bytes += jsonStringUtf8ByteLength(value);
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
        for (let index = keys.length - 1; index >= 0; index -= 1) {
          const key = keys[index] ?? '';
          if (key.length > RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH) {
            return `Agent option keys may be at most ${RUNTIME_LIMITS.MAX_AGENT_OPTIONS_KEY_LENGTH} characters`;
          }
          bytes += jsonStringUtf8ByteLength(key) + 1;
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
