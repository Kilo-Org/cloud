import * as z from 'zod';
import {
  BUILTIN_COMMAND_NAMES,
  KILO_COMMAND_NAME_PATTERN,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PROFILE_KILO_COMMANDS,
} from '@kilocode/app-shared/agent-profile';
import { overLimitMessage } from './limit-copy';
import { MAX_AGENT_SLUG_LENGTH } from './agents';
import { MAX_BUILTIN_AGENT_MODEL_LENGTH } from '../builtin-agents';

export {
  BUILTIN_COMMAND_NAMES,
  KILO_COMMAND_NAME_PATTERN,
  MAX_KILO_COMMAND_DESCRIPTION_LENGTH,
  MAX_KILO_COMMAND_NAME_LENGTH,
  MAX_KILO_COMMAND_TEMPLATE_LENGTH,
  MAX_PROFILE_KILO_COMMANDS,
};

/** The longest agent identifier a command may name: a profile agent slug or a built-in slug. */
export const MAX_KILO_COMMAND_AGENT_LENGTH = MAX_AGENT_SLUG_LENGTH;
/** The longest model identifier a command may name, matching the builtin agent override. */
export const MAX_KILO_COMMAND_MODEL_LENGTH = MAX_BUILTIN_AGENT_MODEL_LENGTH;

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

export const kiloCommandNameSchema = z
  .string()
  .min(1)
  .max(MAX_KILO_COMMAND_NAME_LENGTH)
  .regex(
    KILO_COMMAND_NAME_PATTERN,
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
