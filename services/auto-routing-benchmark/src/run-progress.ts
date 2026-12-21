import type { BenchmarkRunProgress } from '@kilocode/auto-routing-contracts';
import { listRunProgressCounts, type RunProgressCountRow } from './db';
import { computeEngineIdentity, expectedCaseCount } from './run';

/**
 * Live progress for every RUNNING run among `runIds`, keyed by run id. Terminal
 * runs are absent: their counts are already final in their summaries.
 */
export async function loadRunProgress(
  db: D1Database,
  runIds: readonly string[]
): Promise<Map<string, BenchmarkRunProgress>> {
  return buildRunProgress(await listRunProgressCounts(db, runIds));
}

/** Turn progress-count rows into the wire progress map, deduplicating dataset hashes. */
export function buildRunProgress(
  rows: readonly RunProgressCountRow[]
): Map<string, BenchmarkRunProgress> {
  const progress = new Map<string, BenchmarkRunProgress>();
  const currentDatasetHashes = new Map<string, string>();
  for (const row of rows) {
    // The identity ends with a hash of the dataset contents. A different hash
    // means the dataset changed after the run started, so the current dataset's
    // length is not this run's length. An engine-version bump alone keeps the
    // dataset, so the total stays known.
    const selectedRouter = row.kind === 'classifier' ? 'efficient' : row.router;
    const cacheKey = `${row.kind}:${selectedRouter}`;
    let currentDatasetHash = currentDatasetHashes.get(cacheKey);
    if (currentDatasetHash === undefined) {
      currentDatasetHash = datasetHashOf(computeEngineIdentity(row.kind, row.router));
      currentDatasetHashes.set(cacheKey, currentDatasetHash);
    }
    const datasetChanged = datasetHashOf(row.engineIdentity) !== currentDatasetHash;
    progress.set(row.runId, {
      completedCases: row.completedCases,
      totalCases: datasetChanged
        ? null
        : row.enqueuedModels *
          expectedCaseCount(row.kind, row.router, row.measurementRevision) *
          row.repetitions,
      failedCases: row.failedCases,
    });
  }
  return progress;
}

function datasetHashOf(engineIdentity: string): string {
  return engineIdentity.slice(engineIdentity.lastIndexOf(':') + 1);
}
