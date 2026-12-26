import { z } from 'zod';

/** Canonical actions an agent permission rule can grant, prompt, or deny. */
export const AGENT_PERMISSION_ACTIONS = ['allow', 'ask', 'deny'] as const;

export const agentPermissionActionSchema = z.enum(AGENT_PERMISSION_ACTIONS);

export type AgentPermissionAction = z.infer<typeof agentPermissionActionSchema>;

const AGENT_PERMISSION_ACTION_SET: ReadonlySet<string> = new Set(AGENT_PERMISSION_ACTIONS);

/** True when `value` is one of the canonical agent permission actions. */
export function isAgentPermissionAction(value: unknown): value is AgentPermissionAction {
  return typeof value === 'string' && AGENT_PERMISSION_ACTION_SET.has(value);
}

/** Canonical agent visibility modes, shared by profiles, storage, and runtime schemas. */
export const AGENT_VISIBILITY_MODES = ['subagent', 'primary', 'all'] as const;

export const agentVisibilityModeSchema = z.enum(AGENT_VISIBILITY_MODES);

export type AgentVisibilityMode = z.infer<typeof agentVisibilityModeSchema>;

/** Canonical answers to a tool-permission prompt. */
export const PERMISSION_RESPONSES = ['once', 'always', 'reject'] as const;

export const permissionResponseSchema = z.enum(PERMISSION_RESPONSES);

export type PermissionResponse = z.infer<typeof permissionResponseSchema>;
