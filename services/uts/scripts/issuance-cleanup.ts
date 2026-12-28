import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function cleanupFailure(
  leftovers: readonly string[],
  errors: readonly string[]
): Error | undefined {
  const details = [...leftovers, ...errors].filter(detail => detail.length > 0);
  if (details.length === 0) return undefined;
  return new Error(`fixture cleanup failed: ${details.join('; ')}`);
}

export function applyCleanupResult({
  cancelled,
  runError,
  cleanupError,
}: {
  cancelled: boolean;
  runError?: unknown;
  cleanupError?: unknown;
}): void {
  if (cancelled) return;
  if (runError !== undefined && cleanupError !== undefined) {
    throw new AggregateError(
      [runError, cleanupError],
      `${errorMessage(runError)}; ${errorMessage(cleanupError)}`
    );
  }
  if (cleanupError !== undefined) throw cleanupError;
  if (runError !== undefined) throw runError;
}

export function portListening(port: number, host = '127.0.0.1', timeoutMs = 500): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host, port });
    const finish = (listening: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export async function portLeftListening(
  port: number,
  host = '127.0.0.1',
  graceMs = 250
): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    if (!(await portListening(port, host))) return false;
    if (Date.now() >= deadline) return true;
    await delay(50);
  }
}

export type CleanupResources = {
  workerPid?: number;
  ports: readonly number[];
  persistDir: string;
  errors: readonly string[];
  workerGroupAlive: (pid: number) => boolean;
  portListening: (port: number) => Promise<boolean>;
  directoryExists: (dir: string) => boolean;
};

export async function buildCleanupFailure(resources: CleanupResources): Promise<Error | undefined> {
  const leftovers: string[] = [];
  if (resources.workerPid !== undefined && resources.workerGroupAlive(resources.workerPid)) {
    leftovers.push(`worker process group ${resources.workerPid} is still running`);
  }
  for (const port of resources.ports) {
    if (await resources.portListening(port)) leftovers.push(`port ${port} is still listening`);
  }
  if (resources.directoryExists(resources.persistDir)) {
    leftovers.push(`persist directory ${resources.persistDir} still exists`);
  }
  return cleanupFailure(leftovers, resources.errors);
}

export async function finalizeIssuanceRun({
  cancelled,
  runError,
  cleanup,
}: {
  cancelled: boolean;
  runError?: unknown;
  cleanup: Promise<void>;
}): Promise<void> {
  let cleanupError: unknown;
  try {
    await cleanup;
  } catch (error) {
    cleanupError = error;
  }
  applyCleanupResult({ cancelled, runError, cleanupError });
}
