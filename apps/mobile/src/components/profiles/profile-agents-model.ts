/**
 * Pure view-model helpers for the profile agents screen.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-agents-model.test.ts`. The screen owns rendering and the
 * network calls; this module owns the row projection, the add/edit form state,
 * the client-side validation that runs before a `createAgent`/`updateAgent`,
 * and the agent config the mutations send.
 *
 * The reserved slugs, disableable tool list, permission merge rule, and
 * validation bounds come from `@kilocode/app-shared/agent-profile`, so the
 * mobile and web editors stay in step.
 */

import {
  AGENT_PERMISSION_ACTIONS,
  AGENT_SLUG_PATTERN,
  isAgentPermissionAction,
  isReservedAgentSlug,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENT_SLUG_LENGTH,
  mergePermissions as mergeSharedPermissions,
  PERMISSION_TOOLS as PERMISSION_TOOL_NAMES,
  readDisabledTools as readSharedDisabledTools,
  readWholeToolAction as readSharedWholeToolAction,
} from '@kilocode/app-shared/agent-profile';

import { type AgentVisibilityMode } from '@kilocode/app-shared/cloud-agent';

import { type AgentProfileDetail } from '@/lib/hooks/agent-profile-types';

/**
 * Tools the UI exposes as disableable per agent. Cloud sessions allow every
 * tool by default; the only customization surfaced is "turn this tool off",
 * which emits `deny`. The canonical list lives in
 * `@kilocode/app-shared/agent-profile`; it stays a `string[]` here for existing
 * callers.
 */
export const PERMISSION_TOOLS: readonly string[] = PERMISSION_TOOL_NAMES;

/** Validation bounds shared with the server contracts and web editor. */
export const AGENT_NAME_MAX_LENGTH = MAX_AGENT_NAME_LENGTH;
export const AGENT_DESCRIPTION_MAX_LENGTH = MAX_AGENT_DESCRIPTION_LENGTH;

/** The agent config exactly as `agentProfiles.get` returns it. */
type ProfileAgentConfig = AgentProfileDetail['agents'][number]['config'];

export type AgentVisibility = AgentVisibilityMode;

/**
 * The permission map an agent config carries. Derived from the tRPC output, so
 * the CLI's bare-action shorthand (`allow`/`ask`/`deny`) is part of the union
 * alongside the per-tool map; `null` is accepted defensively for hand-built
 * values.
 */
export type AgentPermissionMap = ProfileAgentConfig['permission'] | null;

/** The fields of an agent the screen reads. Structural, so tests are easy. */
export type AgentSource = Readonly<{
  id: string;
  slug: string;
  name: string;
  config: ProfileAgentConfig;
}>;

/** One agent row as the screen renders it. */
export type AgentRow = Readonly<{
  id: string;
  name: string;
  visibility: AgentVisibility;
  description: string;
  model: string;
}>;

/**
 * Catalog key for the short mode badge on an agent row. The picker in the add
 * sheet names the key that carries the explanatory suffix; the row has room for
 * the label alone. `satisfies` fails the build when a mode is added, so no row
 * can fall back to the raw English config value.
 */
export const AGENT_VISIBILITY_LABEL_KEYS = {
  primary: 'profiles.agents.modePrimary',
  subagent: 'profiles.agents.modeSubagent',
  all: 'profiles.agents.modeAll',
} satisfies Record<AgentVisibility, string>;

/**
 * The visibility choices in the order the add/edit sheet offers them, with the
 * catalog key that explains each mode.
 */
export const AGENT_VISIBILITY_OPTIONS: readonly { value: AgentVisibility; labelKey: string }[] = [
  { value: 'primary', labelKey: 'profiles.agents.visibilityPrimary' },
  { value: 'subagent', labelKey: 'profiles.agents.visibilitySubagent' },
  { value: 'all', labelKey: 'profiles.agents.visibilityAll' },
];

/** Project the profile's agents into the rows the list renders. */
export function agentRows(agents: readonly AgentSource[]): AgentRow[] {
  return agents.map(agent => ({
    id: agent.id,
    name: agent.name,
    visibility: agent.config.mode ?? 'primary',
    description: agent.config.description ?? '',
    model: agent.config.model ?? '',
  }));
}

/**
 * The per-tool map when the value is one, or an empty map when the permission
 * is the CLI's whole-agent action (`allow`/`ask`/`deny`) or absent. A
 * whole-agent action means "every tool at this level" and carries no per-tool
 * rules.
 */
function permissionMapOf(permission: AgentPermissionMap): Readonly<Record<string, unknown>> {
  if (permission == null || isAgentPermissionAction(permission)) {
    return {};
  }
  return permission;
}

/** The whole-agent action of a stored permission, for the read-only note. */
export function readWholeToolAction(permission: AgentPermissionMap): string | undefined {
  return readSharedWholeToolAction(permission);
}

/**
 * The tools denied for this agent. Only a simple string rule of `deny` counts;
 * per-pattern maps and other actions are left alone. A whole-agent `deny`
 * denies every tool.
 */
export function readDisabledTools(permission: AgentPermissionMap): string[] {
  return [...readSharedDisabledTools(permission)];
}

/** The three actions a per-pattern rule can hold, in the CLI's spelling. */
const RULE_ACTIONS = AGENT_PERMISSION_ACTIONS;

/** Whether a stored pattern value holds an action, which a `null` sentinel does not. */
function isRuleAction(value: unknown): value is (typeof RULE_ACTIONS)[number] {
  return isAgentPermissionAction(value);
}

/** Whether a stored tool value is a per-pattern map rather than one action string. */
function isRuleMap(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- a stored tool value is the CLI's decoded union of one action string and a per-pattern record, and no discriminant field separates them
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The stored rule of every listed tool that the switches alone cannot show.
 *
 * A switch can only say "off", which the editor emits as `deny`, so a stored
 * per-tool `ask` or per-pattern map would otherwise render as an enabled switch
 * with nothing indicating the restriction. This projects that restriction into
 * the note the row shows: `ask` for a per-tool prompt, and for a per-pattern map
 * every action-valued entry as `pattern: action` in the map's own order. A
 * `null` entry carries no rule and is skipped; a map left with no action-valued
 * entry has nothing to say. `allow`, `deny`, an absent tool and a whole-agent
 * action produce no note: a whole-agent action already renders read-only
 * switches with its own sentence.
 */
export function readToolRules(permission: AgentPermissionMap): ReadonlyMap<string, string> {
  const map = permissionMapOf(permission);
  const rules = new Map<string, string>();
  for (const tool of PERMISSION_TOOLS) {
    const value = map[tool];
    if (value === 'ask') {
      rules.set(tool, 'ask');
    } else if (isRuleMap(value)) {
      const parts: string[] = [];
      for (const [pattern, action] of Object.entries(value)) {
        if (isRuleAction(action)) {
          parts.push(`${pattern}: ${action}`);
        }
      }
      if (parts.length > 0) {
        rules.set(tool, parts.join(' · '));
      }
    }
  }
  return rules;
}

/**
 * Apply the UI's disable toggles onto the existing permission map.
 *
 * A tool the user switches off gets `deny`. A stored `deny` on a tool the user
 * switches on is cleared. Every other stored rule stays exactly as loaded:
 * per-tool `ask`/`allow`, per-pattern maps, the `null` sentinel, and tool keys
 * this editor does not list. A tool whose switch ends where it started keeps
 * its loaded rule.
 *
 * A whole-agent permission (one action for every tool) applies to tools this
 * editor does not list, so it is returned as the stored value.
 */
export function mergePermissions(
  existing: AgentPermissionMap,
  disabledTools: readonly string[]
): Record<string, unknown> | string | undefined {
  return mergeSharedPermissions(existing, disabledTools);
}

/** The add/edit form fields. Every numeric field is text; blank means "inherit". */
export type AgentFormState = Readonly<{
  slug: string;
  name: string;
  description: string;
  prompt: string;
  visibility: AgentVisibility;
  model: string;
  steps: string;
  temperature: string;
  topP: string;
  variant: string;
  disabledTools: readonly string[];
}>;

/** Render an optional config number as form text, so blank means "not set". */
function numberToField(value: number | undefined): string {
  return value === undefined ? '' : String(value);
}

/** Seed the form from the agent being edited, or blank defaults for an add. */
export function initialAgentFormState(agent?: AgentSource): AgentFormState {
  if (agent === undefined) {
    return {
      slug: '',
      name: '',
      description: '',
      prompt: '',
      visibility: 'primary',
      model: '',
      steps: '',
      temperature: '',
      topP: '',
      variant: '',
      disabledTools: [],
    };
  }
  return {
    slug: agent.slug,
    name: agent.name,
    description: agent.config.description ?? '',
    prompt: agent.config.prompt ?? '',
    visibility: agent.config.mode ?? 'primary',
    model: agent.config.model ?? '',
    steps: numberToField(agent.config.steps),
    temperature: numberToField(agent.config.temperature),
    topP: numberToField(agent.config.top_p),
    variant: agent.config.variant ?? '',
    disabledTools: readDisabledTools(agent.config.permission),
  };
}

export type AgentFormError =
  | 'slug-required'
  | 'slug-invalid'
  | 'slug-conflict'
  | 'name-required'
  | 'name-too-long'
  | 'description-too-long';

/**
 * Validate the form before a save. Returns the field at fault, or `null` when
 * valid. Mirrors the server's `agentSlugSchema`/`agentNameSchema`/
 * `AgentConfigSchema`: a non-empty display name within 100 characters, a
 * description within 2000, and a slug that starts with a lowercase letter,
 * stays in `[a-z0-9-]` within 50 characters, and does not collide with a
 * built-in agent.
 *
 * Values are trimmed first because `buildAgentPayload` sends them trimmed, so
 * the bounds apply to what the server receives.
 *
 * `otherSlugs` carries the slugs of the profile's other agents. The server also
 * holds one agent per slug per profile (`UQ_agent_env_profile_agents_profile_slug`),
 * so a slug another agent already uses fails the insert; the form refuses it
 * first with the same inline conflict message.
 */
export function validateAgentForm(
  state: AgentFormState,
  otherSlugs: readonly string[] = []
): AgentFormError | null {
  const slug = state.slug.trim();
  if (slug.length === 0) {
    return 'slug-required';
  }
  if (slug.length > MAX_AGENT_SLUG_LENGTH || !AGENT_SLUG_PATTERN.test(slug)) {
    return 'slug-invalid';
  }
  if (isReservedAgentSlug(slug) || otherSlugs.some(item => item.toLowerCase() === slug)) {
    return 'slug-conflict';
  }
  const name = state.name.trim();
  if (name.length === 0) {
    return 'name-required';
  }
  if (name.length > AGENT_NAME_MAX_LENGTH) {
    return 'name-too-long';
  }
  if (state.description.trim().length > AGENT_DESCRIPTION_MAX_LENGTH) {
    return 'description-too-long';
  }
  return null;
}

/** The config shape the agent mutations send; mirrors the server's `AgentConfigSchema`. */
type AgentConfigPayload = Record<string, unknown>;

/** The payload the agent mutations send. */
export type AgentPayload = {
  slug: string;
  name: string;
  config: AgentConfigPayload;
};

/** A trimmed blank string is "inherit"; otherwise the finite float it parses to. */
function parseNumber(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** A blank, non-numeric, zero, or negative step count is "inherit". */
function parseInt10(value: string): number | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Build the mutation payload from a validated form. Only call after
 * `validateAgentForm` returns `null`.
 *
 * The agent's existing config is spread first, so fields the form does not
 * surface (hidden/disable flags, `color`) survive an edit. Sampling fields
 * mirror web: a blank string clears the override, `steps` only when it is a
 * positive integer. The effort variant is dropped when the model is cleared or
 * the form carries none — the server rejects a variant without a matching
 * model, and `agent-form-sheet.tsx` clears `state.variant` whenever the typed
 * model does not offer it, so a non-empty variant belongs to the new model even
 * when the model string changed.
 */
export function buildAgentPayload(
  state: AgentFormState,
  existing?: AgentSource['config']
): AgentPayload {
  const model = state.model.trim();
  const variant = state.variant.trim();
  const keepVariant = variant.length > 0 && model.length > 0;
  const config = {
    ...existing,
    prompt: state.prompt.trim() || undefined,
    description: state.description.trim() || undefined,
    mode: state.visibility,
    model: model.length > 0 ? model : undefined,
    temperature: parseNumber(state.temperature),
    top_p: parseNumber(state.topP),
    steps: parseInt10(state.steps),
    permission: mergePermissions(existing?.permission, state.disabledTools),
  } satisfies AgentConfigPayload;
  if (keepVariant) {
    config.variant = variant;
  } else {
    delete config.variant;
  }
  return { slug: state.slug.trim(), name: state.name.trim(), config };
}
