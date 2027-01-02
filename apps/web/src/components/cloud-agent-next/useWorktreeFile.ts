'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRawTRPCClient } from '@/lib/trpc/utils';
import { useSavedWorktreeChanges } from './useSavedWorktreeChanges';
import { getWorktreeFileQueryKey } from './worktree-changes';
import { getSavedWorktreeFileState, selectSavedWorktreeFile } from './worktree-file';
import type {
  GetWorktreeFileOutput,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';

type ColdFileState =
  | { key: string; status: 'loading' }
  | { key: string; status: 'success'; result: GetWorktreeFileOutput }
  | { key: string; status: 'error' };

type ColdFileRequest = {
  promise: Promise<GetWorktreeFileOutput>;
  controller: AbortController;
  subscribers: number;
  settled: boolean;
};

const coldFileRequests = new WeakMap<QueryClient, Map<string, ColdFileRequest>>();

export function useWorktreeFile({
  userId,
  cloudAgentSessionId,
  organizationId,
  worktreeId,
  path,
  scope,
}: {
  userId: string;
  cloudAgentSessionId: string;
  organizationId?: string;
  worktreeId?: string;
  path: string;
  scope?: WorktreeFileQuery['scope'];
}) {
  const trpcClient = useRawTRPCClient();
  const trpcClientRef = useRef(trpcClient);
  trpcClientRef.current = trpcClient;
  const queryClient = useQueryClient();
  const { saved } = useSavedWorktreeChanges({
    userId,
    cloudAgentSessionId,
    organizationId,
    worktreeId,
    enabled: true,
  });
  const snapshot = saved.data?.snapshot;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const selectedEntry = selectSavedWorktreeFile(snapshot, path, scope);
  const expectedRevision = selectedEntry?.revision ?? 1;
  const selectedScope = selectedEntry?.scope ?? scope;
  const selectionKey =
    selectedEntry === undefined ? null : JSON.stringify([expectedRevision, selectedScope ?? null]);
  const input = { cloudAgentSessionId, path, scope: selectedScope, expectedRevision };
  const coldKey = JSON.stringify([
    userId,
    organizationId ?? null,
    worktreeId === undefined ? ['session', cloudAgentSessionId] : ['worktree', worktreeId],
    scope ?? null,
    path,
  ]);
  const startedColdKeys = useRef(new Set<string>());
  const coldFailureSelection = useRef<string | null>(null);
  const [coldState, setColdState] = useState<ColdFileState | null>(null);
  const [transferredColdKey, setTransferredColdKey] = useState<string | null>(null);

  useEffect(() => {
    if (saved.isError) return;
    if (snapshotRef.current !== undefined) return;
    if (startedColdKeys.current.has(coldKey)) return;
    startedColdKeys.current.add(coldKey);
    setColdState({ key: coldKey, status: 'loading' });
    let requests = coldFileRequests.get(queryClient);
    if (requests === undefined) {
      requests = new Map();
      coldFileRequests.set(queryClient, requests);
    }
    let request = requests.get(coldKey);
    if (request === undefined) {
      const controller = new AbortController();
      const coldInput = {
        cloudAgentSessionId,
        path,
        ...(scope === undefined ? {} : { scope }),
      };
      const promise = organizationId
        ? trpcClientRef.current.organizations.cloudAgentNext.getWorktreeFile.query(
            { ...coldInput, organizationId },
            { signal: controller.signal }
          )
        : trpcClientRef.current.cloudAgentNext.getWorktreeFile.query(coldInput, {
            signal: controller.signal,
          });
      const created: ColdFileRequest = { promise, controller, subscribers: 0, settled: false };
      requests.set(coldKey, created);
      const finish = () => {
        created.settled = true;
        if (requests.get(coldKey) === created) requests.delete(coldKey);
      };
      void promise.then(finish, finish);
      request = created;
    }
    const current = request;
    let cancelled = false;
    current.subscribers += 1;
    void current.promise.then(
      result => {
        if (cancelled || current.controller.signal.aborted) return;
        setColdState({ key: coldKey, status: 'success', result });
      },
      () => {
        if (cancelled || current.controller.signal.aborted) return;
        startedColdKeys.current.delete(coldKey);
        setColdState({ key: coldKey, status: 'error' });
      }
    );
    return () => {
      cancelled = true;
      startedColdKeys.current.delete(coldKey);
      setColdState(current =>
        current?.key === coldKey && current.status === 'loading' ? null : current
      );
      current.subscribers -= 1;
      if (current.subscribers === 0 && !current.settled) {
        current.controller.abort();
        if (requests.get(coldKey) === current) requests.delete(coldKey);
      }
    };
  }, [cloudAgentSessionId, coldKey, organizationId, path, queryClient, saved.isError, scope]);

  const coldForCurrent = coldState?.key === coldKey ? coldState : null;
  const coldResult = coldForCurrent?.status === 'success' ? coldForCurrent.result : undefined;
  const coldTransferred = transferredColdKey === coldKey;
  const coldNeedsTransfer = coldResult !== undefined && !coldTransferred;
  const coldPendingForKey = startedColdKeys.current.has(coldKey) && !coldTransferred;
  const coldTransferPending =
    coldPendingForKey || coldForCurrent?.status === 'loading' || coldNeedsTransfer;
  const coldFailed = coldForCurrent?.status === 'error';

  useEffect(() => {
    if (!coldFailed) {
      coldFailureSelection.current = null;
      return;
    }
    if (selectionKey === null) return;
    if (coldFailureSelection.current === null) {
      coldFailureSelection.current = selectionKey;
      return;
    }
    if (coldFailureSelection.current !== selectionKey) {
      coldFailureSelection.current = null;
      setColdState(current =>
        current?.key === coldKey && current.status === 'error' ? null : current
      );
    }
  }, [coldFailed, coldKey, selectionKey]);

  useEffect(() => {
    if (!coldNeedsTransfer || coldResult === undefined) return;
    if (saved.data === undefined && !saved.isError) return;
    if (!saved.isError && selectedEntry !== undefined) {
      const fileResult =
        coldResult.status === 'available' || coldResult.status === 'omitted'
          ? coldResult.file
          : undefined;
      // Outcomes without a file record only describe the snapshot the server read during the
      // parallel cold request. Seed them into the selected revision's permanent cache only when
      // that outcome carries the same revision the summary resolved to.
      const safeOutcome =
        fileResult !== undefined ||
        ((coldResult.status === 'no_longer_listed' || coldResult.status === 'stale') &&
          coldResult.currentRevision === selectedEntry.revision);
      if (safeOutcome) {
        const key = getWorktreeFileQueryKey({
          userId,
          cloudAgentSessionId,
          organizationId,
          worktreeId,
          path,
          scope: fileResult?.scope ?? selectedEntry.scope ?? scope,
          expectedRevision: fileResult?.revision ?? selectedEntry.revision,
        });
        queryClient.setQueryData(key, coldResult);
      }
    }
    setTransferredColdKey(coldKey);
  }, [
    cloudAgentSessionId,
    coldKey,
    coldNeedsTransfer,
    coldResult,
    organizationId,
    path,
    queryClient,
    saved.data,
    saved.isError,
    scope,
    selectedEntry,
    userId,
    worktreeId,
  ]);

  const file = useQuery({
    queryKey: getWorktreeFileQueryKey({ ...input, userId, organizationId, worktreeId }),
    queryFn: ({ signal }) =>
      organizationId
        ? trpcClient.organizations.cloudAgentNext.getWorktreeFile.query(
            { ...input, organizationId },
            { signal }
          )
        : trpcClient.cloudAgentNext.getWorktreeFile.query(input, { signal }),
    enabled: !saved.isError && selectedEntry !== undefined && !coldTransferPending && !coldFailed,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: false,
  });
  const exactHasOutcome = file.data !== undefined || file.isError;

  useEffect(() => {
    if (file.data === undefined || !coldFailed) return;
    setColdState(current =>
      current?.key === coldKey && current.status === 'error' ? null : current
    );
  }, [coldFailed, coldKey, file.data]);
  const result = exactHasOutcome ? file.data : coldTransferred ? undefined : coldResult;
  const fileError = exactHasOutcome ? file.isError : coldFailed;
  const state = getSavedWorktreeFileState({
    snapshot,
    path,
    scope,
    selectedEntry,
    result,
    summaryError: saved.isError,
    fileError,
  });
  const identity = JSON.stringify([
    userId,
    organizationId ?? null,
    cloudAgentSessionId,
    path,
    scope ?? null,
    selectedScope ?? null,
  ]);
  const requestKey = JSON.stringify([identity, expectedRevision]);
  const activeRequest = useRef<string | null>(null);
  const retriedIdentity = useRef<string | null>(null);

  useEffect(() => {
    activeRequest.current = requestKey;
    if (state.status === 'available' || state.status === 'omitted') {
      retriedIdentity.current = null;
    } else if (state.status === 'stale' && retriedIdentity.current !== identity) {
      retriedIdentity.current = identity;
      void saved.refetch().then(result => {
        const nextEntry = selectSavedWorktreeFile(result.data?.snapshot, path, scope);
        if (
          activeRequest.current === requestKey &&
          !result.isError &&
          nextEntry?.scope === selectedScope &&
          nextEntry?.revision === expectedRevision
        ) {
          void file.refetch();
        }
      });
    }
    return () => {
      activeRequest.current = null;
    };
  }, [
    state.status,
    identity,
    requestKey,
    path,
    scope,
    selectedScope,
    expectedRevision,
    saved.refetch,
    file.refetch,
  ]);

  async function reload() {
    retriedIdentity.current = identity;
    const result = await saved.refetch();
    const nextEntry = selectSavedWorktreeFile(result.data?.snapshot, path, scope);
    if (
      activeRequest.current === requestKey &&
      !result.isError &&
      nextEntry?.scope === selectedScope &&
      nextEntry?.revision === expectedRevision
    ) {
      await file.refetch();
    }
  }

  return {
    state,
    isFetching:
      saved.isFetching ||
      file.isFetching ||
      (!saved.isError && coldForCurrent?.status === 'loading'),
    reload,
    snapshot,
    selectedEntry,
  };
}
