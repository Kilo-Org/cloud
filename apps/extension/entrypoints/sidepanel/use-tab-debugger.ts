/* eslint-disable max-lines -- snapshot fetching, active-tab stabilization and event listeners share one hook contract */
import { browser } from '#imports';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { getTabListQueryKey } from '@/src/shared/side-panel-query-options';
import { LIST_INSPECTABLE_TABS_MESSAGE, isTabDebuggerResponse } from '@/src/shared/tab-debugger';
import type {
  InspectableTab,
  TabDebuggerRequest,
  TabDebuggerResponse,
} from '@/src/shared/tab-debugger';

const getErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const sendTabDebuggerRequest = async (
  request: TabDebuggerRequest
): Promise<TabDebuggerResponse> => {
  const response: unknown = await browser.runtime.sendMessage(request);

  if (!isTabDebuggerResponse(response)) {
    return { error: 'Extension background returned an invalid response.', ok: false };
  }

  return response;
};

interface TabsQueryApi {
  readonly query: (queryInfo: {
    readonly active: true;
    readonly currentWindow: true;
  }) => Promise<readonly { readonly id?: number | undefined }[]>;
}

const activeTabIdSchema = z.looseObject({ id: z.number().optional() });

/**
 * Best-effort active-tab lookup for the side panel's own window.
 * Never throws: query failures and invalid ids degrade to `undefined`.
 */
export const getActiveTabId = async (tabsApi: TabsQueryApi): Promise<number | undefined> => {
  try {
    const tabs = await tabsApi.query({ active: true, currentWindow: true });
    const firstTab = activeTabIdSchema.safeParse(tabs[0]);

    return firstTab.success ? firstTab.data.id : undefined;
  } catch {
    return undefined;
  }
};

const TAB_EVENTS_DEBOUNCE_MS = 100;

const EMPTY_TABS: InspectableTab[] = [];

export interface TabDebuggerSnapshot {
  readonly activeTabId: number | undefined;
  readonly tabs: InspectableTab[];
}

interface TabListQueryData extends TabDebuggerSnapshot {
  readonly snapshotId: number;
}

// Shared across hook instances because the query cache is shared and outlives
// A single panel mount. Snapshot ids must stay unique per fetch, even when a
// New hook instance reads a cache entry populated by a previous mount.
let nextSnapshotId = 0;

const parseInspectableTabsResponse = (response: TabDebuggerResponse): InspectableTab[] => {
  if (!response.ok) {
    throw new Error(response.error);
  }

  if (response.type !== LIST_INSPECTABLE_TABS_MESSAGE) {
    throw new Error('Extension background returned the wrong response.');
  }

  return response.tabs;
};

/**
 * Resolves the current inspectable tabs and active tab without relying on the
 * hook's cache. Hidden panels detach tab tracking, so callers that must act on
 * the live browser state before consuming a request need a fresh snapshot.
 */
export const fetchTabDebuggerSnapshot = async (): Promise<TabDebuggerSnapshot> => {
  const [response, activeTabId] = await Promise.all([
    sendTabDebuggerRequest({ type: LIST_INSPECTABLE_TABS_MESSAGE }),
    getActiveTabId(browser.tabs),
  ]);

  return { activeTabId, tabs: parseInspectableTabsResponse(response) };
};

export const useTabDebugger = ({
  enabled = true,
}: {
  readonly enabled?: boolean;
} = {}) => {
  const queryClient = useQueryClient();
  // Monotonic counter shared between active-tab lookups and query fetches so
  // Stale results (out-of-order `getActiveTabId` calls or an in-flight refetch
  // Started before an activation) cannot overwrite a newer `activeTabId`.
  const activeTabSeqRef = useRef(0);
  // Incremented whenever tab tracking detaches so an in-flight snapshot from
  // Before the detach is refreshed instead of committed as current.
  const tabsGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const {
    data,
    error: tabsError,
    isError,
    isLoading,
  } = useQuery({
    enabled,
    queryFn: () => {
      const resolveStableActiveTabId = async (
        activeTabId: number | undefined,
        stableSeq: number
      ): Promise<number | undefined> => {
        if (activeTabSeqRef.current === stableSeq) {
          return activeTabId;
        }

        const nextSeq = activeTabSeqRef.current;
        const nextActiveTabId = await getActiveTabId(browser.tabs);

        return nextSeq === activeTabSeqRef.current
          ? nextActiveTabId
          : resolveStableActiveTabId(nextActiveTabId, nextSeq);
      };

      const loadSnapshot = async (generation: number): Promise<TabDebuggerSnapshot | null> => {
        try {
          return await fetchTabDebuggerSnapshot();
        } catch (error) {
          if (
            tabsGenerationRef.current !== generation &&
            mountedRef.current &&
            enabledRef.current
          ) {
            return null;
          }

          throw error;
        }
      };

      const fetchStableSnapshot = async (
        seq: number,
        generation: number
      ): Promise<TabListQueryData> => {
        const snapshot = await loadSnapshot(generation);

        if (snapshot === null) {
          return fetchStableSnapshot(++activeTabSeqRef.current, tabsGenerationRef.current);
        }

        if (tabsGenerationRef.current !== generation) {
          if (mountedRef.current && enabledRef.current) {
            return fetchStableSnapshot(++activeTabSeqRef.current, tabsGenerationRef.current);
          }

          return {
            activeTabId: snapshot.activeTabId,
            snapshotId: ++nextSnapshotId,
            tabs: snapshot.tabs,
          };
        }

        const activeTabId = await resolveStableActiveTabId(snapshot.activeTabId, seq);

        if (tabsGenerationRef.current !== generation && mountedRef.current && enabledRef.current) {
          return fetchStableSnapshot(++activeTabSeqRef.current, tabsGenerationRef.current);
        }

        return { activeTabId, snapshotId: ++nextSnapshotId, tabs: snapshot.tabs };
      };

      return fetchStableSnapshot(++activeTabSeqRef.current, tabsGenerationRef.current);
    },
    queryKey: getTabListQueryKey(),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });

  const wasEnabledRef = useRef(enabled);
  const staleSnapshotIdRef = useRef<number | undefined>(0);

  if (!enabled) {
    wasEnabledRef.current = false;
  } else if (!wasEnabledRef.current) {
    wasEnabledRef.current = true;
    staleSnapshotIdRef.current = data?.snapshotId;
  }

  const isAwaitingFreshTabs =
    enabled &&
    data !== undefined &&
    staleSnapshotIdRef.current !== undefined &&
    data.snapshotId === staleSnapshotIdRef.current;

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const tabsApi = browser.tabs;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pendingInvalidate = false;
    let pendingActivation = false;

    const refreshActiveTabId = async (): Promise<void> => {
      const seq = ++activeTabSeqRef.current;
      const activeTabId = await getActiveTabId(tabsApi);

      if (cancelled || seq !== activeTabSeqRef.current) {
        return;
      }

      const queryKey = getTabListQueryKey();
      const state = queryClient.getQueryState<TabListQueryData>(queryKey);

      if (state?.status !== 'success' || state.data === undefined) {
        // The initial/refetching or errored query owns the cache entry;
        // Invalidate so the fresh active tab id and tab list are refetched.
        void queryClient.invalidateQueries({ queryKey });
        return;
      }

      if (state.data.activeTabId === activeTabId) {
        return;
      }

      queryClient.setQueryData<TabListQueryData>(queryKey, { ...state.data, activeTabId });
    };

    const flushTabs = () => {
      timer = null;
      const shouldInvalidate = pendingInvalidate;
      const shouldRefreshActiveTab = pendingActivation;
      pendingInvalidate = false;
      pendingActivation = false;

      if (shouldInvalidate) {
        // A structural invalidation refetches both the tab list and the active
        // Tab id, so it subsumes a coalesced activation refresh.
        void queryClient.invalidateQueries({ queryKey: getTabListQueryKey() });
      } else if (shouldRefreshActiveTab) {
        void refreshActiveTabId();
      }
    };

    const scheduleFlush = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }

      timer = setTimeout(flushTabs, TAB_EVENTS_DEBOUNCE_MS);
    };

    const invalidateTabs = () => {
      pendingInvalidate = true;
      scheduleFlush();
    };

    const handleUpdated = (
      _tabId: number,
      changeInfo: {
        readonly status?: string | undefined;
        readonly title?: string | undefined;
        readonly url?: string | undefined;
      }
    ) => {
      if (changeInfo.url !== undefined || changeInfo.title !== undefined) {
        invalidateTabs();
      }
    };

    const handleActivated = (): void => {
      activeTabSeqRef.current += 1;
      pendingActivation = true;
      scheduleFlush();
    };

    tabsApi?.onCreated?.addListener(invalidateTabs);
    tabsApi?.onRemoved?.addListener(invalidateTabs);
    tabsApi?.onActivated?.addListener(handleActivated);
    tabsApi?.onReplaced?.addListener(invalidateTabs);
    tabsApi?.onAttached?.addListener(invalidateTabs);
    tabsApi?.onDetached?.addListener(invalidateTabs);
    tabsApi?.onUpdated?.addListener(handleUpdated);

    return () => {
      cancelled = true;
      activeTabSeqRef.current += 1;
      tabsGenerationRef.current += 1;

      if (timer !== null) {
        clearTimeout(timer);
      }

      tabsApi?.onCreated?.removeListener(invalidateTabs);
      tabsApi?.onRemoved?.removeListener(invalidateTabs);
      tabsApi?.onActivated?.removeListener(handleActivated);
      tabsApi?.onReplaced?.removeListener(invalidateTabs);
      tabsApi?.onAttached?.removeListener(invalidateTabs);
      tabsApi?.onDetached?.removeListener(invalidateTabs);
      tabsApi?.onUpdated?.removeListener(handleUpdated);
    };
  }, [enabled, queryClient]);

  const exposeData = enabled && !isError && !isAwaitingFreshTabs;
  const inspectableTabs = exposeData ? (data?.tabs ?? EMPTY_TABS) : EMPTY_TABS;
  const activeTabId = exposeData ? data?.activeTabId : undefined;
  const tabDebuggerError =
    tabsError === null ? undefined : getErrorMessage(tabsError, 'Failed to load tabs.');

  return {
    activeTabId,
    inspectableTabs,
    isLoadingTabs: isLoading || (isAwaitingFreshTabs && !isError),
    tabDebuggerError,
  };
};
