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
  const {
    data,
    error: tabsError,
    isError,
    isLoading,
  } = useQuery({
    enabled,
    queryFn: async () => {
      const seq = ++activeTabSeqRef.current;
      const [response, initialActiveTabId] = await Promise.all([
        sendTabDebuggerRequest({ type: LIST_INSPECTABLE_TABS_MESSAGE }),
        getActiveTabId(browser.tabs),
      ]);

      if (!response.ok) {
        throw new Error(response.error);
      }

      if (response.type !== LIST_INSPECTABLE_TABS_MESSAGE) {
        throw new Error('Extension background returned the wrong response.');
      }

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

      return {
        activeTabId: await resolveStableActiveTabId(initialActiveTabId, seq),
        tabs: response.tabs,
      };
    },
    queryKey: getTabListQueryKey(),
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    staleTime: 0,
  });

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
      const state = queryClient.getQueryState<{
        readonly activeTabId: number | undefined;
        readonly tabs: readonly InspectableTab[];
      }>(queryKey);

      if (state?.status !== 'success' || state.data === undefined) {
        // The initial/refetching or errored query owns the cache entry;
        // Invalidate so the fresh active tab id and tab list are refetched.
        void queryClient.invalidateQueries({ queryKey });
        return;
      }

      if (state.data.activeTabId === activeTabId) {
        return;
      }

      queryClient.setQueryData<{
        readonly activeTabId: number | undefined;
        readonly tabs: readonly InspectableTab[];
      }>(queryKey, { ...state.data, activeTabId });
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

  const inspectableTabs = isError ? EMPTY_TABS : (data?.tabs ?? EMPTY_TABS);
  const activeTabId = data?.activeTabId;
  const tabDebuggerError =
    tabsError === null ? undefined : getErrorMessage(tabsError, 'Failed to load tabs.');

  return {
    activeTabId,
    inspectableTabs,
    isLoadingTabs: isLoading,
    tabDebuggerError,
  };
};
