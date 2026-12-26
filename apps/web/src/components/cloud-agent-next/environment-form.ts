import { type EgressMode } from '@kilocode/worker-utils/egress-allowlist';

/** Preserve separate shell scopes when opening a legacy multi-script environment. */
export function toEnvironmentScript(commands: readonly string[]): string {
  if (commands.length <= 1) return commands[0] ?? '';
  return commands
    .map(command => `bash -e -o pipefail -c '${command.replace(/'/g, "'\\''")}'`)
    .join('\n\n');
}

export function toEnvironmentCommands(script: string): string[] {
  const trimmed = script.trim();
  return trimmed ? [trimmed] : [];
}

/** Builds use saved configuration. Keep the editor baseline stable during status polling. */
export function hasEnvironmentFormChanges(
  saved: {
    name: string;
    script: string;
    startScript: string;
    variablesText: string;
    sandboxAllocation: string | null;
    networkAccess: NetworkAccessDraft;
  },
  draft: {
    name: string;
    script: string;
    startScript: string;
    variablesText: string;
    sandboxAllocation: string | null;
    networkAccess: NetworkAccessDraft;
  }
): boolean {
  return (
    saved.name !== draft.name ||
    saved.script !== draft.script ||
    saved.startScript !== draft.startScript ||
    saved.variablesText !== draft.variablesText ||
    saved.sandboxAllocation !== draft.sandboxAllocation ||
    saved.networkAccess.mode !== draft.networkAccess.mode ||
    (saved.networkAccess.mode === 'limited' &&
      saved.networkAccess.domains !== draft.networkAccess.domains)
  );
}

/** UI choices. The API stores an unrestricted or allowlist mode. */
export type NetworkAccessMode = 'none' | 'limited' | 'full';

export type NetworkAccessDraft = {
  mode: NetworkAccessMode;
  /** One hostname per line. Kept while None or Full hides the editor. */
  domains: string;
};

/**
 * Maps a stored policy to the compact choices. A legacy absent policy is Full,
 * and an allowlist without additional domains is None.
 */
export function toNetworkAccessDraft(
  egressMode: EgressMode | null,
  egressAllowlist: string[] | null
): NetworkAccessDraft {
  if (egressMode !== 'allowlist') return { mode: 'full', domains: '' };
  const domains = egressAllowlist ?? [];
  return { mode: domains.length > 0 ? 'limited' : 'none', domains: domains.join('\n') };
}
