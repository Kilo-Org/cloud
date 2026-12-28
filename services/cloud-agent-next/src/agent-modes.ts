import { z } from 'zod';
import { CLOUD_AGENT_MODES, INTERNAL_CLOUD_AGENT_MODES } from '@kilocode/app-shared/agent-profile';
import {
  allowsRepositoryAgentMode,
  isMappedAgentMode,
  isRepositoryAgentOrigin,
  needsRegisteredAgents,
  normalizeAgentMode,
  resolveRuntimeAgent,
} from './shared/agent-modes.js';

export {
  allowsRepositoryAgentMode,
  isMappedAgentMode,
  isRepositoryAgentOrigin,
  needsRegisteredAgents,
  normalizeAgentMode,
  resolveRuntimeAgent,
};

// === Agent Modes ===
/**
 * Cloud Agent mode names for a session, including the one-off `custom` mode.
 * The Kilo runtime agent id a mode dispatches as is owned by
 * `resolveRuntimeAgent`, not by this list.
 */
export { INTERNAL_CLOUD_AGENT_MODES as InternalAgentModes };
export type InternalAgentMode = (typeof INTERNAL_CLOUD_AGENT_MODES)[number];

/**
 * Input agent modes accepted by the API.
 * - build: a Kilo v2 agent of its own (hidden, an alias of code)
 * - architect: dispatches as 'plan' only when the runtime registers no
 *   architect agent, so a repository or profile architect keeps running
 * - custom: accepted for stored sessions but has no Kilo v2 agent, so the v2
 *   harness runs it as 'code'; the payload keeps the selected slug
 * All other modes pass through 1:1 to the CLI.
 */
export { CLOUD_AGENT_MODES as AgentModes };
/**
 * AgentMode accepts any string — built-in slugs from `AgentModes` or any
 * custom slug from a session's `runtimeAgents`. Use `AgentModeSchema` to
 * validate that a value is one of the built-ins specifically.
 */
export type AgentMode = string;
export type BuiltinAgentMode = (typeof CLOUD_AGENT_MODES)[number];
export const AgentModeSchema = z.enum(CLOUD_AGENT_MODES);

/** Built-in mode slugs recognized by the CLI. */
export const BUILTIN_AGENT_MODES = new Set<string>(CLOUD_AGENT_MODES);

export function isBuiltinMode(slug: string): boolean {
  return BUILTIN_AGENT_MODES.has(slug);
}

/** True when a mode is built-in or matches a runtime agent slug on the session. */
export function isModeAvailableForRuntimeAgents(
  mode: string,
  runtimeAgents: ReadonlyArray<{ slug: string }> | undefined
): boolean {
  if (isBuiltinMode(mode)) return true;
  return runtimeAgents !== undefined && runtimeAgents.some(agent => agent.slug === mode);
}

export type ModeValidationScope = 'session' | 'payload';

/**
 * Validate a mode against the runtime agents available to the session.
 * Returns an error message when the mode is unavailable, or null when accepted.
 */
export function validateModeForRuntimeAgents(
  mode: string | null | undefined,
  runtimeAgents: ReadonlyArray<{ slug: string }> | undefined,
  options: { allowRepositoryAgent?: boolean; scope?: ModeValidationScope } = {}
): string | null {
  if (!mode || isBuiltinMode(mode) || options.allowRepositoryAgent) return null;
  if (isModeAvailableForRuntimeAgents(mode, runtimeAgents)) return null;
  if (options.scope === 'payload') {
    return `Mode "${mode}" is not a built-in slug and does not match any runtimeAgents[].slug in this payload`;
  }
  return `Mode "${mode}" is not a built-in and does not match any runtimeAgents on this session`;
}
