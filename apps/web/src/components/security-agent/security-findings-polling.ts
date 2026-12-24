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
  invalidation: FindingStatusInvalidation;
};

type PollableFinding = Pick<
  SecurityFindingWithRemediation,
  'id' | 'status' | 'analysis_status' | 'remediationSummary'
>;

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
  let changed = false;
  let lifecycleChanged = false;

  for (const id of requestedIds) {
    const next = byId.get(id);
    const prev = previous.get(id);

    if (!next) {
      // A requested visible finding disappeared (deleted or no longer visible).
      changed = true;
      lifecycleChanged = true;
      continue;
    }

    snapshots.set(id, next);
    if (isActiveFindingStatusSnapshot(next)) activeIds.push(id);

    if (!prev) {
      changed = true;
      continue;
    }

    if (!snapshotsEqual(prev, next)) {
      changed = true;
      if (prev.status !== next.status) lifecycleChanged = true;
    }
  }

  return {
    changed,
    lifecycleChanged,
    activeIds,
    snapshots,
    invalidation: {
      listFindings: changed,
      stats: lifecycleChanged,
    },
  };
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
  onInvalidate: (invalidation: FindingStatusInvalidation) => void;
}): void {
  const { activeIds, findings, enabled, queryOptions, onInvalidate } = params;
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

  const query = useQuery<FindingStatusSnapshot[]>({
    ...(queryOptions ?? {
      queryKey: ['security-finding-statuses', 'disabled'],
      queryFn: async (): Promise<FindingStatusSnapshot[]> => [],
    }),
    enabled: hasActiveIds,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    if (hasActiveIds) return;
    previousRef.current = new Map();
    lastStatusesRef.current = new Map();
    delayRef.current = null;
    processedRef.current = null;
  }, [hasActiveIds]);

  useEffect(() => {
    if (!hasActiveIds || query.data === undefined) return;

    const updatedAt = query.dataUpdatedAt ?? 0;
    const processed = processedRef.current;
    if (
      processed &&
      processed.data === query.data &&
      processed.updatedAt === updatedAt &&
      processed.idsKey === activeIdKey
    ) {
      return;
    }
    processedRef.current = { data: query.data, updatedAt, idsKey: activeIdKey };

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
      delayRef.current = null;
      onInvalidateRef.current(result.invalidation);
    } else {
      delayRef.current = getNextFindingStatusPollDelay(delayRef.current);
    }
  }, [activeIdKey, hasActiveIds, query.data, query.dataUpdatedAt, stableActiveIds]);

  useEffect(() => {
    if (!hasActiveIds || !query.isError) return;
    const errorUpdatedAt = query.errorUpdatedAt ?? 0;
    if (errorUpdatedAt === lastErrorUpdatedAtRef.current) return;
    lastErrorUpdatedAtRef.current = errorUpdatedAt;
    delayRef.current = getNextFindingStatusPollDelay(delayRef.current);
  }, [hasActiveIds, query.errorUpdatedAt, query.isError]);

  const refetch = query.refetch;
  useEffect(() => {
    if (!hasActiveIds || query.isFetching) return;
    if (query.data === undefined && !query.isError) return;

    const pendingIds = stableActiveIds.filter(id => {
      const snapshot = lastStatusesRef.current.get(id);
      return !snapshot || isActiveFindingStatusSnapshot(snapshot);
    });
    if (pendingIds.length === 0) return;

    const delay = delayRef.current ?? FINDING_STATUS_POLL_INITIAL_MS;
    const timer = setTimeout(() => {
      void refetch();
    }, delay);
    return () => clearTimeout(timer);
  }, [
    hasActiveIds,
    query.data,
    query.dataUpdatedAt,
    query.errorUpdatedAt,
    query.isError,
    query.isFetching,
    refetch,
    stableActiveIds,
  ]);
}
