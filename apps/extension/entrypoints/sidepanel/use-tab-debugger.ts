import { browser } from '#imports';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { getTabListQueryKey } from '@/src/shared/side-panel-query-options';
import { deriveInspectableTabState } from '@/src/shared/tab-debugger-selection';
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
const EMPTY_INSPECTABLE_TABS: InspectableTab[] = [];

let rememberedSelectedTabId: number | null = null;

export const useTabDebugger = ({
  enabled = true,
}: { readonly enabled?: boolean | undefined } = {}) => {
  const queryClient = useQueryClient();
  const selectedTabIdRef = useRef<number | undefined>(rememberedSelectedTabId ?? undefined);
  const hasLoadedTabsRef = useRef(false);
  const [, setSelectionVersion] = useState(0);
  const {
    data,
    error: tabsError,
    isError,
    isLoading,
    refetch,
  } = useQuery({
    enabled,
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
    if (!enabled) {
      return;
    }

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
        readonly title?: string | undefined;
        readonly url?: string | undefined;
      }
    ) => {
      if (changeInfo.url !== undefined || changeInfo.title !== undefined) {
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
  }, [enabled, queryClient]);

  const tabs = data?.tabs;
  const activeTabId = data?.activeTabId;
  const nextState = deriveInspectableTabState({
    currentSelectedTabId: selectedTabIdRef.current,
    hasLoadedTabs: hasLoadedTabsRef.current,
    isError,
    tabs,
  });

  if (nextState !== undefined) {
    const { hasLoadedTabs: nextHasLoadedTabs, selectedTabId: nextSelectedTabId } = nextState;

    hasLoadedTabsRef.current = nextHasLoadedTabs;
    selectedTabIdRef.current = nextSelectedTabId;
  }

  const nextRememberedSelectedTabId = nextState?.rememberedSelectedTabId;

  useEffect(() => {
    if (nextRememberedSelectedTabId !== undefined) {
      rememberedSelectedTabId = nextRememberedSelectedTabId;
    }
  }, [nextRememberedSelectedTabId]);

  const inspectableTabs = nextState?.inspectableTabs ?? EMPTY_INSPECTABLE_TABS;
  const selectedTabId =
    nextState === undefined ? selectedTabIdRef.current : nextState.selectedTabId;

  const loadInspectableTabs = useCallback(
    async (_options: { readonly showLoading?: boolean } = {}): Promise<void> => {
      await refetch();
    },
    [refetch]
  );

  const tabDebuggerError =
    tabsError === null ? undefined : getErrorMessage(tabsError, 'Failed to load tabs.');

  const selectTab = useCallback((tabId: number): void => {
    rememberedSelectedTabId = tabId;
    selectedTabIdRef.current = tabId;
    setSelectionVersion(version => version + 1);
  }, []);

  const selectDefaultTab = useCallback((): void => {
    const nextTabId = inspectableTabs[0]?.id;

    rememberedSelectedTabId = nextTabId ?? null;
    selectedTabIdRef.current = nextTabId;
    setSelectionVersion(version => version + 1);
  }, [inspectableTabs]);

  return {
    activeTabId,
    inspectableTabs,
    isLoadingTabs: isLoading,
    loadInspectableTabs,
    selectDefaultTab,
    selectTab,
    selectedTabId,
    tabDebuggerError,
  };
};
