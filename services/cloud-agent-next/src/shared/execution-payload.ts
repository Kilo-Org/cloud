import * as z from 'zod';
import { CLOUD_AGENT_PROMPT_MAX_LENGTH } from '@kilocode/cloud-agent-sdk/limits';
import { modelIdSchema } from '@kilocode/worker-utils/cloud-agent-next-client';
import { RuntimeProfileLimits } from './runtime-profile';

/**
 * Agent mode accepted by every cloud-agent-next call that names one: create,
 * update, and a follow-up send. A mode is a slug, and `custom` is one of them —
 * it selects the session's stored `appendSystemPrompt`, so a session created in
 * it stays usable afterwards. cloud-agent-next cross-validates a non-built-in
 * slug against the session's `runtimeAgents` list.
 */
export const agentSessionModeSchema = z
  .string()
  .min(1)
  .max(RuntimeProfileLimits.MAX_RUNTIME_AGENT_SLUG_LENGTH)
  .regex(/^[a-z][a-z0-9-]*$/, 'Mode must be a slug');

/**
 * Thinking-effort variant for a model. Variants are model- and agent-specific
 * keys (the catalog's `opencode.variants`, or a stored profile agent's
 * `config.variant`), so only the stored length bound applies — the catalog
 * decides which keys exist, not this schema.
 */
export const agentVariantSchema = z.string().min(1).max(50);

/**
 * Discriminated prompt payload for prepared-session initialization and
 * non-empty follow-up prompts. Free-text fields are bounded by
 * `CLOUD_AGENT_PROMPT_MAX_LENGTH` so both entry paths enforce one limit:
 * `arguments` expands into the prompt through `$1`/`$ARGUMENTS`, and
 * `command` stays a bare catalog name.
 */
export const promptSendPayloadSchema = z.object({
  type: z.literal('prompt'),
  prompt: z.string().min(1, 'Prompt is required').max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
  mode: agentSessionModeSchema,
  model: modelIdSchema,
  variant: agentVariantSchema.optional(),
});

/**
 * Send-only prompt payload. Allows an empty prompt because a follow-up send
 * may carry attachments with no text; that is the only difference, since both
 * paths keep the shared length cap.
 */
export const followUpPromptSendPayloadSchema = promptSendPayloadSchema.extend({
  prompt: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH),
});

export const commandSendPayloadSchema = z.object({
  type: z.literal('command'),
  /** The control-plane turn accepts no longer name. */
  command: z.string().min(1, 'Command name is required').max(256),
  /** Verbatim args. Kilo expands $1/$2/$ARGUMENTS server-side. */
  arguments: z.string().max(CLOUD_AGENT_PROMPT_MAX_LENGTH).default(''),
  mode: agentSessionModeSchema.optional(),
  model: modelIdSchema.optional(),
  variant: agentVariantSchema.optional(),
});

export const sendMessagePayloadSchema = z.discriminatedUnion('type', [
  promptSendPayloadSchema,
  commandSendPayloadSchema,
]);

export const sendMessageFollowUpPayloadSchema = z.discriminatedUnion('type', [
  followUpPromptSendPayloadSchema,
  commandSendPayloadSchema,
]);
