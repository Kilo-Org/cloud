import os from 'node:os';

export function registerStopSignals(stop: () => Promise<void>): void {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => {
      void (async () => {
        try {
          await stop();
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
        }
        process.exit(128 + (os.constants.signals[signal] ?? 0));
      })();
    });
  }
}
