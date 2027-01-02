import {
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_MODEL_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_OPTIONS_JSON_BYTES,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_NESTING_DEPTH,
  MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_AGENT_PROMPT_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PERMISSION_CONFIG_JSON_BYTES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_PATTERN_ENTRIES,
  MAX_PERMISSION_RULE_JSON_BYTES,
  MAX_PERMISSION_TOOL_ENTRIES,
  MAX_PROFILE_AGENTS,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_SKILLS,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH,
  MAX_SKILL_COMPANION_FILES,
  MAX_SKILL_COMPANION_FILES_TOTAL,
  MAX_SKILL_COMPANION_FILE_SIZE,
  MAX_SKILL_COMPANION_PATH_LENGTH,
  MAX_SKILL_MARKDOWN_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  permissionConfigIssues,
  validateAgentOptions,
} from '@kilocode/app-shared/agent-profile';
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
  MAX_RUNTIME_AGENT_PROMPT: MAX_AGENT_PROMPT_LENGTH,
  MAX_RUNTIME_AGENT_DESCRIPTION: MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_RUNTIME_AGENT_MODEL_LENGTH: MAX_AGENT_MODEL_LENGTH,
  MAX_RUNTIME_KILO_COMMANDS: MAX_PROFILE_KILO_COMMANDS,
  MAX_RUNTIME_KILO_COMMAND_NAME_LENGTH,
  MAX_RUNTIME_KILO_COMMAND_TEMPLATE: MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_RUNTIME_KILO_COMMAND_DESCRIPTION: MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_PERMISSION_TOOL_ENTRIES,
  MAX_PERMISSION_PATTERN_ENTRIES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_RULE_JSON_BYTES,
  MAX_PERMISSION_CONFIG_JSON_BYTES,
  MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_NESTING_DEPTH,
  MAX_AGENT_OPTIONS_JSON_BYTES,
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

const PermissionConfigContractSchema = z.union([
  PermissionActionContractSchema,
  z.record(z.string(), z.unknown()).superRefine(permissionConfigIssues),
]);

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
