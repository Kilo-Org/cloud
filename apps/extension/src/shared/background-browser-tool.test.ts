/* eslint-disable max-lines, require-await, typescript-eslint/require-await, unicorn/no-useless-undefined -- Fake extension runtime returns verbatim responses for assertions. */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BROWSER_TOOL_MESSAGE,
  DISPOSE_BROWSER_CALLER_MESSAGE,
  EVAL_TAB_MESSAGE,
  RELEASE_BROWSER_CALLER_MESSAGE,
  TAB_NOT_INSPECTABLE_ERROR,
  WEB_MCP_DISCOVER_MESSAGE,
} from '@/src/shared/tab-debugger';
import type {
  BrowserScriptingApi,
  BrowserTabInfo,
  BrowserTabsApi,
  ChromeDebuggerApi,
  ChromeDebuggerDetachListener,
  ChromeDebuggerEventListener,
  TabDebuggerRequest,
} from '@/src/shared/tab-debugger';
import type { BrowserDownloadsApi } from '@/src/shared/browser-runtime';
import type { BrowserTabGroupsApi } from '@/src/shared/browser-tab-groups';
import { startDownloadHold } from '@/src/shared/browser-download-hold-host';
import { storage } from '#imports';
import { ACCOUNT_OWNER_KEY, ACCOUNT_STORES_LOCK } from '@/src/shared/account-lifecycle';
import { ADD_TO_MEMORY_MENU_ID } from '@/src/shared/side-panel';

/*
 * The WXT `defineBackground` global only exists inside the bundler. Stubbing
 * it before the import runs the background's registration body once, against
 * the fake `chrome` below, so the onMessage listener path is exercisable.
 */
const harness = vi.hoisted(() => {
  type OnMessageListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (response: unknown) => void
  ) => boolean | void;
  type MenuClickListener = (
    info: { menuItemId: string | number; selectionText?: string; pageUrl?: string },
    tab?: { windowId?: number }
  ) => void;

  const onMessageListeners: OnMessageListener[] = [];
  const chromeOnMessageListeners: OnMessageListener[] = [];
  const sidePanelBehaviorTargets: string[] = [];
  const sidePanelOpens: { target: string; windowId: number }[] = [];
  const menuClickListeners: MenuClickListener[] = [];

  const createContextMenusApi = () => ({
    create: (): void => undefined,
    onClicked: {
      addListener: (listener: MenuClickListener): void => {
        menuClickListeners.push(listener);
      },
    },
  });
  const createSidePanelApi = (target: string) => ({
    open: (options: { windowId: number }): void => {
      sidePanelOpens.push({ target, windowId: options.windowId });
    },
    setPanelBehavior: (): void => {
      sidePanelBehaviorTargets.push(target);
    },
  });

  (globalThis as Record<string, unknown>)['defineBackground'] = (factory: () => void): void => {
    factory();
  };
  // Both globals are present, as in Firefox: the background must prefer `browser` for every namespace.
  (globalThis as Record<string, unknown>)['browser'] = {
    contextMenus: createContextMenusApi(),
    runtime: {
      id: 'kilo-test-extension-id',
      onMessage: {
        addListener: (listener: OnMessageListener): void => {
          onMessageListeners.push(listener);
        },
      },
    },
    sidePanel: createSidePanelApi('browser'),
  };
  (globalThis as Record<string, unknown>)['chrome'] = {
    contextMenus: createContextMenusApi(),
    runtime: {
      id: 'kilo-test-extension-id',
      onMessage: {
        addListener: (listener: OnMessageListener): void => {
          chromeOnMessageListeners.push(listener);
        },
      },
    },
    sidePanel: createSidePanelApi('chrome'),
  };

  return {
    chromeOnMessageListeners,
    menuClickListeners,
    onMessageListeners,
    sidePanelBehaviorTargets,
    sidePanelOpens,
  };
});

// eslint-disable-next-line import/first
import {
  getBrowserRuntime,
  handleTabDebuggerRequest,
  resolveBackgroundBrowserRuntimeDependencies,
} from '../../entrypoints/background';
// eslint-disable-next-line import/first
import type { BackgroundExtensionApis } from '../../entrypoints/background';

interface FakeDebuggerState {
  attachCalls: number;
  commands: { method: string; params?: Record<string, unknown> }[];
  detachCalls: number;
}

const createFakeDebuggerApi = (
  options: { readonly opensDialogOn?: string | undefined } = {}
): { api: ChromeDebuggerApi; state: FakeDebuggerState } => {
  const state: FakeDebuggerState = { attachCalls: 0, commands: [], detachCalls: 0 };
  const detachListeners: ChromeDebuggerDetachListener[] = [];
  const eventListeners: ChromeDebuggerEventListener[] = [];
  let dialogEmitted = false;
  const api: ChromeDebuggerApi = {
    attach: async () => {
      state.attachCalls += 1;
    },
    detach: async () => {
      state.detachCalls += 1;
    },
    getTargets: async () => [],
    onDetach: {
      addListener: listener => {
        detachListeners.push(listener);
      },
      removeListener: listener => {
        const index = detachListeners.indexOf(listener);

        if (index !== -1) {
          detachListeners.splice(index, 1);
        }
      },
    },
    onEvent: {
      addListener: listener => {
        eventListeners.push(listener);
      },
      removeListener: listener => {
        const index = eventListeners.indexOf(listener);

        if (index !== -1) {
          eventListeners.splice(index, 1);
        }
      },
    },
    sendCommand: async (_target, method, commandParams) => {
      state.commands.push({
        method,
        ...(commandParams === undefined ? {} : { params: commandParams }),
      });

      // A page's own script opens the dialog while the call runs, as a click's handler would.
      if (options.opensDialogOn === method && !dialogEmitted) {
        dialogEmitted = true;

        for (const listener of eventListeners) {
          listener({}, 'Page.javascriptDialogOpening', {
            frameId: 'main',
            message: 'Saved',
            type: 'alert',
            url: 'https://example.com/',
          });
        }
      }

      if (method === 'Runtime.evaluate') {
        const expression = commandParams?.['expression'];

        return typeof expression === 'string' && expression.includes('readyState')
          ? { result: { value: 'complete' } }
          : { result: { value: { title: 'Example', url: 'https://example.com/' } } };
      }

      if (method === 'Page.navigate') {
        // A loaderId-less navigate response is a same-document navigation; the browser emits this event.
        for (const listener of eventListeners) {
          listener({}, 'Page.navigatedWithinDocument', { frameId: 'main' });
        }

        return { frameId: 'main' };
      }

      return {};
    },
  };

  return { api, state };
};

interface FakeTabsState {
  removedListeners: ((tabId: number) => void)[];
}

const createFakeTabsApi = (
  tabs: Map<number, BrowserTabInfo>
): { api: BrowserTabsApi; state: FakeTabsState } => {
  const removedListeners: ((tabId: number) => void)[] = [];
  const api: BrowserTabsApi = {
    get: async tabId => {
      const tab = tabs.get(tabId);

      if (tab === undefined) {
        throw new Error(`No tab with id: ${String(tabId)}`);
      }

      return tab;
    },
    onRemoved: {
      addListener: listener => {
        removedListeners.push(listener);
      },
      removeListener: listener => {
        const index = removedListeners.indexOf(listener);

        if (index !== -1) {
          removedListeners.splice(index, 1);
        }
      },
    },
    query: async () => [...tabs.values()],
  };

  return { api, state: { removedListeners } };
};

/** One browser tool message: the call the model made, and the panel's mode when it has one. */
const toolRequest = (call: {
  readonly args?: Record<string, unknown>;
  readonly safeMode?: boolean;
  readonly tabId: number;
  readonly tool: string;
}): TabDebuggerRequest => ({
  ...(call.safeMode === undefined ? {} : { safeMode: call.safeMode }),
  arguments: call.args ?? {},
  caller: { conversationId: 'conversation-1', kind: 'panel', panelId: 'panel-1' },
  tabId: call.tabId,
  tool: call.tool,
  type: BROWSER_TOOL_MESSAGE,
});

/** The persisted lease key; this file is at its import limit, so the key is spelled out. */
const TAB_LEASES_KEY = 'session:kiloBrowserTabLeases';

/** Reads a stored string entry from the fake storage map, matching `storage.session.get`. */
const storedString = (stored: Map<string, unknown>, key: string): string | null => {
  const value = stored.get(key);
  return typeof value === 'string' ? value : null;
};

/** The text a browser tool answer carries, for the branches that answer with a result. */
const modalTextOf = (response: unknown): string => {
  const parsed = z
    .object({
      ok: z.literal(true),
      result: z.object({ ok: z.boolean(), value: z.unknown().optional() }),
      type: z.literal(BROWSER_TOOL_MESSAGE),
    })
    .safeParse(response);
  const value = parsed.success ? parsed.data.result.value : undefined;

  return typeof value === 'string' ? value : '';
};

describe('background browser tool branch', () => {
  it('forwards the tab origin when handling WebMCP discovery', async () => {
    const tabs = new Map([[41, { id: 41, title: 'Example', url: 'https://example.com/page' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [
        { documentId: 'doc-1', result: { origin: 'https://example.com', tools: [] } },
      ],
    };

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { tabId: 41, type: WEB_MCP_DISCOVER_MESSAGE },
      scriptingApi,
      tabsApi,
    });

    expect(response).toMatchObject({
      ok: true,
      result: {
        ok: true,
        value: { documentId: 'doc-1', tabOrigin: 'https://example.com', tools: [] },
      },
      type: WEB_MCP_DISCOVER_MESSAGE,
    });
  });

  it('tells a safe-mode message the dialog is the user’s to answer, naming no tool it cannot call', async () => {
    // The page opens a dialog while the tool runs; its frame carries the origin the answer is judged by.
    const { api: debuggerApi } = createFakeDebuggerApi({ opensDialogOn: 'Runtime.evaluate' });
    const tabs = new Map([[41, { id: 41, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    const response = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({ safeMode: true, tabId: 41, tool: 'kilo_browser_snapshot' }),
      scriptingApi: undefined,
      tabsApi,
    });

    // Through the whole message path: the background passes the mode to the runtime, which answers the modal state.
    expect(modalTextOf(response)).toContain(
      'answer it on the page; this mode cannot answer dialogs'
    );
  });

  it('names the handler to a danger-mode message, which can answer the same dialog', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi({ opensDialogOn: 'Runtime.evaluate' });
    const tabs = new Map([[41, { id: 41, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    const response = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({ tabId: 41, tool: 'kilo_browser_snapshot' }),
      scriptingApi: undefined,
      tabsApi,
    });

    expect(modalTextOf(response)).toContain('can be handled by kilo_browser_handle_dialog');
  });

  it('answers a browser tool message with the dispatch result', async () => {
    const { api: debuggerApi, state } = createFakeDebuggerApi();
    const tabs = new Map([[41, { id: 41, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    const response = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: {
          url: 'https://example.com/other',
        },
        tabId: 41,
        tool: 'kilo_browser_navigate',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    expect(response).toStrictEqual({
      ok: true,
      result: { ok: true, value: { title: 'Example', url: 'https://example.com/' } },
      type: BROWSER_TOOL_MESSAGE,
    });
    expect(state.commands.map(command => command.method)).toContain('Page.navigate');
  });

  it('reuses the per-tab session across calls and disposes it when the tab closes', async () => {
    const { api: debuggerApi, state } = createFakeDebuggerApi();
    const tabs = new Map([[42, { id: 42, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi, state: tabsState } = createFakeTabsApi(tabs);
    const request = toolRequest({
      args: {
        url: 'https://example.com/',
      },
      tabId: 42,
      tool: 'kilo_browser_navigate',
    });

    await handleTabDebuggerRequest({ debuggerApi, request, scriptingApi: undefined, tabsApi });
    await handleTabDebuggerRequest({ debuggerApi, request, scriptingApi: undefined, tabsApi });

    // The same session served both calls: one debugger attach.
    expect(state.attachCalls).toBe(1);

    for (const listener of tabsState.removedListeners) {
      listener(42);
    }
    await vi.waitFor(() => {
      expect(state.detachCalls).toBe(1);
    });

    await handleTabDebuggerRequest({ debuggerApi, request, scriptingApi: undefined, tabsApi });

    // The disposed session was evicted: the next call creates and attaches a fresh one.
    expect(state.attachCalls).toBe(2);
  });

  it('disposes the session and reports the uninspectable error when the tab leaves the extension reach', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([[43, { id: 43, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    const first = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 43,
        tool: 'kilo_browser_navigate',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    expect(first).toMatchObject({ ok: true, type: BROWSER_TOOL_MESSAGE });

    tabs.set(43, { id: 43, title: 'Settings', url: 'chrome://settings' });

    const second = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 43,
        tool: 'kilo_browser_navigate',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    expect(second).toStrictEqual({
      ok: true,
      result: { error: TAB_NOT_INSPECTABLE_ERROR, ok: false },
      type: BROWSER_TOOL_MESSAGE,
    });
  });

  it('clears a browser_resize override when the tab leaves the extension reach', async () => {
    const { api: debuggerApi, state } = createFakeDebuggerApi();
    const tabs = new Map([[46, { id: 46, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: { height: 600, width: 800 },
        tabId: 46,
        tool: 'kilo_browser_resize',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    tabs.set(46, { id: 46, title: 'Settings', url: 'chrome://settings' });

    await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 46,
        tool: 'kilo_browser_navigate',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    const methods = state.commands.map(command => command.method);

    expect(methods).toContain('Emulation.setDeviceMetricsOverride');
    expect(methods).toContain('Emulation.clearDeviceMetricsOverride');
  });

  it('disposes a cached runtime caller on non-agent dispose so its refs are dropped', async () => {
    const tabs = new Map([[60, { id: 60, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const snapshotScriptingApi: BrowserScriptingApi = {
      executeScript: async () => [
        {
          documentId: 'doc-1',
          result: {
            ok: true,
            value: {
              done: true,
              result: {
                lines: [{ depth: 0, name: 'Go', ref: 'e1', role: 'button' }],
                nextRef: 1,
                refs: [{ ref: 'e1', selector: 'button.go' }],
              },
            },
          },
        },
      ],
    };
    const clickScriptingApi: BrowserScriptingApi = {
      executeScript: async () => [
        { documentId: 'doc-1', result: { ok: true, value: { done: true, result: 'ok' } } },
      ],
    };
    const caller = {
      conversationId: 'conversation-1',
      kind: 'panel',
      panelId: 'panel-1',
    } as const;

    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: {
        arguments: {},
        caller,
        tabId: 60,
        tool: 'kilo_browser_snapshot',
        type: BROWSER_TOOL_MESSAGE,
      },
      scriptingApi: snapshotScriptingApi,
      tabsApi,
    });

    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller, type: DISPOSE_BROWSER_CALLER_MESSAGE },
      scriptingApi: snapshotScriptingApi,
      tabsApi,
    });

    const click = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: {
        arguments: { target: 'e1' },
        caller,
        tabId: 60,
        tool: 'kilo_browser_click',
        type: BROWSER_TOOL_MESSAGE,
      },
      scriptingApi: clickScriptingApi,
      tabsApi,
    });

    expect(click).toMatchObject({
      ok: true,
      result: { ok: false },
      type: BROWSER_TOOL_MESSAGE,
    });
    expect(
      z.object({ result: z.object({ error: z.string() }) }).parse(click).result.error
    ).toContain('stale');
  });

  it('reports a missing tabs API instead of creating a session', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();

    const response = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({ tabId: 44, tool: 'kilo_browser_snapshot' }),
      scriptingApi: undefined,
      tabsApi: undefined,
    });

    expect(response).toStrictEqual({ error: 'Browser tool API is unavailable.', ok: false });
  });

  it('surfaces a dispatch validation failure as the tool result', async () => {
    const { api: debuggerApi, state } = createFakeDebuggerApi();
    const tabs = new Map([[45, { id: 45, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);

    const response = await handleTabDebuggerRequest({
      debuggerApi,
      request: toolRequest({
        args: { bogus: true, target: 'e1' },
        tabId: 45,
        tool: 'kilo_browser_click',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    expect(response).toStrictEqual({
      ok: true,
      result: {
        error: 'Invalid arguments for kilo_browser_click: unknown argument "bogus".',
        ok: false,
      },
      type: BROWSER_TOOL_MESSAGE,
    });
    // No page command may run for an invalid call.
    expect(state.commands).toStrictEqual([]);
  });
});

describe('canonical background browser runtime dependencies', () => {
  it('resolves every namespace browser-first with lazy downloads and conditional hold', () => {
    const browserDebugger = createFakeDebuggerApi().api;
    const chromeDebugger = createFakeDebuggerApi().api;
    const browserScripting: BrowserScriptingApi = { executeScript: async () => [] };
    const chromeScripting: BrowserScriptingApi = { executeScript: async () => [] };
    const browserTabs = createFakeTabsApi(new Map()).api;
    const chromeTabs = createFakeTabsApi(new Map()).api;
    const browserTabGroups: BrowserTabGroupsApi = { update: async () => undefined };
    const chromeTabGroups: BrowserTabGroupsApi = { update: async () => undefined };
    const firstDownloads: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const secondDownloads: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const chromeScope: BackgroundExtensionApis = {
      debugger: chromeDebugger,
      downloads: firstDownloads,
      scripting: chromeScripting,
      tabGroups: chromeTabGroups,
      tabs: chromeTabs,
    };
    const scope: { browser?: BackgroundExtensionApis; chrome?: BackgroundExtensionApis } = {
      browser: {
        debugger: browserDebugger,
        scripting: browserScripting,
        tabGroups: browserTabGroups,
        tabs: browserTabs,
      },
      chrome: chromeScope,
    };

    const withoutHold = resolveBackgroundBrowserRuntimeDependencies(scope, undefined);

    expect(withoutHold).toMatchObject({
      debuggerApi: browserDebugger,
      scriptingApi: browserScripting,
      tabGroupsApi: browserTabGroups,
      tabsApi: browserTabs,
    });
    expect('downloadHold' in withoutHold).toBe(false);
    expect(withoutHold.downloadsApi?.()).toBe(firstDownloads);

    // The optional downloads permission can change while the worker lives: the resolver reads it per call.
    chromeScope.downloads = secondDownloads;
    expect(withoutHold.downloadsApi?.()).toBe(secondDownloads);

    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: () => undefined,
      drain: () => [],
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'no_sign' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const withHold = resolveBackgroundBrowserRuntimeDependencies(scope, hold);

    expect(withHold.downloadHold).toBe(hold);
  });
});

describe('the cached browser runtime', () => {
  it('does not resolve a caller dispose until the hold has flushed', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([[60, { id: 60, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const closed: string[] = [];
    const flush = Promise.withResolvers<void>();
    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: (session: string) => {
        closed.push(session);
      },
      drain: () => [],
      flush: () => flush.promise,
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'no_sign' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const agentCaller = {
      controllerId: 'controller-1',
      kind: 'agent',
      sessionHandle: 'session-1',
    } as const;

    let settled = false;
    const pending = (async () => {
      const response = await handleTabDebuggerRequest({
        debuggerApi,
        downloadHold: hold,
        request: { caller: agentCaller, type: DISPOSE_BROWSER_CALLER_MESSAGE },
        scriptingApi: undefined,
        tabsApi,
      });

      settled = true;

      return response;
    })();

    await Promise.resolve();
    expect(closed).toStrictEqual(['session-1']);
    expect(settled).toBe(false);

    flush.resolve();
    const response = await pending;

    expect(settled).toBe(true);
    expect(response).toMatchObject({ ok: true, type: DISPOSE_BROWSER_CALLER_MESSAGE });
  });

  /**
   * The defect this covers: the panel path built the runtime without the hold, and the runtime cache is keyed by the
   * tabs API alone. The agent bridge then reused that runtime for the rest of the worker's life, with no hold: every
   * agent download fell back to the cancel-after-start guard.
   */
  it('keeps the hold when a panel message created the runtime first', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([[60, { id: 60, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const closed: string[] = [];
    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: (session: string) => {
        closed.push(session);
      },
      drain: () => [],
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'no_sign' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const agentCaller = {
      controllerId: 'controller-1',
      kind: 'agent',
      sessionHandle: 'session-1',
    } as const;

    // The panel's message is the first one this worker sees: it creates the one runtime for this tabs API.
    await handleTabDebuggerRequest({
      debuggerApi,
      downloadHold: hold,
      request: toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 60,
        tool: 'kilo_browser_navigate',
      }),
      scriptingApi: undefined,
      tabsApi,
    });

    // The agent's session ends through the same cached runtime: the hold is part of it, so the session closes there.
    const response = await handleTabDebuggerRequest({
      debuggerApi,
      downloadHold: hold,
      request: { caller: agentCaller, type: DISPOSE_BROWSER_CALLER_MESSAGE },
      scriptingApi: undefined,
      tabsApi,
    });

    expect(response).toMatchObject({ ok: true, type: DISPOSE_BROWSER_CALLER_MESSAGE });
    expect(closed).toStrictEqual(['session-1']);
  });

  it('answers release and non-agent dispose from a cache miss without constructing a runtime', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([[60, { id: 60, title: 'Example', url: 'https://example.com/' }]]);
    const panelCaller = {
      conversationId: 'conversation-1',
      kind: 'panel',
      panelId: 'panel-1',
    } as const;
    const listenerAdds: string[] = [];
    const createTabsApi = (): BrowserTabsApi => {
      const { api } = createFakeTabsApi(tabs);

      return {
        ...api,
        onCreated: {
          addListener: () => {
            listenerAdds.push('created');
          },
          removeListener: () => undefined,
        },
        onRemoved: {
          addListener: () => {
            listenerAdds.push('removed');
          },
          removeListener: () => undefined,
        },
        onUpdated: {
          addListener: () => {
            listenerAdds.push('updated');
          },
          removeListener: () => undefined,
        },
      };
    };
    const tabGroupsApi: BrowserTabGroupsApi = {
      onRemoved: {
        addListener: () => {
          listenerAdds.push('group-removed');
        },
        removeListener: () => undefined,
      },
      update: async () => undefined,
    };

    const releaseResponse = await handleTabDebuggerRequest({
      debuggerApi,
      request: {
        caller: panelCaller,
        type: RELEASE_BROWSER_CALLER_MESSAGE,
      },
      scriptingApi: undefined,
      tabGroupsApi,
      tabsApi: createTabsApi(),
    });
    const disposeResponse = await handleTabDebuggerRequest({
      debuggerApi,
      request: {
        caller: panelCaller,
        type: DISPOSE_BROWSER_CALLER_MESSAGE,
      },
      scriptingApi: undefined,
      tabGroupsApi,
      tabsApi: createTabsApi(),
    });

    expect(releaseResponse).toStrictEqual({
      ok: true,
      released: 0,
      type: RELEASE_BROWSER_CALLER_MESSAGE,
    });
    expect(disposeResponse).toStrictEqual({
      ok: true,
      released: 0,
      type: DISPOSE_BROWSER_CALLER_MESSAGE,
    });
    expect(listenerAdds).toStrictEqual([]);
  });

  it('drops a persisted lease released from a cache miss instead of resurrecting it', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([[60, { id: 60, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const releasedCaller = {
      conversationId: 'conversation-1',
      kind: 'panel',
      panelId: 'panel-1',
    } as const;
    const otherCaller = {
      conversationId: 'conversation-2',
      kind: 'panel',
      panelId: 'panel-1',
    } as const;
    const stored = new Map<string, unknown>([
      [
        TAB_LEASES_KEY,
        { leases: [{ caller: releasedCaller, tabId: 60, title: 'Panel' }], owedTaken: [] },
      ],
    ]);
    const getItemSpy = vi
      .spyOn(storage, 'getItem')
      .mockImplementation(async key => storedString(stored, key));
    const setItemSpy = vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      stored.set(key, value);
    });

    try {
      const releaseResponse = await handleTabDebuggerRequest({
        debuggerApi,
        request: { caller: releasedCaller, type: RELEASE_BROWSER_CALLER_MESSAGE },
        scriptingApi: undefined,
        tabsApi,
      });

      expect(releaseResponse).toStrictEqual({
        ok: true,
        released: 0,
        type: RELEASE_BROWSER_CALLER_MESSAGE,
      });

      const response = await handleTabDebuggerRequest({
        debuggerApi,
        request: {
          arguments: { url: 'https://example.com/' },
          caller: otherCaller,
          tabId: 60,
          tool: 'kilo_browser_navigate',
          type: BROWSER_TOOL_MESSAGE,
        },
        scriptingApi: undefined,
        tabsApi,
      });

      // The stored lease was dropped before the runtime's first acquire, so the tab is free.
      expect(response).toMatchObject({
        ok: true,
        result: { ok: true },
        type: BROWSER_TOOL_MESSAGE,
      });
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

describe('background tab-group event wiring', () => {
  it('revokes session access when a tab leaves its group or the group is removed', async () => {
    const { api: debuggerApi } = createFakeDebuggerApi();
    const tabs = new Map([
      [60, { groupId: 7, id: 60, title: 'Example', url: 'https://example.com/' }],
    ]);
    const { api: baseTabs } = createFakeTabsApi(tabs);
    type UpdatedListener = Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0];
    type GroupRemovedListener = Parameters<
      NonNullable<BrowserTabGroupsApi['onRemoved']>['addListener']
    >[0];
    const updatedListeners: UpdatedListener[] = [];
    const groupRemovedListeners: GroupRemovedListener[] = [];
    const tabsApi: BrowserTabsApi & { readonly group: () => Promise<number> } = {
      ...baseTabs,
      group: async () => 7,
      onUpdated: {
        addListener: listener => {
          updatedListeners.push(listener);
        },
        removeListener: () => undefined,
      },
    };
    const tabGroupsApi: BrowserTabGroupsApi = {
      onRemoved: {
        addListener: listener => {
          groupRemovedListeners.push(listener);
        },
        removeListener: () => undefined,
      },
      update: async () => undefined,
    };
    const runtime = getBrowserRuntime({
      debuggerApi,
      scriptingApi: undefined,
      tabGroupsApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 60 });
    expect(runtime.listSessions()).toStrictEqual([
      { ended: false, groupId: 7, sessionHandle: 'session-1', tabs: [60], title: 'Work' },
    ]);

    // A groupId equal to the session's own, or an update without one, keeps access.
    for (const listener of updatedListeners) {
      listener(60, { groupId: 7 }, { groupId: 7 });
      listener(60, { status: 'complete' }, {});
    }
    await Promise.resolve();
    expect(runtime.listSessions()[0]?.tabs).toStrictEqual([60]);

    // Ungrouping revokes the tab immediately.
    for (const listener of updatedListeners) {
      listener(60, { groupId: -1 }, { groupId: -1 });
    }
    await vi.waitFor(() => {
      expect(runtime.listSessions()[0]?.tabs).toStrictEqual([]);
    });

    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 60 });
    expect(runtime.listSessions()[0]?.tabs).toStrictEqual([60]);

    // Dissolving the group clears every tab and the stale group id.
    for (const listener of groupRemovedListeners) {
      listener({ id: 7 });
    }
    await vi.waitFor(() => {
      expect(runtime.listSessions()).toStrictEqual([
        { ended: false, sessionHandle: 'session-1', tabs: [], title: 'Work' },
      ]);
    });
  });
});

describe('the hold a browser is given', () => {
  /**
   * The defect this covers: the request handler was handed a hold unconditionally, and `downloadTierOf` reads
   * `hasHold: downloadHold !== undefined`. A browser whose `chrome.downloads` has no `onDeterminingFilename` — Firefox —
   * was therefore given the hold tier, where nothing was ever registered, and `legacy` — the cancel-after-start guard
   * the extension keeps there — was unreachable from the agent bridge.
   */
  it('gives a browser without the event no hold, so the legacy guard is the one that arms', () => {
    const downloads = { cancel: async () => undefined };

    // A Firefox extension: its own origin is `moz-extension://`, and its downloads API has no hold event at all.
    expect(
      startDownloadHold({
        downloads: () => downloads,
        extensionOrigin: () => 'moz-extension://kilo-test-extension-id/',
        sessionStorage: () => undefined,
      })
    ).toBeUndefined();

    // Chrome keeps the hold, whether or not the optional permission has been granted yet: the grant is what makes the
    // Event exist there, and the listener is installed again from `permissions.onAdded` when it arrives.
    expect(
      startDownloadHold({
        downloads: () => ({
          cancel: async () => undefined,
          onDeterminingFilename: { addListener: () => undefined },
        }),
        extensionOrigin: () => 'chrome-extension://kilo-test-extension-id/',
        sessionStorage: () => undefined,
      })
    ).toBeDefined();
  });
});

describe('background extension global resolution', () => {
  it('binds message listeners and the side panel to the browser global before chrome', () => {
    expect(harness.onMessageListeners.length).toBeGreaterThan(0);
    expect(harness.chromeOnMessageListeners).toHaveLength(0);
    expect(harness.sidePanelBehaviorTargets).toStrictEqual(['browser']);
  });

  const flushEventLoop = async (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  };

  it('opens the side panel through the browser global on add-to-memory', () => {
    const listener = harness.menuClickListeners.at(-1);

    expect(listener).toBeDefined();
    listener?.(
      {
        menuItemId: ADD_TO_MEMORY_MENU_ID,
        pageUrl: 'https://example.com/',
        selectionText: 'selected text',
      },
      { windowId: 7 }
    );

    expect(harness.sidePanelOpens).toContainEqual({ target: 'browser', windowId: 7 });
    expect(harness.sidePanelOpens).not.toContainEqual({ target: 'chrome', windowId: 7 });
  });

  it('stores an add-to-memory draft under the signed-in account owner', async () => {
    const values = new Map<string, unknown>([
      [
        ACCOUNT_OWNER_KEY,
        JSON.stringify({
          grantId: '00000000-0000-4000-8000-000000000001',
          subject: 'account-1',
        }),
      ],
    ]);
    const getItemSpy = vi
      .spyOn(storage, 'getItem')
      .mockImplementation(async key => values.get(key));
    const setItemSpy = vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      values.set(key, value);
    });

    try {
      const listener = harness.menuClickListeners.at(-1);
      listener?.(
        {
          menuItemId: ADD_TO_MEMORY_MENU_ID,
          pageUrl: 'https://example.com/',
          selectionText: 'selected text',
        },
        { windowId: 7 }
      );

      await vi.waitUntil(() => values.has('local:kiloPendingAgentMemoryDraft:account-1'));
      expect(values.has('local:kiloPendingAgentMemoryDraft:account-1')).toBe(true);
      expect(values.has('local:kiloPendingAgentMemoryDraft')).toBe(false);
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it('waits for the account stores lock before reading the owner for a draft', async () => {
    const values = new Map<string, unknown>([
      [
        ACCOUNT_OWNER_KEY,
        JSON.stringify({
          grantId: '00000000-0000-4000-8000-000000000001',
          subject: 'account-1',
        }),
      ],
    ]);
    const getItemSpy = vi
      .spyOn(storage, 'getItem')
      .mockImplementation(async key => values.get(key));
    const setItemSpy = vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      values.set(key, value);
    });
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const lockTask = navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });

    try {
      await lockHeld.promise;
      const listener = harness.menuClickListeners.at(-1);
      listener?.(
        {
          menuItemId: ADD_TO_MEMORY_MENU_ID,
          pageUrl: 'https://example.com/',
          selectionText: 'selected text',
        },
        { windowId: 7 }
      );

      // Give queued work a turn while the lock is held; the owner read must still wait.
      await flushEventLoop();
      expect(getItemSpy).not.toHaveBeenCalled();
      expect(setItemSpy).not.toHaveBeenCalled();

      // The account cleanup deletes the owner while holding the same lock.
      values.delete(ACCOUNT_OWNER_KEY);
      releaseLock.resolve();
      await lockTask;
      await navigator.locks.request(ACCOUNT_STORES_LOCK, () => undefined);

      expect(getItemSpy).toHaveBeenCalledWith(ACCOUNT_OWNER_KEY);
      expect(setItemSpy).not.toHaveBeenCalled();
      expect(values.has('local:kiloPendingAgentMemoryDraft:account-1')).toBe(false);
    } finally {
      releaseLock.resolve();
      await lockTask;
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });

  it('waits for the account stores lock and saves the draft inside it', async () => {
    const values = new Map<string, unknown>([
      [
        ACCOUNT_OWNER_KEY,
        JSON.stringify({
          grantId: '00000000-0000-4000-8000-000000000001',
          subject: 'account-1',
        }),
      ],
    ]);
    const getItemSpy = vi
      .spyOn(storage, 'getItem')
      .mockImplementation(async key => values.get(key));
    const heldLockNamesDuringSave: (string | undefined)[][] = [];
    const setItemSpy = vi.spyOn(storage, 'setItem').mockImplementation(async (key, value) => {
      const { held = [] } = await navigator.locks.query();
      heldLockNamesDuringSave.push(held.map(lock => lock.name));
      values.set(key, value);
    });
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const lockTask = navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
      lockHeld.resolve();
      await releaseLock.promise;
    });

    try {
      await lockHeld.promise;
      const listener = harness.menuClickListeners.at(-1);
      listener?.(
        {
          menuItemId: ADD_TO_MEMORY_MENU_ID,
          pageUrl: 'https://example.com/',
          selectionText: 'selected text',
        },
        { windowId: 7 }
      );

      await flushEventLoop();
      expect({
        getItemCalls: getItemSpy.mock.calls,
        scopedDraftStored: values.has('local:kiloPendingAgentMemoryDraft:account-1'),
        setItemCalls: setItemSpy.mock.calls,
      }).toStrictEqual({ getItemCalls: [], scopedDraftStored: false, setItemCalls: [] });

      releaseLock.resolve();
      await lockTask;
      await vi.waitUntil(() => values.has('local:kiloPendingAgentMemoryDraft:account-1'));
      await navigator.locks.request(ACCOUNT_STORES_LOCK, () => undefined);

      expect({
        defaultDraftStored: values.has('local:kiloPendingAgentMemoryDraft'),
        heldLockNamesDuringSave,
        ownerReads: getItemSpy.mock.calls,
        savedKeys: setItemSpy.mock.calls.map(([key]) => key),
      }).toStrictEqual({
        defaultDraftStored: false,
        heldLockNamesDuringSave: [[ACCOUNT_STORES_LOCK]],
        ownerReads: [[ACCOUNT_OWNER_KEY]],
        savedKeys: ['local:kiloPendingAgentMemoryDraft:account-1'],
      });
    } finally {
      releaseLock.resolve();
      await lockTask;
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

describe('background trusted-sender gate over the browser tool message', () => {
  it('ignores an eval tab message that omits expectedOrigin', () => {
    const listener = harness.onMessageListeners.at(-1);

    expect(listener).toBeDefined();

    const sendResponse = vi.fn();
    const result = listener?.(
      {
        caller: { kind: 'workflow', runId: 'run-1' },
        code: 'return 1;',
        tabId: 7,
        type: EVAL_TAB_MESSAGE,
      },
      {
        id: 'kilo-test-extension-id',
        origin: 'chrome-extension://kilo-test-extension-id',
        url: 'chrome-extension://kilo-test-extension-id/entrypoints/sidepanel.html',
      },
      sendResponse
    );

    expect(result).toBeUndefined();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('ignores the browser tool message from a content-script sender', () => {
    const listener = harness.onMessageListeners.at(-1);

    expect(listener).toBeDefined();

    const sendResponse = vi.fn();
    const result = listener?.(
      toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 50,
        tool: 'kilo_browser_navigate',
      }),
      // A content script shares the extension id but reports the host page's web origin.
      { id: 'kilo-test-extension-id', origin: 'https://evil.example' },
      sendResponse
    );

    expect(result).toBeUndefined();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('answers a browser tool message from a trusted extension-page sender through the onMessage listener', async () => {
    const listener = harness.onMessageListeners.at(-1);

    expect(listener).toBeDefined();

    const sendResponse = vi.fn();
    const returned = listener?.(
      toolRequest({
        args: { url: 'https://example.com/' },
        tabId: 52,
        tool: 'kilo_browser_navigate',
      }),
      {
        id: 'kilo-test-extension-id',
        origin: 'chrome-extension://kilo-test-extension-id',
        url: 'chrome-extension://kilo-test-extension-id/entrypoints/sidepanel.html',
      },
      sendResponse
    );

    // Returning true keeps the message channel open for the async answer.
    expect(returned).toBe(true);
    await vi.waitFor(() => {
      expect(sendResponse.mock.calls.at(0)?.[0]).toMatchObject({ ok: false });
    });

    // The registration fake has no tabs API, so the branch refuses before creating a session — but the trusted sender got an answer.
    expect(sendResponse.mock.calls[0]?.[0]).toStrictEqual({
      error: 'Browser tool API is unavailable.',
      ok: false,
    });
  });
});
