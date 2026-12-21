import {
  AGENT_SLUG_PATTERN,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  MAX_PROFILE_AGENTS,
  RESERVED_AGENT_SLUGS,
} from '@kilocode/app-shared/agent-profile';
import { AgentConfigSchema } from '@kilocode/db/schema-types';
import * as z from 'zod';

export { MAX_AGENT_NAME_LENGTH, MAX_AGENT_SLUG_LENGTH, MAX_PROFILE_AGENTS };

/**
 * Agent ids reserved by the CLI itself. A profile agent uses an id of its own,
 * so the runtime keeps each profile agent separate from the CLI's agents.
 */
export const BUILTIN_AGENT_SLUGS: ReadonlySet<string> = new Set(RESERVED_AGENT_SLUGS);

export const agentSlugSchema = z
  .string()
  .min(1)
  .max(MAX_AGENT_SLUG_LENGTH)
  .regex(
    AGENT_SLUG_PATTERN,
    'Agent slug must start with a lowercase letter and contain only lowercase letters, digits, and dashes'
  )
  .refine((slug: string) => !BUILTIN_AGENT_SLUGS.has(slug), {
    message: 'Slug conflicts with a built-in agent; choose a different slug',
  });

export const agentNameSchema = z.string().min(1).max(MAX_AGENT_NAME_LENGTH);

export const agentCreateInputSchema = z.object({
  slug: agentSlugSchema,
  name: agentNameSchema,
  config: AgentConfigSchema,
});

export const agentUpdateInputSchema = z.object({
  slug: agentSlugSchema.optional(),
  name: agentNameSchema.optional(),
  config: AgentConfigSchema.optional(),
});

export type AgentCreateInput = z.infer<typeof agentCreateInputSchema>;
export type AgentUpdateInput = z.infer<typeof agentUpdateInputSchema>;
