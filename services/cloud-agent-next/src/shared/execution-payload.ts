import * as z from 'zod';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/app-shared/cloud-agent';
import { modelIdSchema } from '@kilocode/worker-utils/cloud-agent-next-client';
import { RuntimeProfileLimits } from './runtime-profile';

export const COMMAND_NAME_MAX_LENGTH = 256;

/**
 * Mode accepted by every cloud-agent-next call that names one: create, update,
 * and a follow-up send. Built-in slugs and custom slugs share this shape; the
 * caller cross-validates a non-built-in slug against the session's runtimeAgents.
 */
export const agentSessionModeSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Mode must be a slug');

/**
 * Thinking-effort variant for a model. Variants are model- and agent-specific
 * keys, so only the stored length bound applies.
 */
export const agentVariantSchema = z.string().min(1).max(50);

export const PromptExecutionPayloadSchema = z.object({
  type: z.literal('prompt'),
  prompt: z.string().min(1, 'Prompt is required').max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
  mode: agentSessionModeSchema,
  model: modelIdSchema,
  variant: agentVariantSchema.optional(),
});

export const FollowUpPromptExecutionPayloadSchema = PromptExecutionPayloadSchema.extend({
  prompt: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
});

export const CommandExecutionPayloadSchema = z.object({
  type: z.literal('command'),
  command: z.string().min(1, 'Command name is required').max(COMMAND_NAME_MAX_LENGTH),
  arguments: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH).default(''),
  mode: agentSessionModeSchema.optional(),
  model: modelIdSchema.optional(),
  variant: agentVariantSchema.optional(),
});

export const ExecutionPayloadSchema = z.discriminatedUnion('type', [
  PromptExecutionPayloadSchema,
  CommandExecutionPayloadSchema,
]);

export const FollowUpExecutionPayloadSchema = z.discriminatedUnion('type', [
  FollowUpPromptExecutionPayloadSchema,
  CommandExecutionPayloadSchema,
]);
