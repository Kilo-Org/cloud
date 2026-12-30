'use client';

import { useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getEffectiveRemediationStatus,
  isActiveRemediationStatus,
} from '@kilocode/app-shared/security-agent';
import type { SecurityFindingWithRemediation } from '@/lib/security-agent/db/security-remediation';

export const FINDING_STATUS_POLL_INITIAL_MS = 5000;
export const FINDING_STATUS_POLL_MAX_MS = 30000;

export type FindingStatusSnapshot = {
  id: string;
  status: string;
  analysisStatus: string | null;
  remediationStatus: string | null;
};

export type FindingStatusInvalidation = {
  listFindings: boolean;
  stats: boolean;
};

export type FindingStatusTransitionResult = {
  changed: boolean;
  lifecycleChanged: boolean;
  activeIds: string[];
  snapshots: Map<string, FindingStatusSnapshot>;
  changedSnapshots: FindingStatusSnapshot[];
  removedIds: string[];
  invalidation: FindingStatusInvalidation;
};

type PollableFinding = Pick<
  SecurityFindingWithRemediation,
  'id' | 'status' | 'analysis_status' | 'remediationSummary'
>;

export type PatchFindingsWithStatusDeltasResult<T extends PollableFinding> = {
  findings: readonly T[];
  needsRefetch: boolean;
};

export function isActiveFindingAnalysisStatus(status: string | null | undefined): boolean {
  return status === 'pending' || status === 'running';
}

export function isActiveFindingStatusSnapshot(
  snapshot: Pick<FindingStatusSnapshot, 'analysisStatus' | 'remediationStatus'>
): boolean {
  return (
    isActiveFindingAnalysisStatus(snapshot.analysisStatus) ||
    isActiveRemediationStatus(snapshot.remediationStatus)
  );
}

export function isVisibleFindingActive(finding: PollableFinding): boolean {
  return (
    isActiveFindingAnalysisStatus(finding.analysis_status) ||
    isActiveRemediationStatus(getEffectiveRemediationStatus(finding.remediationSummary))
  );
}

export function getActiveVisibleFindingIds(findings: readonly PollableFinding[]): string[] {
  const ids: string[] = [];
  for (const finding of findings) {
    if (isVisibleFindingActive(finding)) ids.push(finding.id);
  }
  return ids;
}

export function toFindingStatusSnapshot(finding: PollableFinding): FindingStatusSnapshot {
  return {
    id: finding.id,
    status: finding.status,
    analysisStatus: finding.analysis_status,
    remediationStatus: getEffectiveRemediationStatus(finding.remediationSummary),
  };
}

export function getNextFindingStatusPollDelay(previousDelayMs: number | null): number {
  if (previousDelayMs === null) return FINDING_STATUS_POLL_INITIAL_MS;
  return Math.min(previousDelayMs * 2, FINDING_STATUS_POLL_MAX_MS);
}

function snapshotsEqual(a: FindingStatusSnapshot, b: FindingStatusSnapshot): boolean {
  return (
    a.status === b.status &&
    (a.analysisStatus ?? null) === (b.analysisStatus ?? null) &&
    (a.remediationStatus ?? null) === (b.remediationStatus ?? null)
  );
}

export function detectFindingStatusTransitions(params: {
  previous: ReadonlyMap<string, FindingStatusSnapshot>;
  requestedIds: readonly string[];
  statuses: readonly FindingStatusSnapshot[];
}): FindingStatusTransitionResult {
  const { previous, requestedIds, statuses } = params;
  const byId = new Map(statuses.map(status => [status.id, status]));
  const snapshots = new Map<string, FindingStatusSnapshot>();
  const activeIds: string[] = [];
  const changedSnapshots: FindingStatusSnapshot[] = [];
  const removedIds: string[] = [];
  let changed = false;
  let lifecycleChanged = false;

  for (const id of requestedIds) {
    const next = byId.get(id);
    const prev = previous.get(id);

    if (!next) {
      // A requested visible finding disappeared (deleted or no longer visible).
      changed = true;
      lifecycleChanged = true;
      removedIds.push(id);
      continue;
    }

    snapshots.set(id, next);
    if (isActiveFindingStatusSnapshot(next)) activeIds.push(id);

    if (!prev) {
      changed = true;
      changedSnapshots.push(next);
      continue;
    }

    if (!snapshotsEqual(prev, next)) {
      changed = true;
      changedSnapshots.push(next);
      if (prev.status !== next.status) lifecycleChanged = true;
    }
  }

  return {
    changed,
    lifecycleChanged,
    activeIds,
    snapshots,
    changedSnapshots,
    removedIds,
    invalidation: {
      listFindings: changed,
      stats: lifecycleChanged,
    },
  };
}

export function patchFindingsWithStatusDeltas<T extends PollableFinding>(
  findings: readonly T[],
  changedSnapshots: readonly FindingStatusSnapshot[]
): PatchFindingsWithStatusDeltasResult<T> {
  if (changedSnapshots.length === 0) return { findings, needsRefetch: false };
  const snapshotsById = new Map(changedSnapshots.map(snapshot => [snapshot.id, snapshot]));
  let nextFindings: T[] | null = null;
  let needsRefetch = false;

  for (let index = 0; index < findings.length; index += 1) {
    const finding = findings[index];
    const snapshot = snapshotsById.get(finding.id);
    if (!snapshot) continue;

    let nextFinding = finding;
    let rowChanged = false;

    if (snapshot.status !== finding.status) {
      needsRefetch = true;
    }

    const currentAnalysisStatus = finding.analysis_status ?? null;
    const nextAnalysisStatus = snapshot.analysisStatus ?? null;
    if (currentAnalysisStatus !== nextAnalysisStatus) {
      // Only an in-flight analysis status change is safe to patch: terminal
      // analysis transitions also populate `analysis`, `analysis_error`, and
      // `remediationCapability`, which a status snapshot cannot carry.
      if (
        isActiveFindingAnalysisStatus(currentAnalysisStatus) &&
        isActiveFindingAnalysisStatus(nextAnalysisStatus)
      ) {
        nextFinding = { ...nextFinding, analysis_status: snapshot.analysisStatus } as T;
        rowChanged = true;
      } else {
        needsRefetch = true;
      }
    }

    const currentRemediationStatus = getEffectiveRemediationStatus(finding.remediationSummary);
    if ((currentRemediationStatus ?? null) !== (snapshot.remediationStatus ?? null)) {
      // Remediation transitions refresh capability fields, summary outcome/PR
      // data, and possibly a new latest attempt id, so always refetch.
      needsRefetch = true;
    }

    if (rowChanged) {
      if (nextFindings === null) nextFindings = findings.slice();
      nextFindings[index] = nextFinding;
    }
  }

  if (needsRefetch) return { findings, needsRefetch: true };
  return { findings: nextFindings ?? findings, needsRefetch: false };
}

type FindingStatusQueryOptions = {
  queryKey: readonly unknown[];
  // Accepts any tRPC queryFn signature; the hook only spreads it into useQuery.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn?: (...args: any[]) => FindingStatusSnapshot[] | Promise<FindingStatusSnapshot[]>;
};

export function useScopedFindingStatusPolling(params: {
  activeIds: readonly string[];
  findings: readonly SecurityFindingWithRemediation[];
  enabled: boolean;
  queryOptions: FindingStatusQueryOptions | null;
  onInvalidate: (
    invalidation: FindingStatusInvalidation,
    transition: FindingStatusTransitionResult
  ) => void;
  keepPollingWhileEnabled?: boolean;
}): void {
  const {
    activeIds,
    findings,
    enabled,
    queryOptions,
    onInvalidate,
    keepPollingWhileEnabled = false,
  } = params;
  const activeIdKey = activeIds.join('\u0000');
  const stableActiveIds = useMemo(
    () => (activeIdKey ? activeIdKey.split('\u0000') : []),
    [activeIdKey]
  );
  const hasActiveIds = enabled && stableActiveIds.length > 0 && queryOptions !== null;

  const baselineRef = useRef(findings);
  baselineRef.current = findings;
  const onInvalidateRef = useRef(onInvalidate);
  onInvalidateRef.current = onInvalidate;
  const previousRef = useRef<Map<string, FindingStatusSnapshot>>(new Map());
  const lastStatusesRef = useRef<Map<string, FindingStatusSnapshot>>(new Map());
  const delayRef = useRef<number | null>(null);
  const processedRef = useRef<{
    data: unknown;
    updatedAt: number;
    idsKey: string;
  } | null>(null);
  const lastErrorUpdatedAtRef = useRef(0);
  const activeKeyRef = useRef<string | null>(null);
  const activeGenerationRef = useRef(0);
  const refetchedGenerationRef = useRef(-1);
  // Cached query data from a previous activation is not authoritative for a
  // finding that is active again; remember it so we refetch and ignore it until
  // the new response arrives.
  const staleSnapshotRef = useRef<{ data: unknown; updatedAt: number } | null>(null);
  const queryDataRef = useRef<{ data: unknown; updatedAt: number }>({
    data: undefined,
    updatedAt: 0,
  });

  const query = useQuery<FindingStatusSnapshot[]>({
    ...(queryOptions ?? {
      queryKey: ['security-finding-statuses', 'disabled'],
      queryFn: async (): Promise<FindingStatusSnapshot[]> => [],
    }),
    enabled: hasActiveIds,
    refetchOnWindowFocus: false,
  });
  const queryDataUpdatedAt = query.dataUpdatedAt ?? 0;
  queryDataRef.current = { data: query.data, updatedAt: queryDataUpdatedAt };

  useEffect(() => {
    if (!hasActiveIds) {
      activeKeyRef.current = null;
      previousRef.current = new Map();
      lastStatusesRef.current = new Map();
      delayRef.current = null;
      processedRef.current = null;
      lastErrorUpdatedAtRef.current = 0;
      staleSnapshotRef.current = null;
      refetchedGenerationRef.current = -1;
      return;
    }
    if (activeKeyRef.current === activeIdKey) return;
    activeKeyRef.current = activeIdKey;
    activeGenerationRef.current += 1;
    previousRef.current = new Map();
    lastStatusesRef.current = new Map();
    delayRef.current = null;
    processedRef.current = null;
    lastErrorUpdatedAtRef.current = 0;
    refetchedGenerationRef.current = -1;
    const current = queryDataRef.current;
    staleSnapshotRef.current =
      current.data !== undefined ? { data: current.data, updatedAt: current.updatedAt } : null;
  }, [activeIdKey, hasActiveIds]);

  const refetch = query.refetch;
  useEffect(() => {
    if (!hasActiveIds) return;
    if (refetchedGenerationRef.current === activeGenerationRef.current) return;
    const stale = staleSnapshotRef.current;
    if (
      stale === null ||
      query.data === undefined ||
      query.data !== stale.data ||
      queryDataUpdatedAt !== stale.updatedAt
    ) {
      return;
    }
    if (query.isFetching) return;
    refetchedGenerationRef.current = activeGenerationRef.current;
    void refetch();
  }, [activeIdKey, hasActiveIds, query.data, queryDataUpdatedAt, query.isFetching, refetch]);

  useEffect(() => {
    if (!hasActiveIds || query.data === undefined) return;
    const stale = staleSnapshotRef.current;
    if (stale !== null && query.data === stale.data && queryDataUpdatedAt === stale.updatedAt) {
      return;
    }

    const processed = processedRef.current;
    if (
      processed &&
      processed.data === query.data &&
      processed.updatedAt === queryDataUpdatedAt &&
      processed.idsKey === activeIdKey
    ) {
      return;
    }
    processedRef.current = { data: query.data, updatedAt: queryDataUpdatedAt, idsKey: activeIdKey };

    const baseline = new Map(
      baselineRef.current.map(finding => [finding.id, toFindingStatusSnapshot(finding)])
    );
    const previous = new Map<string, FindingStatusSnapshot>();
    for (const id of stableActiveIds) {
      const snapshot = previousRef.current.get(id) ?? baseline.get(id);
      if (snapshot) previous.set(id, snapshot);
    }

    const result = detectFindingStatusTransitions({
      previous,
      requestedIds: stableActiveIds,
      statuses: query.data,
    });
    previousRef.current = result.snapshots;
    lastStatusesRef.current = result.snapshots;

    if (result.changed) {
      delayRef.current = FINDING_STATUS_POLL_INITIAL_MS;
      onInvalidateRef.current(result.invalidation, result);
    } else {
      delayRef.current = getNextFindingStatusPollDelay(delayRef.current);
    }
  }, [activeIdKey, hasActiveIds, query.data, queryDataUpdatedAt, stableActiveIds]);

  useEffect(() => {
    if (!hasActiveIds || !query.isError) return;
    const errorUpdatedAt = query.errorUpdatedAt ?? 0;
    if (errorUpdatedAt === lastErrorUpdatedAtRef.current) return;
    lastErrorUpdatedAtRef.current = errorUpdatedAt;
    delayRef.current = getNextFindingStatusPollDelay(delayRef.current);
  }, [hasActiveIds, query.errorUpdatedAt, query.isError]);

  useEffect(() => {
    if (!hasActiveIds || query.isFetching) return;
    if (query.data === undefined && !query.isError) return;

    const stale = staleSnapshotRef.current;
    const dataIsFresh =
      query.data !== undefined &&
      !(stale !== null && query.data === stale.data && queryDataUpdatedAt === stale.updatedAt);
    const pendingIds = keepPollingWhileEnabled
      ? stableActiveIds
      : dataIsFresh
        ? stableActiveIds.filter(id => {
            const snapshot = lastStatusesRef.current.get(id);
            return !snapshot || isActiveFindingStatusSnapshot(snapshot);
          })
        : stableActiveIds;
    if (pendingIds.length === 0) return;

    const delay = delayRef.current ?? FINDING_STATUS_POLL_INITIAL_MS;
    const timer = setTimeout(() => {
      void refetch();
    }, delay);
    return () => clearTimeout(timer);
  }, [
    activeIdKey,
    hasActiveIds,
    query.data,
    queryDataUpdatedAt,
    query.errorUpdatedAt,
    query.isError,
    query.isFetching,
    keepPollingWhileEnabled,
    refetch,
    stableActiveIds,
  ]);
}
