/**
 * The output root a WXT command writes. A build with mode `e2e` gets its own root so a test run
 * can never replace the Firefox or sources archive a store release produced: WXT names those
 * zips by package name and version, and the mode only reaches the config as a CLI flag.
 *
 * WXT accepts `--mode e2e`, `--mode=e2e`, `-m e2e` and `-m=e2e`; every spelling is read here, so
 * the archive boundary depends on the mode and not on how it was typed.
 */
export function buildOutputRoot(argv: readonly string[]): string {
  const modes = argv.flatMap((argument, index) => {
    if (argument === '--mode' || argument === '-m') {
      return [argv[index + 1]];
    }
    if (argument.startsWith('--mode=')) {
      return [argument.slice('--mode='.length)];
    }
    if (argument.startsWith('-m=')) {
      return [argument.slice('-m='.length)];
    }
    return [];
  });
  return modes.includes('e2e') ? '.output-e2e' : '.output';
}
