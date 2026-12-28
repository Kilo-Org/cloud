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
  },
  draft: {
    name: string;
    script: string;
    startScript: string;
    variablesText: string;
    sandboxAllocation: string | null;
  }
): boolean {
  return (
    saved.name !== draft.name ||
    saved.script !== draft.script ||
    saved.startScript !== draft.startScript ||
    saved.variablesText !== draft.variablesText ||
    saved.sandboxAllocation !== draft.sandboxAllocation
  );
}
