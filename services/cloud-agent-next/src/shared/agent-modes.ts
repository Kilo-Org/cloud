import { z } from 'zod';

// === Agent Modes ===
/**
 * Cloud Agent mode names for a session, including the one-off `custom` mode.
 * The Kilo runtime agent id a mode dispatches as is owned by
 * `resolveRuntimeAgent`, not by this list.
 */
export const InternalAgentModes = [
  'code',
  'plan',
  'debug',
  'orchestrator',
  'ask',
  'custom',
] as const;
export type InternalAgentMode = (typeof InternalAgentModes)[number];

/**
 * Input agent modes accepted by the API.
 * - build: a Kilo v2 agent of its own (hidden, an alias of code)
 * - architect: dispatches as 'plan' only when the runtime registers no
 *   architect agent, so a repository or profile architect keeps running
 * - custom: accepted for stored sessions but has no Kilo v2 agent, so the v2
 *   harness runs it as 'code'; the payload keeps the selected slug
 * All other modes pass through 1:1 to the CLI.
 */
export const AgentModes = [
  'code',
  'plan',
  'debug',
  'orchestrator',
  'ask',
  'build',
  'architect',
  'custom',
] as const;
/**
 * AgentMode accepts any string — built-in slugs from `AgentModes` or any
 * custom slug from a session's `runtimeAgents`. Use `AgentModeSchema` to
 * validate that a value is one of the built-ins specifically.
 */
export type AgentMode = string;
export type BuiltinAgentMode = (typeof AgentModes)[number];
export const AgentModeSchema = z.enum(AgentModes);

/**
 * Maps an accepted Cloud Agent mode to the fixed runtime agent id the v2
 * harness selects.
 *
 * `custom` has no Kilo v2 agent: Cloud Agent's appended system prompt is not
 * materialized into the runtime, so the mode runs as `code` instead of failing
 * the turn. Every other slug passes through unchanged, including the accepted
 * `architect` and `build` modes and any runtime agent from the session profile
 * or the repository. `resolveRuntimeAgent` makes the runtime-dependent
 * `architect` decision. The Worker payload does not apply this mapping: a v1
 * session still receives the original slug.
 */
export function normalizeAgentMode(mode: string): string {
  return mode === 'custom' ? 'code' : mode;
}

/**
 * True when the runtime agent a mode selects depends on the agents the runtime
 * actually registers, not only on the accepted mode name.
 */
export function needsRegisteredAgents(mode: string): boolean {
  return mode === 'architect';
}

/**
 * The runtime agent id to select for an accepted mode.
 *
 * `architect` keeps a registered agent of that name. It falls back to `plan`
 * only when the caller supplies a ready catalog that confirms the runtime
 * registers no such agent; `undefined` means the catalog could not be read, so
 * the requested agent is preserved and the runtime reports its own refusal.
 * Every other mode follows `normalizeAgentMode`.
 */
export function resolveRuntimeAgent(mode: string, registered?: ReadonlySet<string>): string {
  const normalized = normalizeAgentMode(mode);
  if (normalized === 'architect')
    return registered?.has('architect') === false ? 'plan' : 'architect';
  return normalized;
}

/** True when the mode always dispatches under a different runtime agent id. */
export function isMappedAgentMode(mode: string): boolean {
  return normalizeAgentMode(mode) !== mode;
}

/** Built-in mode slugs recognized by the CLI. */
export const BUILTIN_AGENT_MODES = new Set<string>(AgentModes);

export function isRepositoryAgentOrigin(createdOnPlatform: string | undefined): boolean {
  return createdOnPlatform === 'webhook' || createdOnPlatform === 'scheduled';
}
