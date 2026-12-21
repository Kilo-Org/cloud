import * as z from 'zod';
import {
  agentOptionsLimitError,
  MAX_AGENT_OPTIONS_DEPTH,
  MAX_AGENT_OPTIONS_JSON_BYTES,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_TOTAL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_PERMISSION_JSON_BYTES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_PATTERNS,
  MAX_PERMISSION_TOOLS,
  BoundedPermissionConfigSchema,
} from '@kilocode/db/schema-types';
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
  MAX_RUNTIME_AGENT_PERMISSION_TOOLS: MAX_PERMISSION_TOOLS,
  MAX_RUNTIME_AGENT_PERMISSION_PATTERNS: MAX_PERMISSION_PATTERNS,
  MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH: MAX_PERMISSION_KEY_LENGTH,
  MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES: MAX_PERMISSION_JSON_BYTES,
  MAX_RUNTIME_AGENT_OPTIONS_DEPTH: MAX_AGENT_OPTIONS_DEPTH,
  MAX_RUNTIME_AGENT_OPTIONS_TOTAL_KEYS: MAX_AGENT_OPTIONS_TOTAL_KEYS,
  MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES: MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH: MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES: MAX_AGENT_OPTIONS_JSON_BYTES,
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
  permission: BoundedPermissionConfigSchema.optional(),
  options: z.record(z.string(), z.unknown()).optional(),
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
  config: z.object(RUNTIME_AGENT_CONFIG_SHAPE).superRefine((config, ctx) => {
    if (config.variant && !(typeof config.model === 'string' && config.model.length > 0)) {
      ctx.addIssue({
        code: 'custom',
        message: 'variant requires a model — variants are model-specific',
        path: ['variant'],
      });
    }
    if (config.options !== undefined) {
      const optionsError = agentOptionsLimitError(config.options);
      if (optionsError !== null) {
        ctx.addIssue({ code: 'custom', message: optionsError, path: ['options'] });
      }
    }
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
