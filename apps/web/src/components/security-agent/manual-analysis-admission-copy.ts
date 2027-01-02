import { isActiveAnalysisStatus } from '@kilocode/app-shared/security-agent';

export { manualAnalysisAdmissionCopy } from './security-agent-command-copy';

export const manualAnalysisCapacityFullCopy =
  'Analysis capacity is full. Wait for an active analysis to finish.';

type ManualAnalysisCapacityReservation = {
  findingId: string;
  runningCount: number;
  concurrencyLimit: number;
  startingAnalysisIds: ReadonlySet<string>;
  localReservationIds: Set<string>;
};

type OptimisticAnalysisFinding = {
  analysis_status?: string | null;
};

export function countOptimisticAdditionalAnalyses(params: {
  startingAnalysisIds: ReadonlySet<string>;
  findingsById: ReadonlyMap<string, OptimisticAnalysisFinding | undefined>;
  authoritativeActiveFindingIds?: readonly string[];
}): number {
  const { startingAnalysisIds, findingsById, authoritativeActiveFindingIds } = params;
  let count = 0;

  for (const findingId of startingAnalysisIds) {
    if (authoritativeActiveFindingIds !== undefined) {
      // The authoritative snapshot reports exactly which findings its running
      // count includes, so only starts missing from that list are optimistic.
      if (!authoritativeActiveFindingIds.includes(findingId)) count += 1;
      continue;
    }
    const finding = findingsById.get(findingId);
    if (!finding || isActiveAnalysisStatus(finding.analysis_status)) {
      continue;
    }
    count += 1;
  }

  return count;
}

export function tryReserveManualAnalysisCapacity({
  findingId,
  runningCount,
  concurrencyLimit,
  startingAnalysisIds,
  localReservationIds,
}: ManualAnalysisCapacityReservation): boolean {
  if (startingAnalysisIds.has(findingId) || localReservationIds.has(findingId)) return false;

  let unconfirmedReservationCount = 0;
  for (const reservedFindingId of localReservationIds) {
    if (!startingAnalysisIds.has(reservedFindingId)) unconfirmedReservationCount += 1;
  }
  if (runningCount + unconfirmedReservationCount >= concurrencyLimit) return false;

  localReservationIds.add(findingId);
  return true;
}

export function isAwaitingManualAnalysisAdmission(
  hasActiveStartCommand: boolean,
  analysisStatus: string | null | undefined
): boolean {
  return hasActiveStartCommand && !isActiveAnalysisStatus(analysisStatus);
}
