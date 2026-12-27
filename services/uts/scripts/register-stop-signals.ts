import os from 'node:os';

export function registerStopSignals(stop: () => Promise<void>): void {
  let stopping = false;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      let cleanup: Promise<void>;
      try {
        cleanup = stop();
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(128 + (os.constants.signals[signal] ?? 0));
      }
      void (async () => {
        try {
          await cleanup;
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
        }
        process.exit(128 + (os.constants.signals[signal] ?? 0));
      })();
    });
  }
}
