/* eslint-disable max-lines -- the panel's three tab transports (claim, eval, navigate) share one lease contract; splitting them would hide which call holds the tab. */
import { browser } from '#imports';
import type { Browser } from 'wxt/browser';
import {
  WORKFLOW_NAVIGATION_TIMEOUT_MS,
  WORKFLOW_PAGE_EVAL_TIMEOUT_MS,
} from '@/src/shared/agent-workflows';
import type { BrowserCaller } from '@/src/shared/browser-caller';
import type { WaitForNavigationOptions } from '@/src/shared/agent-workflow-runner';
import { sanitizeTabContextUrl } from '@/src/shared/tab-context-sanitize';
import { releaseBrowserCaller } from './browser-tool-runtime';
import { CLAIM_TAB_MESSAGE, EVAL_TAB_MESSAGE } from '@/src/shared/tab-debugger';
import type { EvalTabResult } from '@/src/shared/tab-debugger';
import { sendTabDebuggerMessage } from './tab-debugger-transport';

/**
 * Compare two URLs by origin, pathname, and search, ignoring hash.
 * Returns false for unparseable inputs.
 */
const urlMatches = (left: string, right: string): boolean => {
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);

    return (
      leftUrl.origin === rightUrl.origin &&
      leftUrl.pathname === rightUrl.pathname &&
      leftUrl.search === rightUrl.search
    );
  } catch {
    return false;
  }
};

type TabListener = (
  updatedTabId: number,
  changeInfo: Browser.tabs.OnUpdatedInfo,
  tabInfo: Browser.tabs.Tab
) => void;

/**
 * Take the run's tab lease before its first command. A workflow run navigates
 * to its start URL before it evaluates anything, so the lease has to be held
 * from the start: a run started while another caller holds the tab must not
 * rewrite the page and invalidate that holder's refs. The panel hands over its
 * own conversation's lease in the same message, so the run does not queue
 * behind the turn that is waiting for it.
 *
 * A stopped turn drops its claim at once instead of holding the queue for the
 * whole wait window: the abort resolves this call false and releases the run
 * caller, which drops the queued wait in the background. An `AbortSignal` does
 * not cross `sendMessage`, so the cancellation travels as that release message.
 */
export const claimTab = async (
  tabId: number,
  caller: BrowserCaller,
  { from, signal }: { readonly from?: BrowserCaller; readonly signal?: AbortSignal } = {}
): Promise<boolean> => {
  const { promise: cancelled, resolve: markCancelled } = Promise.withResolvers<false>();
  const onAbort = (): void => {
    markCancelled(false);
  };
  // Read through a call: the signal can also fire while the claim is queued in the background.
  const stopped = (): boolean => signal !== undefined && signal.aborted;

  // A stopped turn claims nothing: it must not take a lease it will never release.
  if (stopped()) {
    return false;
  }

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const claim = (async (): Promise<boolean> => {
      const parsedResponse = await sendTabDebuggerMessage(
        {
          caller,
          ...(from === undefined ? {} : { from }),
          tabId,
          type: CLAIM_TAB_MESSAGE,
        },
        'Failed to claim tab.'
      );

      return parsedResponse.ok && parsedResponse.response.granted;
    })();

    const granted = await Promise.race([claim, cancelled]);

    if (!stopped()) {
      return granted;
    }

    // The run is gone, so its lease is not needed.
    // Release now, and again if the grant lands afterwards.
    // A late grant belongs to a caller whose run never got to use the tab.
    await releaseBrowserCaller(caller);
    void (async (): Promise<void> => {
      try {
        if (await claim) {
          await releaseBrowserCaller(caller);
        }
      } catch {
        // The claim itself failed; the release above already covered the queued wait.
      }
    })();

    return false;
  } catch {
    return false;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
};

/**
 * Evaluate workflow page code in a tab through the background transport.
 * Always sends WORKFLOW_PAGE_EVAL_TIMEOUT_MS (30 s); the default 5 s
 * timeout is too short for multi-action page scripts.
 *
 * The caller is required: every page of one run must use the run's own caller,
 * because the tab lease is held by that caller across the run's pages. A fresh
 * caller per page would queue behind the first page's lease forever.
 */
export const evalInTab = async (
  tabId: number,
  code: string,
  {
    caller,
    expectedOrigin,
  }: {
    readonly caller: BrowserCaller;
    readonly expectedOrigin: string;
  }
): Promise<EvalTabResult> => {
  const parsedResponse = await sendTabDebuggerMessage(
    {
      caller,
      code,
      expectedOrigin,
      tabId,
      timeoutMs: WORKFLOW_PAGE_EVAL_TIMEOUT_MS,
      type: EVAL_TAB_MESSAGE,
    },
    'Failed to run eval.'
  );
  if (!parsedResponse.ok) {
    return { error: parsedResponse.error, ok: false };
  }

  return parsedResponse.response.result;
};

/**
 * Navigate a tab to a URL and wait for the resulting page to finish loading.
 *
 * URL comparison: parse with new URL, compare origin + pathname + search,
 * ignore hash. No other normalization.
 *
 * Same-URL fast path: if the tab is already at the target URL and its
 * status is "complete", resolve immediately.
 *
 * Otherwise register an onUpdated listener (before tabs.update to avoid
 * missing fast complete events), call tabs.update, then do a post-update
 * re-read of the returned tab state. If the tab already completed at the
 * matching URL, resolve immediately.
 *
 * A completed load counts when the tab lands on the requested URL OR on any
 * URL different from the pre-navigation one — servers legitimately redirect
 * (a search endpoint to its results page, a canonicalizer, a login flow).
 * The workflow runner re-checks the landed URL against the workflow scope
 * before any script runs, so a redirect never widens what a script can do.
 *
 * If no such load arrives within WORKFLOW_NAVIGATION_TIMEOUT_MS
 * (30 s), reject with a timeout error.
 *
 * The listener and timer are always removed in a finally block.
 */
export const navigateTab = async (tabId: number, url: string): Promise<void> => {
  // Same-URL fast path.
  const tab = await browser.tabs.get(tabId);
  if (tab.status === 'complete' && tab.url !== undefined && urlMatches(tab.url, url)) {
    return;
  }
  const preNavigationUrl = tab.url;

  let listener: TabListener | undefined = undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined = undefined;

  const cleanup = (): void => {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    if (listener !== undefined) {
      try {
        browser.tabs.onUpdated.removeListener(listener);
      } catch {
        // Listener removal can fail if the tab context is torn down.
      }
      listener = undefined;
    }
  };

  try {
    // eslint-disable-next-line promise/avoid-new
    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const onDone = (fn: () => void): void => {
        if (settled) {
          return;
        }
        settled = true;
        fn();
      };

      // The landed URL satisfies the navigation when it is the requested URL or, once our tabs.update has been applied, any URL other than the page we navigated away from (a server-side redirect). Before the update lands, a completing earlier navigation must not resolve this one.
      let updateApplied = false;
      const isAcceptableLandingUrl = (landedUrl: string): boolean =>
        urlMatches(landedUrl, url) ||
        (updateApplied &&
          preNavigationUrl !== undefined &&
          !urlMatches(landedUrl, preNavigationUrl));

      const checkIsCompleteAndMatching = (
        tabInfo:
          | {
              status?: string | undefined;
              url?: string | undefined;
            }
          | undefined
      ): boolean =>
        tabInfo?.status === 'complete' && tabInfo.url !== undefined && urlMatches(tabInfo.url, url);

      timeoutHandle = setTimeout(() => {
        onDone(() => {
          reject(
            new Error(
              `Navigation to ${sanitizeTabContextUrl(url)} timed out: the page never finished loading.`
            )
          );
        });
      }, WORKFLOW_NAVIGATION_TIMEOUT_MS);

      listener = (
        updatedTabId: number,
        changeInfo: Browser.tabs.OnUpdatedInfo,
        _tabInfo: Browser.tabs.Tab
      ): void => {
        if (updatedTabId !== tabId) {
          return;
        }

        if (changeInfo.status !== 'complete') {
          return;
        }

        void (async (): Promise<void> => {
          try {
            const currentTab = await browser.tabs.get(tabId);
            if (currentTab.url !== undefined && isAcceptableLandingUrl(currentTab.url)) {
              onDone(() => {
                resolve();
              });
            }
          } catch (error) {
            onDone(() => {
              reject(error instanceof Error ? error : new Error('Failed to read tab URL.'));
            });
          }
        })();
      };

      // Register the listener BEFORE tabs.update so that a fast page load
      // That completes before the update resolves is not missed.
      browser.tabs.onUpdated.addListener(listener);

      // Initiate navigation. After the update resolves, do a fresh tabs.get
      // Re-read so that a tab already complete at the matching URL resolves
      // Without waiting for a later onUpdated event.
      void browser.tabs.update(tabId, { url }).then(
        async () => {
          updateApplied = true;
          try {
            const freshTab = await browser.tabs.get(tabId);
            if (checkIsCompleteAndMatching(freshTab)) {
              onDone(() => {
                resolve();
              });
            }
          } catch (error) {
            onDone(() => {
              reject(error instanceof Error ? error : new Error('Failed to read tab URL.'));
            });
          }
          return null;
        },
        (error: unknown) => {
          onDone(() => {
            reject(error instanceof Error ? error : new Error('Navigation failed.'));
          });
        }
      );
    });
  } finally {
    cleanup();
  }
};

/**
 * Wait for a click-triggered navigation to finish loading.
 *
 * This wait only runs after a navigation destroyed the previous eval context,
 * so an already-complete tab has finished loading even when it sits at the
 * previous URL (for example a fast same-URL reload that completed before the
 * initial read). A navigation still loading (from the initial tabs.get or an
 * onUpdated event) resolves once a completed load is reported, including a
 * same-URL reload back to the previous page. A complete event resolves unless
 * the tab snapshot shows a newer load already in progress. A bare URL-landing
 * event resolves when no load is in progress. Resolves on abort, on tabs.get
 * failure, and when the bounded fallback timer expires so recovery can continue
 * with the workflow's next scope check. Listener, abort handler, and timer are
 * always cleaned up in a finally block.
 */
export const waitForNavigation = async (
  tabId: number,
  { previousUrl, signal, timeoutMs = WORKFLOW_NAVIGATION_TIMEOUT_MS }: WaitForNavigationOptions = {}
): Promise<void> => {
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) {
    return;
  }
  const boundedTimeoutMs = timeoutMs > 0 ? timeoutMs : WORKFLOW_NAVIGATION_TIMEOUT_MS;

  const { promise, resolve } = Promise.withResolvers<void>();
  let settled = false;
  let listener: TabListener | undefined = undefined;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined = undefined;

  const finish = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    resolve();
  };

  const cleanup = (): void => {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    if (listener !== undefined) {
      try {
        browser.tabs.onUpdated.removeListener(listener);
      } catch {
        // Listener removal can fail if the tab context is torn down.
      }
      listener = undefined;
    }
    signal?.removeEventListener('abort', finish);
  };

  const isLandedUrl = (candidate: string | undefined): boolean =>
    candidate !== undefined && (previousUrl === undefined || !urlMatches(candidate, previousUrl));
  // Loading events that fire before this listener is registered are missed.
  // A complete event still ends the wait regardless of the URL it reports.
  let loadStarted = false;

  try {
    timeoutHandle = setTimeout(finish, boundedTimeoutMs);
    signal?.addEventListener('abort', finish, { once: true });
    if (isAborted()) {
      finish();
    }

    listener = (
      updatedTabId: number,
      changeInfo: Browser.tabs.OnUpdatedInfo,
      tabInfo: Browser.tabs.Tab
    ): void => {
      if (updatedTabId !== tabId || settled) {
        return;
      }

      if (changeInfo.status === 'loading' || tabInfo.status === 'loading') {
        loadStarted = true;
      }

      if (changeInfo.status === 'complete') {
        // A complete status is authoritative for the load it describes.
        // It may be a same-URL reload whose loading event fired before registration.
        // Skip only when the tab snapshot shows a newer load in progress.
        if (tabInfo.status !== 'loading') {
          finish();
        }
        return;
      }

      // A URL-landing event without a loading status resolves only when no
      // Load is in progress: a loading tab is still mid-navigation.
      if (
        changeInfo.status === undefined &&
        changeInfo.url !== undefined &&
        !loadStarted &&
        tabInfo.status !== 'loading' &&
        isLandedUrl(changeInfo.url)
      ) {
        finish();
      }
    };

    // Register the listener before reading the tab so an event during the read is not missed.
    browser.tabs.onUpdated.addListener(listener);

    void (async (): Promise<void> => {
      try {
        const tab = await browser.tabs.get(tabId);
        if (settled) {
          return;
        }
        if (tab.status === 'loading') {
          loadStarted = true;
        } else if (!loadStarted && tab.status === 'complete') {
          finish();
        }
      } catch {
        finish();
      }
    })();

    await promise;
  } finally {
    cleanup();
  }
};

/**
 * Read the URL of a tab. Throws when the URL is unavailable.
 */
export const getTabUrl = async (tabId: number): Promise<string> => {
  const tab = await browser.tabs.get(tabId);
  if (tab.url === undefined) {
    throw new Error('Tab URL is unavailable.');
  }
  return tab.url;
};
