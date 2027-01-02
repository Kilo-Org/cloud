import {
  dedupeCustomModeOptions as dedupeCustomModeOptionsShared,
  ensureSelectedCustomModeOption,
  isAgentVisibleInPicker,
  isBuiltinAgentMode,
  normalizeLegacyAgentMode,
  resolvePinnedAgentModel,
} from '@kilocode/app-shared/agent-profile';
import type { SessionConfig as CloudAgentSessionConfig } from '@kilocode/cloud-agent-sdk';
import type { CloudRuntimeAgent } from '@kilocode/cloud-agent-sdk/schemas';
import type { AgentMode } from './types';

// Re-export AgentMode for backwards compatibility
export type { AgentMode };
export { isBuiltinAgentMode };

/**
 * Map legacy mode aliases to their canonical built-in slugs.
 *
 * `build` → `code` and `architect` → `plan`. Empty, null, and undefined stay
 * empty so the mode control shows "Select mode" rather than "Code". Any other
 * non-empty slug passes through unchanged.
 */
export function normalizeAlias(mode: string | null | undefined): string {
  return normalizeLegacyAgentMode(mode);
}

/**
 * Resolve a mode for the mode control. Empty, null, and undefined become
 * `undefined` so the picker shows its "Select mode" placeholder instead of
 * defaulting to "Code".
 */
export function modeControlValue(mode: string | null | undefined): string | undefined {
  return normalizeAlias(mode) || undefined;
}

/** One custom-mode row in the mode picker. */
export type CustomModeOption = {
  value: string;
  label: string;
  description: string;
};

/**
 * Drop custom options that collide with a built-in slug and de-duplicate by
 * value (first occurrence wins).
 */
export function dedupeCustomModeOptions(options: CustomModeOption[]): CustomModeOption[] {
  return dedupeCustomModeOptionsShared(options);
}

/**
 * Append the selected slug once when it is neither a built-in nor already in
 * the custom list, so a prefill or inherited custom slug stays visible.
 */
export function ensureSelectedCustomOption(
  custom: CustomModeOption[],
  selected: string
): CustomModeOption[] {
  return ensureSelectedCustomModeOption(custom, selected, value => ({
    value,
    label: value,
    description: '',
  }));
}

export type SendSelection = {
  mode: string;
  model: string;
  variant: string | undefined;
};

type SendSelectionConfig = Partial<Pick<CloudAgentSessionConfig, 'mode' | 'model' | 'variant'>> & {
  runtimeAgents?: ReadonlyArray<Partial<CloudRuntimeAgent> & Pick<CloudRuntimeAgent, 'slug'>>;
};

/**
 * A runtime agent's model pin wins because the worker materializes that agent
 * with its own model. Variants are model-specific and stay with their model.
 * Without a pin, the current picker model and variant take precedence over
 * session metadata.
 */
export function resolveSendSelection(
  config: SendSelectionConfig | null | undefined,
  currentModel?: { model: string | undefined; variant: string | undefined }
): SendSelection {
  const mode = modeControlValue(config?.mode) ?? 'code';
  const pinned = resolvePinnedAgentModel({ slug: mode, runtimeAgents: config?.runtimeAgents });

  return {
    mode,
    model: pinned.model ?? currentModel?.model ?? config?.model ?? '',
    variant: pinned.model
      ? pinned.variant
      : currentModel?.model !== undefined
        ? currentModel.variant
        : (config?.variant ?? undefined),
  };
}

export function filterSessionCustomModeOptions(
  options: CustomModeOption[],
  runtimeAgents: CloudAgentSessionConfig['runtimeAgents']
): CustomModeOption[] {
  const excludedSlugs = new Set(
    (runtimeAgents ?? [])
      .filter(agent => !isAgentVisibleInPicker({ config: agent }))
      .map(agent => agent.slug)
  );
  return options.filter(option => !excludedSlugs.has(option.value));
}
