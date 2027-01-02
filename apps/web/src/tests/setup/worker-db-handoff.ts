import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

export function workerDbReadyFlagPath(flagDir: string, workerId: string): string {
  return join(flagDir, `jest-worker-${workerId}-db-ready.flag`);
}

function consumeWorkerDbReady(flagDir: string, workerId: string): boolean {
  const flagPath = workerDbReadyFlagPath(flagDir, workerId);
  const wasReady = existsSync(flagPath);
  if (wasReady) rmSync(flagPath, { force: true });
  return wasReady;
}

function markWorkerDbReady(flagDir: string, workerId: string): void {
  mkdirSync(flagDir, { recursive: true });
  writeFileSync(workerDbReadyFlagPath(flagDir, workerId), 'ready');
}

let preparedFlagPath: string | undefined;

type PrepareWorkerDatabaseOptions = {
  flagDir: string;
  workerId: string;
  ensureTemplateDatabase: () => Promise<void>;
  cloneWorkerDatabase: () => Promise<void>;
};

/**
 * Consumes the previous suite's clean-handoff claim before the database is used.
 * A clean claim reuses the worker database; a missing claim replaces it from the template.
 */
export async function prepareWorkerDatabase({
  flagDir,
  workerId,
  ensureTemplateDatabase,
  cloneWorkerDatabase,
}: PrepareWorkerDatabaseOptions): Promise<'reused' | 'cloned'> {
  const flagPath = workerDbReadyFlagPath(flagDir, workerId);
  preparedFlagPath = undefined;
  if (consumeWorkerDbReady(flagDir, workerId)) {
    preparedFlagPath = flagPath;
    return 'reused';
  }
  await ensureTemplateDatabase();
  await cloneWorkerDatabase();
  preparedFlagPath = flagPath;
  return 'cloned';
}

type ReleaseWorkerDatabaseOptions = {
  flagDir: string;
  workerId: string;
  wasTouched: () => boolean;
  resetTouched: () => void;
  closeConnections: () => Promise<void>;
  cleanup: () => Promise<void>;
};

/**
 * Ends a suite's database use. The ready claim returns only after connections closed and cleanup
 * succeeded, so a failed or aborted handoff makes the next suite replace the worker database.
 */
export async function releaseWorkerDatabase({
  flagDir,
  workerId,
  wasTouched,
  resetTouched,
  closeConnections,
  cleanup,
}: ReleaseWorkerDatabaseOptions): Promise<void> {
  const flagPath = workerDbReadyFlagPath(flagDir, workerId);
  const wasPrepared = preparedFlagPath === flagPath;
  preparedFlagPath = undefined;
  rmSync(flagPath, { force: true });
  let failure: unknown;
  let failed = false;
  try {
    await closeConnections();
  } catch (error) {
    failed = true;
    failure = error;
  }
  try {
    if (wasTouched()) await cleanup();
  } catch (error) {
    if (!failed) {
      failed = true;
      failure = error;
    }
  } finally {
    resetTouched();
  }
  if (failed) throw failure;
  if (wasPrepared) markWorkerDbReady(flagDir, workerId);
}
