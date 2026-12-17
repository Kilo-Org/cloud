import { browser } from '#imports';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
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

export const useTabDebugger = () => {
  const queryClient = useQueryClient();
  const {
    data,
    error: tabsError,
    isError,
    isLoading,
  } = useQuery({
    queryFn: async () => {
      const [response, activeTabId] = await Promise.all([
        sendTabDebuggerRequest({ type: LIST_INSPECTABLE_TABS_MESSAGE }),
        getActiveTabId(browser.tabs),
      ]);

      if (!response.ok) {
        throw new Error(response.error);
      }

      if (response.type !== LIST_INSPECTABLE_TABS_MESSAGE) {
        throw new Error('Extension background returned the wrong response.');
      }

      return { activeTabId, tabs: response.tabs };
    },
    queryKey: getTabListQueryKey(),
  });

  useEffect(() => {
    const tabsApi = browser.tabs;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const invalidateTabs = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }

      timer = setTimeout(() => {
        timer = null;
        void queryClient.invalidateQueries({ queryKey: getTabListQueryKey() });
      }, TAB_EVENTS_DEBOUNCE_MS);
    };

    const handleUpdated = (
      _tabId: number,
      changeInfo: {
        readonly status?: string | undefined;
        readonly title?: string | undefined;
        readonly url?: string | undefined;
      }
    ) => {
      if (
        changeInfo.url !== undefined ||
        changeInfo.title !== undefined ||
        changeInfo.status !== undefined
      ) {
        invalidateTabs();
      }
    };

    tabsApi?.onCreated?.addListener(invalidateTabs);
    tabsApi?.onRemoved?.addListener(invalidateTabs);
    tabsApi?.onActivated?.addListener(invalidateTabs);
    tabsApi?.onReplaced?.addListener(invalidateTabs);
    tabsApi?.onAttached?.addListener(invalidateTabs);
    tabsApi?.onDetached?.addListener(invalidateTabs);
    tabsApi?.onUpdated?.addListener(handleUpdated);

    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }

      tabsApi?.onCreated?.removeListener(invalidateTabs);
      tabsApi?.onRemoved?.removeListener(invalidateTabs);
      tabsApi?.onActivated?.removeListener(invalidateTabs);
      tabsApi?.onReplaced?.removeListener(invalidateTabs);
      tabsApi?.onAttached?.removeListener(invalidateTabs);
      tabsApi?.onDetached?.removeListener(invalidateTabs);
      tabsApi?.onUpdated?.removeListener(handleUpdated);
    };
  }, [queryClient]);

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
