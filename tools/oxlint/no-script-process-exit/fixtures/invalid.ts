export async function run(): Promise<void> {
  process.exit(1); // reported
  process['exit'](1); // reported
  process[`exit`](1); // reported
  process.exit(1); // reported
  (process as { exit: (code: number) => never }).exit(1); // reported
  (process as unknown as { exit: (code: number) => never }).exit(1); // reported
  globalThis.process.exit(1); // reported
  globalThis['process']['exit'](1); // reported
  globalThis?.process?.exit?.(1); // reported
  const later = () => process.exit(1); // reported
  later();
}
