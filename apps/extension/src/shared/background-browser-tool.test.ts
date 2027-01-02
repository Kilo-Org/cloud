/* eslint-disable max-dependencies, max-lines, require-await, typescript-eslint/require-await, unicorn/no-useless-undefined -- Fake extension runtime returns verbatim responses for assertions. */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BROWSER_TOOL_MESSAGE,
  CLAIM_TAB_MESSAGE,
  DISPOSE_BROWSER_CALLER_MESSAGE,
  EVAL_TAB_MESSAGE,
  RELEASE_BROWSER_CALLER_MESSAGE,
  TAB_NOT_INSPECTABLE_ERROR,
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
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
import type { BrowserDownloadsApi, BrowserDownloadItem } from '@/src/shared/browser-runtime';
import {
  AGENT_TAB_OUTSIDE_GROUP_ERROR,
  DOWNLOAD_PERMISSION_MISSING_ERROR,
  DOWNLOAD_PERMISSION_REQUIRED_ERROR,
} from '@/src/shared/browser-agent-checks';
import { TAB_TAKEN_ERROR } from '@/src/shared/browser-caller';
import type { BrowserCaller } from '@/src/shared/browser-caller';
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

const createCommandTrigger = (
  method: string,
  action: () => void
): ((command: string, params?: Record<string, unknown>) => void) => {
  let triggered = false;

  return command => {
    if (command === method && !triggered) {
      triggered = true;
      action();
    }
  };
};

const createArmedOnce = (
  action: () => void
): { readonly arm: () => void; readonly run: () => void } => {
  let armed = false;
  let fired = false;

  return {
    arm: () => {
      armed = true;
    },
    run: () => {
      if (armed && !fired) {
        fired = true;
        action();
      }
    },
  };
};

const requireTabGet = (
  tabsApi: BrowserTabsApi
): ((tabId: number) => BrowserTabInfo | Promise<BrowserTabInfo>) => {
  if (tabsApi.get === undefined) {
    throw new Error('The fake tabs API has no get.');
  }

  return tabsApi.get;
};

const createFakeDebuggerApi = (
  options: {
    readonly onCommand?:
      | ((method: string, params?: Record<string, unknown>) => Promise<void> | void)
      | undefined;
    readonly opensDialogOn?: string | undefined;
  } = {}
): {
  api: ChromeDebuggerApi;
  state: FakeDebuggerState;
  emitEvent: (method: string, params?: Record<string, unknown>) => void;
} => {
  const state: FakeDebuggerState = { attachCalls: 0, commands: [], detachCalls: 0 };
  const detachListeners: ChromeDebuggerDetachListener[] = [];
  const eventListeners: ChromeDebuggerEventListener[] = [];
  let dialogEmitted = false;
  const emitEvent = (method: string, params?: Record<string, unknown>): void => {
    for (const listener of eventListeners) {
      listener({}, method, params);
    }
  };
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

      await options.onCommand?.(method, commandParams);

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

  return { api, emitEvent, state };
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

describe('background WebMCP execution branch', () => {
  const panel = (conversationId: string): BrowserCaller => ({
    conversationId,
    kind: 'panel',
    panelId: 'panel-1',
  });
  const agent: BrowserCaller = {
    controllerId: 'controller-1',
    kind: 'agent',
    sessionHandle: 'session-1',
  };
  const definitionSignature = '["double","Double","D","https://example.com",{}]';
  const flushEventLoop = async (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    await promise;
  };
  const nextQueuedResponse = <Response>(responses: Response[]): Response => {
    const response = responses.shift();

    if (response === undefined) {
      throw new Error('Unexpected WebMCP execution.');
    }

    return response;
  };
  const executeRequest = ({
    caller,
    tabId,
    takeOver,
  }: {
    readonly caller: BrowserCaller;
    readonly tabId: number;
    readonly takeOver?: boolean;
  }): TabDebuggerRequest => ({
    arguments: '{}',
    caller,
    definitionSignature,
    documentId: 'doc-1',
    tabId,
    ...(takeOver === undefined ? {} : { takeOver }),
    toolName: 'double',
    type: WEB_MCP_EXECUTE_MESSAGE,
  });

  it('queues behind a caller holding the tab lease until it is released', async () => {
    const tabs = new Map([[70, { id: 70, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const holder = panel('conversation-a');
    const requester = panel('conversation-b');
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: { caller: holder, tabId: 70, type: CLAIM_TAB_MESSAGE },
        scriptingApi,
        tabsApi,
      })
    ).resolves.toMatchObject({ granted: true, ok: true });

    const pending = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: requester, tabId: 70 }),
      scriptingApi,
      tabsApi,
    });

    await flushEventLoop();
    expect(executions).toBe(0);

    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller: holder, type: RELEASE_BROWSER_CALLER_MESSAGE },
      scriptingApi: undefined,
      tabsApi,
    });

    await expect(pending).resolves.toStrictEqual({
      ok: true,
      result: { ok: true, value: 'done' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(1);
  });

  it('asks a panel to confirm before taking an agent-held tab and only executes after takeOver', async () => {
    const tabs = new Map([[71, { id: 71, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: { caller: agent, tabId: 71, type: CLAIM_TAB_MESSAGE },
        scriptingApi,
        tabsApi,
      })
    ).resolves.toMatchObject({ granted: true, ok: true });

    const panelCaller = panel('conversation-a');
    const first = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: panelCaller, tabId: 71 }),
      scriptingApi,
      tabsApi,
    });

    expect(first).toStrictEqual({
      ok: true,
      takeOver: { holderKind: 'agent', sessionTitle: 'Kilo CLI session', tabId: 71 },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(0);

    const confirmed = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: panelCaller, tabId: 71, takeOver: true }),
      scriptingApi,
      tabsApi,
    });

    expect(confirmed).toStrictEqual({
      ok: true,
      result: { ok: true, value: 'done' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(1);
  });

  it('serializes concurrent WebMCP calls on the same tab', async () => {
    const tabs = new Map([[72, { id: 72, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const caller = panel('conversation-a');
    const firstExecution =
      Promise.withResolvers<Awaited<ReturnType<BrowserScriptingApi['executeScript']>>>();
    let executions = 0;
    const responses = [
      firstExecution.promise,
      Promise.resolve([{ result: { ok: true, value: 'second' } }]),
    ];
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => {
        executions += 1;
        return nextQueuedResponse(responses);
      },
    };

    const first = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller, tabId: 72 }),
      scriptingApi,
      tabsApi,
    });
    await vi.waitFor(() => {
      expect(executions).toBe(1);
    });

    const second = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller, tabId: 72 }),
      scriptingApi,
      tabsApi,
    });
    await flushEventLoop();
    expect(executions).toBe(1);

    firstExecution.resolve([{ result: { ok: true, value: 'first' } }]);
    await expect(first).resolves.toMatchObject({ result: { ok: true, value: 'first' } });
    await expect(second).resolves.toMatchObject({ result: { ok: true, value: 'second' } });
    expect(executions).toBe(2);
  });

  it('cancels an agent WebMCP call when a panel confirms take-over', async () => {
    const tabs = new Map([[73, { id: 73, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const firstExecution =
      Promise.withResolvers<Awaited<ReturnType<BrowserScriptingApi['executeScript']>>>();
    let executions = 0;
    const responses = [
      firstExecution.promise,
      Promise.resolve([{ result: { ok: true, value: 'panel' } }]),
    ];
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => {
        executions += 1;
        return nextQueuedResponse(responses);
      },
    };
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 73 });

    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller: agent, tabId: 73, type: CLAIM_TAB_MESSAGE },
      scriptingApi,
      tabsApi,
    });

    const agentCall = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: agent, tabId: 73 }),
      scriptingApi,
      tabsApi,
    });
    await vi.waitFor(() => {
      expect(executions).toBe(1);
    });

    const panelCaller = panel('conversation-a');
    const panelCall = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: panelCaller, tabId: 73, takeOver: true }),
      scriptingApi,
      tabsApi,
    });

    await expect(agentCall).resolves.toStrictEqual({
      ok: true,
      result: { error: TAB_TAKEN_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    await expect(panelCall).resolves.toStrictEqual({
      ok: true,
      result: { ok: true, value: 'panel' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    firstExecution.resolve([{ result: { ok: true, value: 'late' } }]);
  });

  it('refuses an agent WebMCP call on a tab outside the session group', async () => {
    const tabs = new Map([[75, { id: 75, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: executeRequest({ caller: agent, tabId: 75 }),
        scriptingApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(0);
  });

  it('refuses an agent WebMCP call on a closed session', async () => {
    const tabs = new Map([[76, { id: 76, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 76 });
    await runtime.closeSession({ sessionHandle: 'session-1' });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: executeRequest({ caller: agent, tabId: 76 }),
        scriptingApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: TAB_TAKEN_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(0);
  });

  it('refuses an agent WebMCP call when no download guard is available', async () => {
    const tabs = new Map([[77, { id: 77, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 77 });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: executeRequest({ caller: agent, tabId: 77 }),
        scriptingApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: DOWNLOAD_PERMISSION_REQUIRED_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    expect(executions).toBe(0);
  });

  it('stops a download an agent WebMCP call starts', async () => {
    const tabs = new Map([[78, { id: 78, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const listeners: ((item: BrowserDownloadItem) => void)[] = [];
    const cancelled: number[] = [];
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async id => {
        cancelled.push(id);
      },
      onCreated: {
        addListener: listener => {
          listeners.push(listener);
        },
        removeListener: listener => {
          listeners.splice(0, listeners.length, ...listeners.filter(entry => entry !== listener));
        },
      },
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        for (const listener of listeners) {
          listener({
            filename: 'report.pdf',
            id: 9,
            state: 'in-progress',
            tabId: 78,
            url: 'https://example.com/report.pdf',
          });
        }

        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 78 });

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: agent, tabId: 78 }),
      scriptingApi,
      tabsApi,
    });

    expect(cancelled).toContain(9);
    expect(response).toMatchObject({
      ok: true,
      result: { ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('reports a file announced while the response interceptor settles', async () => {
    const tabs = new Map([[82, { id: 82, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const { api: debuggerApi, emitEvent } = createFakeDebuggerApi();
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        setTimeout(() => {
          emitEvent('Browser.downloadWillBegin', {
            guid: 'download-1',
            suggestedFilename: 'announced.bin',
            url: 'blob:https://example.com/announced',
          });
        }, 20);

        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 82 });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi,
        request: executeRequest({ caller: agent, tabId: 82 }),
        scriptingApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: DOWNLOAD_PERMISSION_MISSING_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('reports a download that the hold leaves waiting for its item', async () => {
    const tabs = new Map([[83, { id: 83, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: () => undefined,
      drain: () => [],
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'waiting_for_item' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [{ result: { ok: true, value: 'done' } }],
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 83 });

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      request: executeRequest({ caller: agent, tabId: 83 }),
      scriptingApi,
      tabsApi,
    });

    expect(response).toStrictEqual({
      ok: true,
      result: {
        error: 'the downloaded file may have been saved: downloading a file needs your approval.',
        ok: false,
      },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('names its own possibly saved file when the hold still has an earlier report', async () => {
    const tabs = new Map([[86, { id: 86, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: () => undefined,
      drain: () => [
        {
          filename: 'earlier.bin',
          kept: false,
          since: Date.now() - 60_000,
          step: undefined,
          tabId: 86,
          url: undefined,
        },
      ],
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'waiting_for_item' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [{ result: { ok: true, value: 'done' } }],
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 86 });

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      request: executeRequest({ caller: agent, tabId: 86 }),
      scriptingApi,
      tabsApi,
    });

    expect(response).toStrictEqual({
      ok: true,
      result: {
        error:
          'The download of earlier.bin, the downloaded file may have been saved: downloading a file needs your approval.',
        ok: false,
      },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('names a file once when the hold already reported the same name', async () => {
    const tabs = new Map([[87, { id: 87, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const hold = {
      announce: () => undefined,
      arm: () => undefined,
      closeSession: () => undefined,
      drain: () => [
        {
          filename: 'the downloaded file',
          kept: false,
          since: Date.now() - 60_000,
          step: undefined,
          tabId: 87,
          url: undefined,
        },
      ],
      handle: () => false,
      navigate: () => undefined,
      needOf: () => undefined,
      settle: async () => 'waiting_for_item' as const,
      tab: () => undefined,
      tracked: () => undefined,
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [{ result: { ok: true, value: 'done' } }],
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 87 });

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      downloadHold: hold,
      downloadsApi: () => downloadsApi,
      request: executeRequest({ caller: agent, tabId: 87 }),
      scriptingApi,
      tabsApi,
    });

    expect(response).toStrictEqual({
      ok: true,
      result: {
        error:
          'The download of the downloaded file may have been saved: downloading a file needs your approval.',
        ok: false,
      },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('cancels a download an agent WebMCP call starts in a tab the page opened', async () => {
    const tabs = new Map([
      [84, { id: 84, title: 'Example', url: 'https://example.com/' }],
      [85, { id: 85, title: 'Opened', url: 'https://example.com/opened' }],
    ]);
    const { api: baseTabs } = createFakeTabsApi(tabs);
    const createdListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const tabsApi: BrowserTabsApi = {
      ...baseTabs,
      onCreated: {
        addListener: listener => {
          createdListeners.push(listener);
        },
        removeListener: listener => {
          createdListeners.splice(
            0,
            createdListeners.length,
            ...createdListeners.filter(entry => entry !== listener)
          );
        },
      },
    };
    const listeners: ((item: BrowserDownloadItem) => void)[] = [];
    const cancelled: number[] = [];
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async id => {
        cancelled.push(id);
      },
      onCreated: {
        addListener: listener => {
          listeners.push(listener);
        },
        removeListener: listener => {
          listeners.splice(0, listeners.length, ...listeners.filter(entry => entry !== listener));
        },
      },
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        for (const listener of createdListeners) {
          listener({ id: 85, openerTabId: 84 });
        }

        for (const listener of listeners) {
          listener({
            filename: 'opened.pdf',
            id: 10,
            state: 'in-progress',
            tabId: 85,
            url: 'https://example.com/opened.pdf',
          });
        }

        return [{ result: { ok: true, value: 'done' } }];
      },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 84 });

    const response = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      request: executeRequest({ caller: agent, tabId: 84 }),
      scriptingApi,
      tabsApi,
    });

    expect(cancelled).toContain(10);
    expect(response).toMatchObject({
      ok: true,
      result: { ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('keeps a download report when the call returns early', async () => {
    const tabs = new Map([
      [86, { groupId: 7, id: 86, title: 'Example', url: 'https://example.com/' }],
    ]);
    const { api: baseTabs } = createFakeTabsApi(tabs);
    const pending: { revocation: Promise<void> | undefined } = { revocation: undefined };
    const runtimeRef: { current?: ReturnType<typeof getBrowserRuntime> } = {};
    const { api: debuggerApi, emitEvent } = createFakeDebuggerApi({
      onCommand: createCommandTrigger('Fetch.enable', () => {
        pending.revocation = runtimeRef.current?.noteTabGroupUpdated(86, -1);
      }),
    });
    const announceDownload = createArmedOnce(() => {
      emitEvent('Browser.downloadWillBegin', {
        guid: 'stale-1',
        suggestedFilename: 'stale.bin',
        url: 'blob:https://example.com/stale',
      });
    });
    const readTab = requireTabGet(baseTabs);
    const tabsApi: BrowserTabsApi & { readonly group: () => Promise<number> } = {
      ...baseTabs,
      get: async tabId => {
        const tab = await readTab(tabId);

        announceDownload.run();

        return tab;
      },
      group: async () => 7,
    };
    const tabGroupsApi: BrowserTabGroupsApi = {
      onRemoved: { addListener: () => undefined, removeListener: () => undefined },
      update: async () => undefined,
    };
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [{ result: { ok: true, value: 'done' } }],
    };
    const runtime = getBrowserRuntime({
      debuggerApi,
      scriptingApi,
      tabGroupsApi,
      tabsApi,
    });
    runtimeRef.current = runtime;

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 86 });
    await runtime.restoreSessions();
    announceDownload.arm();

    await expect(
      handleTabDebuggerRequest({
        debuggerApi,
        request: executeRequest({ caller: agent, tabId: 86 }),
        scriptingApi,
        tabGroupsApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: TAB_TAKEN_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    await pending.revocation;
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 86 });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi,
        request: executeRequest({ caller: agent, tabId: 86 }),
        scriptingApi,
        tabGroupsApi,
        tabsApi,
      })
    ).resolves.toStrictEqual({
      ok: true,
      result: { error: DOWNLOAD_PERMISSION_MISSING_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('cancels an agent WebMCP call when its session closes while the tool runs', async () => {
    const tabs = new Map([[79, { id: 79, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const execution =
      Promise.withResolvers<Awaited<ReturnType<BrowserScriptingApi['executeScript']>>>();
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => {
        executions += 1;
        return execution.promise;
      },
    };
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 79 });
    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller: agent, tabId: 79, type: CLAIM_TAB_MESSAGE },
      scriptingApi,
      tabsApi,
    });

    const pending = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: agent, tabId: 79 }),
      scriptingApi,
      tabsApi,
    });
    await vi.waitFor(() => {
      expect(executions).toBe(1);
    });

    await runtime.closeSession({ sessionHandle: 'session-1' });

    await expect(pending).resolves.toStrictEqual({
      ok: true,
      result: { error: TAB_TAKEN_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    execution.resolve([{ result: { ok: true, value: 'late' } }]);
  });

  it('releases an agent WebMCP lease granted after its session closed while waiting', async () => {
    const tabs = new Map([[81, { id: 81, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => [{ result: { ok: true, value: 'done' } }],
    };
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabsApi,
    });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 81 });

    const holder = panel('conversation-a');
    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: holder, tabId: 81, takeOver: true }),
      scriptingApi,
      tabsApi,
    });
    const pending = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: agent, tabId: 81 }),
      scriptingApi,
      tabsApi,
    });
    await flushEventLoop();

    await runtime.closeSession({ sessionHandle: 'session-1' });
    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller: holder, type: RELEASE_BROWSER_CALLER_MESSAGE },
      scriptingApi: undefined,
      tabsApi,
    });

    await expect(pending).resolves.toStrictEqual({
      ok: true,
      result: { error: TAB_TAKEN_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });

    const next = await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: panel('conversation-b'), tabId: 81 }),
      scriptingApi,
      tabsApi,
    });

    expect(next).toStrictEqual({
      ok: true,
      result: { ok: true, value: 'done' },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
  });

  it('refuses an agent WebMCP call when its tab leaves the session group mid-flight', async () => {
    const tabs = new Map([
      [80, { groupId: 7, id: 80, title: 'Example', url: 'https://example.com/' }],
    ]);
    const { api: baseTabs } = createFakeTabsApi(tabs);
    const tabsApi: BrowserTabsApi & { readonly group: () => Promise<number> } = {
      ...baseTabs,
      group: async () => 7,
    };
    const tabGroupsApi: BrowserTabGroupsApi = {
      onRemoved: { addListener: () => undefined, removeListener: () => undefined },
      update: async () => undefined,
    };
    const execution =
      Promise.withResolvers<Awaited<ReturnType<BrowserScriptingApi['executeScript']>>>();
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: () => {
        executions += 1;
        return execution.promise;
      },
    };
    const downloadsApi: BrowserDownloadsApi = {
      cancel: async () => undefined,
      onCreated: { addListener: () => undefined, removeListener: () => undefined },
    };
    const runtime = getBrowserRuntime({
      debuggerApi: undefined,
      downloadsApi: () => downloadsApi,
      scriptingApi,
      tabGroupsApi,
      tabsApi,
    });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: 80 });
    await handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: { caller: agent, tabId: 80, type: CLAIM_TAB_MESSAGE },
      scriptingApi,
      tabsApi,
    });

    const pending = handleTabDebuggerRequest({
      debuggerApi: undefined,
      request: executeRequest({ caller: agent, tabId: 80 }),
      scriptingApi,
      tabsApi,
    });
    await vi.waitFor(() => {
      expect(executions).toBe(1);
    });

    await runtime.noteTabGroupUpdated(80, -1);

    await expect(pending).resolves.toStrictEqual({
      ok: true,
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
      type: WEB_MCP_EXECUTE_MESSAGE,
    });
    execution.resolve([{ result: { ok: true, value: 'late' } }]);
  });

  it('fails closed when scripting or tabs APIs are unavailable', async () => {
    const tabs = new Map([[74, { id: 74, title: 'Example', url: 'https://example.com/' }]]);
    const { api: tabsApi } = createFakeTabsApi(tabs);
    const caller = panel('conversation-a');
    let executions = 0;
    const scriptingApi: BrowserScriptingApi = {
      executeScript: async () => {
        executions += 1;
        return [{ result: { ok: true, value: 'done' } }];
      },
    };

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: executeRequest({ caller, tabId: 74 }),
        scriptingApi: undefined,
        tabsApi,
      })
    ).resolves.toStrictEqual({ error: 'WebMCP execution API is unavailable.', ok: false });

    await expect(
      handleTabDebuggerRequest({
        debuggerApi: undefined,
        request: executeRequest({ caller, tabId: 74 }),
        scriptingApi,
        tabsApi: undefined,
      })
    ).resolves.toStrictEqual({ error: 'Tab lease API is unavailable.', ok: false });
    expect(executions).toBe(0);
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
