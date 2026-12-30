/** Canonical CLI flag that switches a web script from dry-run to apply mode. */
export const SCRIPT_APPLY_FLAG = '--apply';

/** Whether argv requested apply mode, honoring an optional legacy alias flag. */
export function isScriptApplyMode(
  argv: readonly string[] = process.argv,
  legacyFlag?: string
): boolean {
  return (
    argv.includes(SCRIPT_APPLY_FLAG) || (legacyFlag !== undefined && argv.includes(legacyFlag))
  );
}

/** Whether a script should stay in dry-run mode (the default without flags). */
export function isScriptDryRun(
  argv: readonly string[] = process.argv,
  legacyFlag?: string
): boolean {
  return !isScriptApplyMode(argv, legacyFlag);
}
