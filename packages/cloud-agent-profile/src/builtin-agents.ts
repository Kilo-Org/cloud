import {
  BUILTIN_AGENT_MODES,
  RUNTIME_LIMITS,
  type BuiltinAgentMode,
} from '@kilocode/app-shared/agent-profile';
import * as z from 'zod';

export const MAX_BUILTIN_AGENT_MODEL_LENGTH = RUNTIME_LIMITS.MAX_RUNTIME_AGENT_MODEL_LENGTH;
export const MAX_BUILTIN_AGENT_VARIANT_LENGTH = RUNTIME_LIMITS.MAX_RUNTIME_AGENT_VARIANT_LENGTH;

export type CloudAgentBuiltinAgentDefinition = {
  slug: string;
  name: string;
  description: string;
  kind: 'primary' | 'subagent';
  /** Primary agents the user may hide from the picker. */
  canDisable: boolean;
};

/**
 * Built-in CLI agents whose model or visibility a Cloud Agent user may tune.
 *
 * `code` stays enabled because Cloud Agent sessions start in it. `explore` and
 * `compaction` exist only as subagents, so they can change model but never be
 * disabled. Aliases (`build`, `architect`) and internal agents (`custom`,
 * `title`, `summary`, `general`) are not exposed: the CLI resolves the former
 * to a canonical slug and the latter are not user-facing.
 */
const PRIMARY_BUILTIN_AGENT_DETAILS = {
  code: {
    name: 'Code',
    description: 'Default agent for writing and modifying code.',
    kind: 'primary',
    canDisable: false,
  },
  plan: {
    name: 'Plan',
    description: 'Plans and designs solutions before implementation.',
    kind: 'primary',
    canDisable: true,
  },
  debug: {
    name: 'Debug',
    description: 'Finds and fixes issues.',
    kind: 'primary',
    canDisable: true,
  },
  orchestrator: {
    name: 'Orchestrator',
    description: 'Coordinates complex multi-step tasks.',
    kind: 'primary',
    canDisable: true,
  },
  ask: {
    name: 'Ask',
    description: 'Answers questions and explains code.',
    kind: 'primary',
    canDisable: true,
  },
} as const satisfies Record<BuiltinAgentMode, Omit<CloudAgentBuiltinAgentDefinition, 'slug'>>;

const PRIMARY_BUILTIN_AGENTS: readonly (CloudAgentBuiltinAgentDefinition & {
  slug: BuiltinAgentMode;
})[] = BUILTIN_AGENT_MODES.map(slug => ({
  slug,
  ...PRIMARY_BUILTIN_AGENT_DETAILS[slug],
}));

const SUBAGENT_BUILTIN_AGENTS = [
  {
    slug: 'explore',
    name: 'Explore',
    description: 'Searches and reads the repository for a task.',
    kind: 'subagent',
    canDisable: false,
  },
  {
    slug: 'compaction',
    name: 'Compaction',
    description: 'Summarizes conversation history when the context is compacted.',
    kind: 'subagent',
    canDisable: false,
  },
] as const satisfies readonly CloudAgentBuiltinAgentDefinition[];

export const CLOUD_AGENT_BUILTIN_AGENTS = [
  ...PRIMARY_BUILTIN_AGENTS,
  ...SUBAGENT_BUILTIN_AGENTS,
] as const satisfies readonly CloudAgentBuiltinAgentDefinition[];

export type CloudAgentBuiltinAgentSlug = (typeof CLOUD_AGENT_BUILTIN_AGENTS)[number]['slug'];

export const CLOUD_AGENT_BUILTIN_AGENT_SLUGS = CLOUD_AGENT_BUILTIN_AGENTS.map(
  agent => agent.slug
) as unknown as readonly CloudAgentBuiltinAgentSlug[];

const BUILTIN_AGENT_BY_SLUG = new Map(
  CLOUD_AGENT_BUILTIN_AGENTS.map(agent => [agent.slug, agent] as const)
);

export function getCloudAgentBuiltinAgent(
  slug: string
): CloudAgentBuiltinAgentDefinition | undefined {
  return BUILTIN_AGENT_BY_SLUG.get(slug as CloudAgentBuiltinAgentSlug);
}

const builtinAgentOverrideShape = {
  model: z.string().trim().min(1).max(MAX_BUILTIN_AGENT_MODEL_LENGTH).nullable().optional(),
  variant: z.string().trim().min(1).max(MAX_BUILTIN_AGENT_VARIANT_LENGTH).optional(),
  disable: z.boolean().optional(),
};

function variantRequiresModel(override: { model?: string | null; variant?: string }): boolean {
  return !override.variant || typeof override.model === 'string';
}

const variantRequiresModelOptions = {
  message: 'variant requires a model — variants are model-specific',
  path: ['variant'],
};

export const BuiltinAgentOverrideSchema = z
  .strictObject(builtinAgentOverrideShape)
  .refine(variantRequiresModel, variantRequiresModelOptions);

/**
 * Persisted rows may have been written by another deploy that knows a newer
 * override field. Unknown fields are stripped per entry instead of rejecting
 * the whole override.
 */
const PersistedBuiltinAgentOverrideSchema = z
  .object(builtinAgentOverrideShape)
  .refine(variantRequiresModel, variantRequiresModelOptions);

export type BuiltinAgentOverride = z.infer<typeof BuiltinAgentOverrideSchema>;

export const BuiltinAgentSettingsSchema = z.partialRecord(
  z.enum(CLOUD_AGENT_BUILTIN_AGENT_SLUGS),
  BuiltinAgentOverrideSchema
);

export type BuiltinAgentSettings = z.infer<typeof BuiltinAgentSettingsSchema>;

/** API input: same shape, but a disable flag is only accepted where the UI offers it. */
export const BuiltinAgentSettingsInputSchema = BuiltinAgentSettingsSchema.superRefine(
  (settings, ctx) => {
    for (const [slug, override] of Object.entries(settings)) {
      if (override.disable !== true) continue;
      const definition = getCloudAgentBuiltinAgent(slug);
      if (!definition?.canDisable) {
        ctx.addIssue({
          code: 'custom',
          path: [slug, 'disable'],
          message: `The ${definition?.name ?? slug} agent cannot be disabled`,
        });
      }
    }
  }
);

/**
 * Define an own property so a `__proto__` key is data, not a prototype change.
 */
function setOwnProperty(target: object, key: string, value: unknown): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  (target as Record<string, unknown>)[key] = value;
}

/**
 * Drop empty rows and disallowed disable flags so an empty control never
 * persists as an override. Unknown slugs are already rejected by the schema.
 */
export function normalizeBuiltinAgentSettings(
  settings: BuiltinAgentSettings
): BuiltinAgentSettings {
  const normalized: BuiltinAgentSettings = {};
  for (const [slug, override] of Object.entries(settings)) {
    const definition = getCloudAgentBuiltinAgent(slug);
    if (!definition) continue;
    const next: BuiltinAgentOverride = {};
    if (override.model !== undefined) next.model = override.model;
    if (override.variant !== undefined) next.variant = override.variant;
    if (override.disable === true && definition.canDisable) next.disable = true;
    if (Object.keys(next).length > 0) {
      setOwnProperty(normalized, slug, next);
    }
  }
  return normalized;
}

export function hasBuiltinAgentSettings(settings: BuiltinAgentSettings | undefined): boolean {
  return settings !== undefined && Object.keys(settings).length > 0;
}

/**
 * Tolerant reader for persisted `builtin_agents` JSONB. Skips unknown agent
 * slugs and individually malformed entries, strips unknown override fields on
 * known slugs, and normalizes disallowed disable flags.
 */
export function parsePersistedBuiltinAgentSettings(value: unknown): BuiltinAgentSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const parsed: BuiltinAgentSettings = {};
  for (const [slug, rawOverride] of Object.entries(value as Record<string, unknown>)) {
    if (!getCloudAgentBuiltinAgent(slug)) continue;
    const override = PersistedBuiltinAgentOverrideSchema.safeParse(rawOverride);
    if (!override.success) continue;
    setOwnProperty(parsed, slug, override.data);
  }
  return normalizeBuiltinAgentSettings(parsed);
}

const KNOWN_OVERRIDE_KEYS = new Set(['model', 'variant', 'disable']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Merge updated known built-in agent settings over a persisted row so entries
 * written by newer or older deploys are not clobbered. Unknown agent slugs are
 * preserved verbatim, and unknown override fields on retained known slugs are
 * carried forward.
 */
export function mergeBuiltinAgentSettingsPreservingUnknown(
  existing: unknown,
  settings: BuiltinAgentSettings
): Record<string, unknown> {
  const normalized = normalizeBuiltinAgentSettings(settings);
  const existingRecord = isPlainRecord(existing) ? existing : {};
  const merged: Record<string, unknown> = {};
  for (const [slug, raw] of Object.entries(existingRecord)) {
    if (!getCloudAgentBuiltinAgent(slug)) {
      setOwnProperty(merged, slug, raw);
    }
  }
  for (const [slug, override] of Object.entries(normalized)) {
    const existingOverride = existingRecord[slug];
    const preserved: Record<string, unknown> = {};
    if (isPlainRecord(existingOverride)) {
      for (const [key, value] of Object.entries(existingOverride)) {
        if (!KNOWN_OVERRIDE_KEYS.has(key)) setOwnProperty(preserved, key, value);
      }
    }
    setOwnProperty(merged, slug, { ...preserved, ...override });
  }
  return merged;
}
