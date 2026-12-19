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
  // Incremented when tab tracking detaches or a tab event requests a refresh so
  // An in-flight snapshot is refreshed instead of committed as current.
  const tabsGenerationRef = useRef(0);
  // Mirrors the listener effect lifecycle; updated during render so a re-enable
  // Cannot race a pre-disable fetch settling before the passive effect runs.
  const trackingRef = useRef(enabled);
  trackingRef.current = enabled;
  const wasEnabledRef = useRef(enabled);
  const staleSnapshotRef = useRef<TabDebuggerSnapshot | null>(null);
  const awaitingFreshSnapshotRef = useRef(false);
  const {
    data,
    error: tabsError,
    isError,
    isLoading,
  } = useQuery({
    enabled,
    queryFn: ({ signal }) => {
      const isStale = (generation: number): boolean =>
        !signal.aborted && tabsGenerationRef.current !== generation && trackingRef.current;

      const loadStableSnapshot = async (generation: number): Promise<TabDebuggerSnapshot> => {
        let snapshot: TabDebuggerSnapshot | null = null;

        try {
          snapshot = await fetchTabDebuggerSnapshot();
        } catch (error) {
          if (!isStale(generation)) {
            throw error;
          }
        }

        if (snapshot === null || isStale(generation)) {
          return loadStableSnapshot(tabsGenerationRef.current);
        }

        return snapshot;
      };

      return loadStableSnapshot(tabsGenerationRef.current);
    },
    queryKey: getTabListQueryKey(),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
    // Each fetch produces a new snapshot object; skipping structural sharing
    // Ensures unchanged payloads still notify so cached tabs stay hidden until
    // The fresh fetch settles.
    structuralSharing: false,
  });

  if (!enabled) {
    wasEnabledRef.current = false;
    awaitingFreshSnapshotRef.current = false;
  } else if (!wasEnabledRef.current) {
    wasEnabledRef.current = true;
    staleSnapshotRef.current = data ?? null;
    awaitingFreshSnapshotRef.current = data !== undefined;
  } else if (awaitingFreshSnapshotRef.current && data !== staleSnapshotRef.current) {
    awaitingFreshSnapshotRef.current = false;
    staleSnapshotRef.current = null;
  }

  const isAwaitingFreshTabs = enabled && awaitingFreshSnapshotRef.current;

  useEffect(() => {
    if (!enabled) {
      return;
    }

    trackingRef.current = true;
    const tabsApi = browser.tabs;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flushTabs = () => {
      timer = null;
      tabsGenerationRef.current += 1;
      void queryClient.invalidateQueries({ queryKey: getTabListQueryKey() });
    };

    const scheduleFlush = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }

      timer = setTimeout(flushTabs, TAB_EVENTS_DEBOUNCE_MS);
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
        scheduleFlush();
      }
    };

    tabsApi?.onCreated?.addListener(scheduleFlush);
    tabsApi?.onRemoved?.addListener(scheduleFlush);
    tabsApi?.onActivated?.addListener(scheduleFlush);
    tabsApi?.onReplaced?.addListener(scheduleFlush);
    tabsApi?.onAttached?.addListener(scheduleFlush);
    tabsApi?.onDetached?.addListener(scheduleFlush);
    tabsApi?.onUpdated?.addListener(handleUpdated);

    return () => {
      trackingRef.current = false;
      tabsGenerationRef.current += 1;

      if (timer !== null) {
        clearTimeout(timer);
      }

      tabsApi?.onCreated?.removeListener(scheduleFlush);
      tabsApi?.onRemoved?.removeListener(scheduleFlush);
      tabsApi?.onActivated?.removeListener(scheduleFlush);
      tabsApi?.onReplaced?.removeListener(scheduleFlush);
      tabsApi?.onAttached?.removeListener(scheduleFlush);
      tabsApi?.onDetached?.removeListener(scheduleFlush);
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
