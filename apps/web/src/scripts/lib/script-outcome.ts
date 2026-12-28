/** What a script's `run` can resolve to report a process exit code other than 0. */
export type ScriptOutcome = { exitCode: number };

/**
 * The process exit code for the value a script's `run` resolved. Nothing gives 0. Otherwise the
 * value must be an object whose own `exitCode` is an integer from 0 to 255; anything else throws,
 * so the runner reports it and exits 1 rather than exiting with a masked or default code.
 */
export function exitCodeForOutcome(outcome: unknown): number {
  if (outcome === undefined) return 0;
  const exitCode: unknown =
    typeof outcome === 'object' && outcome !== null && Object.hasOwn(outcome, 'exitCode')
      ? (outcome as Record<string, unknown>).exitCode
      : undefined;
  if (
    typeof exitCode !== 'number' ||
    !Number.isInteger(exitCode) ||
    exitCode < 0 ||
    exitCode > 255
  ) {
    throw new Error(`run() resolved invalid exitCode ${String(exitCode)}`);
  }
  return exitCode;
}
