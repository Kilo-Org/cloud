/**
 * The output root a WXT command writes. A build with mode `e2e` gets its own root so a test run
 * can never replace the Firefox or sources archive a store release produced: WXT names those
 * zips by package name and version, and the mode only reaches the config as a CLI flag.
 */
export function buildOutputRoot(argv: readonly string[]): string {
  const index = argv.findIndex(argument => argument === '--mode' || argument === '-m');
  return argv[index + 1] === 'e2e' ? '.output-e2e' : '.output';
}
