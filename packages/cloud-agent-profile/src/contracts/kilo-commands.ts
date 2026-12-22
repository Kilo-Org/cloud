import { MAX_PROFILE_KILO_COMMANDS } from '@kilocode/app-shared/agent-profile';
import * as z from 'zod';
import { overLimitMessage } from './limit-copy';
import { MAX_AGENT_SLUG_LENGTH } from './agents';
import { MAX_BUILTIN_AGENT_MODEL_LENGTH } from '../builtin-agents';

export { MAX_PROFILE_KILO_COMMANDS };
export const MAX_KILO_COMMAND_NAME_LENGTH = 50;
export const MAX_KILO_COMMAND_TEMPLATE_LENGTH = 100_000;
export const MAX_KILO_COMMAND_DESCRIPTION_LENGTH = 2000;
/** The longest agent identifier a command may name: a profile agent slug or a built-in slug. */
export const MAX_KILO_COMMAND_AGENT_LENGTH = MAX_AGENT_SLUG_LENGTH;
/** The longest model identifier a command may name, matching the builtin agent override. */
export const MAX_KILO_COMMAND_MODEL_LENGTH = MAX_BUILTIN_AGENT_MODEL_LENGTH;

export const BUILTIN_COMMAND_NAMES = new Set([
  'init',
  'review',
  'local-review',
  'local-review-uncommitted',
]);

/**
 * Ids a client may send to reorder a profile's commands: a command list can
 * never hold more than the profile bound, and repeating an id makes the
 * requested position ambiguous.
 */
export const kiloCommandReorderIdsSchema = z
  .array(z.uuid())
  .max(MAX_PROFILE_KILO_COMMANDS)
  .refine(ids => new Set(ids).size === ids.length, {
    message: 'Command IDs must be unique',
  });

const COMMAND_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export const kiloCommandNameSchema = z
  .string()
  .min(1)
  .max(MAX_KILO_COMMAND_NAME_LENGTH)
  .regex(
    COMMAND_NAME_PATTERN,
    'Command name must start with a lowercase letter and contain only lowercase letters, digits, and dashes'
  )
  .refine((name: string) => !BUILTIN_COMMAND_NAMES.has(name), {
    message: 'Name conflicts with a built-in command; choose a different name',
  });

export const kiloCommandCreateInputSchema = z.object({
  name: kiloCommandNameSchema,
  description: z.string().max(MAX_KILO_COMMAND_DESCRIPTION_LENGTH).optional(),
  template: z
    .string()
    .min(1)
    .max(
      MAX_KILO_COMMAND_TEMPLATE_LENGTH,
      overLimitMessage('Command template', MAX_KILO_COMMAND_TEMPLATE_LENGTH)
    ),
  agent: z
    .string()
    .max(
      MAX_KILO_COMMAND_AGENT_LENGTH,
      overLimitMessage('Command agent', MAX_KILO_COMMAND_AGENT_LENGTH)
    )
    .optional(),
  model: z
    .string()
    .max(
      MAX_KILO_COMMAND_MODEL_LENGTH,
      overLimitMessage('Command model', MAX_KILO_COMMAND_MODEL_LENGTH)
    )
    .optional(),
  subtask: z.boolean().optional(),
});

export const kiloCommandUpdateInputSchema = z.object({
  name: kiloCommandNameSchema.optional(),
  description: z.string().max(MAX_KILO_COMMAND_DESCRIPTION_LENGTH).nullable().optional(),
  template: z
    .string()
    .min(1)
    .max(
      MAX_KILO_COMMAND_TEMPLATE_LENGTH,
      overLimitMessage('Command template', MAX_KILO_COMMAND_TEMPLATE_LENGTH)
    )
    .optional(),
  agent: z
    .string()
    .max(
      MAX_KILO_COMMAND_AGENT_LENGTH,
      overLimitMessage('Command agent', MAX_KILO_COMMAND_AGENT_LENGTH)
    )
    .nullable()
    .optional(),
  model: z
    .string()
    .max(
      MAX_KILO_COMMAND_MODEL_LENGTH,
      overLimitMessage('Command model', MAX_KILO_COMMAND_MODEL_LENGTH)
    )
    .nullable()
    .optional(),
  subtask: z.boolean().optional(),
});

export type KiloCommandCreateInput = z.infer<typeof kiloCommandCreateInputSchema>;
export type KiloCommandUpdateInput = z.infer<typeof kiloCommandUpdateInputSchema>;
