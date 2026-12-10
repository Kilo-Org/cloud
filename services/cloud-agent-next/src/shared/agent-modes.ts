import { z } from 'zod';

// === Agent Modes ===
/**
 * Cloud Agent mode names for a session, including the one-off `custom` mode.
 * The Kilo runtime agent id a mode dispatches as is owned by
 * `normalizeAgentMode`, not by this list.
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
 * These include backward-compatible aliases:
 * - build: dispatches as 'code'
 * - architect: dispatches as 'plan'
 * `custom` is accepted for stored sessions but has no Kilo v2 agent, so it
 * dispatches as 'code'. All other modes pass through 1:1 to the CLI.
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
 * Maps an input agent mode to the agent id the pinned Kilo v2 runtime registers.
 *
 * `build` and `architect` are accepted Cloud Agent aliases for the runtime's
 * `code` and `plan` agents. `custom` has no Kilo v2 agent: Cloud Agent's
 * appended system prompt is not materialized into the runtime, so the mode runs
 * as `code` instead of failing the turn. Every other slug passes through
 * unchanged, including a runtime agent from the session profile.
 */
export function normalizeAgentMode(mode: string): string {
  switch (mode) {
    case 'build':
      return 'code';
    case 'architect':
      return 'plan';
    case 'custom':
      return 'code';
    default:
      return mode;
  }
}

/** True when the input mode is not the runtime agent id it dispatches as. */
export function isMappedAgentMode(mode: string): boolean {
  return normalizeAgentMode(mode) !== mode;
}

/** Built-in mode slugs recognized by the CLI. */
export const BUILTIN_AGENT_MODES = new Set<string>(AgentModes);

export function isRepositoryAgentOrigin(createdOnPlatform: string | undefined): boolean {
  return createdOnPlatform === 'webhook' || createdOnPlatform === 'scheduled';
}
