/* eslint-disable import/max-dependencies, max-lines */
import { storage } from '#imports';
import { ACCOUNT_STORES_LOCK, readOwner } from '@/src/shared/account-lifecycle';
import { buildPendingMemoryDraft } from '@/src/shared/agent-memories';
import {
  memoryWriteScopeForSubject,
  savePendingAgentMemoryDraft,
} from '@/src/shared/agent-memories-storage';
import { startDownloadHold } from '@/src/shared/browser-download-hold-host';
import type { DownloadHold } from '@/src/shared/browser-download-hold';
import type { DownloadHoldPermissionsApi } from '@/src/shared/browser-download-hold-listener';
import { createStorageSessionResponseInterceptPersistence } from '@/src/shared/browser-download-intercept-state';
import { createBrowserRuntime } from '@/src/shared/browser-runtime';
import type { BrowserDownloadsApi, BrowserRuntime } from '@/src/shared/browser-runtime';
import { createBrowserTabGroupController } from '@/src/shared/browser-tab-groups';
import type { BrowserTabGroupsApi } from '@/src/shared/browser-tab-groups';
import {
  createStorageSessionLeasePersistence,
  createTabLeaseRegistry,
} from '@/src/shared/browser-tab-leases';
import type { TabLeaseRegistry } from '@/src/shared/browser-tab-leases';
import { resolveExtensionApi } from '@/src/shared/extension-global-api';
import type { ExtensionGlobalScope } from '@/src/shared/extension-global-api';
import { isTrustedExtensionSender } from '@/src/shared/extension-sender';
import { createRuntimeBrowserBridge } from '@/src/shared/local-agents/browser-bridge';
import { readLocalAgentsHostApis, startLocalAgentsHost } from '@/src/shared/local-agents/host';
import {
  createLocalAgentControllerRegistry,
  createRegistryTabGroupPersistence,
} from '@/src/shared/local-agents/registry';
import type { LocalAgentStorageArea } from '@/src/shared/local-agents/storage';
import {
  ADD_TO_MEMORY_MENU_ID,
  enableActionClickSidePanel,
  openSidePanelInWindow,
  registerAddToMemoryMenu,
} from '@/src/shared/side-panel';
import type {
  NativeContextMenusApi,
  NativeContextMenusOnClickData,
  NativeContextMenusTab,
  NativeSidePanelOpenApi,
  NativeSidebarActionApi,
} from '@/src/shared/side-panel';
import {
  BROWSER_TOOL_MESSAGE,
  CLAIM_TAB_MESSAGE,
  DISPOSE_BROWSER_CALLER_MESSAGE,
  EVAL_TAB_MESSAGE,
  LIST_INSPECTABLE_TABS_MESSAGE,
  RELEASE_BROWSER_CALLER_MESSAGE,
  WEB_MCP_DISCOVER_MESSAGE,
  WEB_MCP_EXECUTE_MESSAGE,
  discoverWebMcpToolsInTab,
  executeWebMcpToolInTab,
  isTabDebuggerRequest,
  listInspectableTabs,
  listInspectableTabsWithTabsApi,
} from '@/src/shared/tab-debugger';
import type {
  BrowserScriptingApi,
  BrowserTabsApi,
  ChromeDebuggerApi,
  TabDebuggerRequest,
  TabDebuggerResponse,
} from '@/src/shared/tab-debugger';

interface ChromeRuntimeApi {
  readonly id?: string;
  readonly onInstalled?: {
    readonly addListener: (listener: () => void) => void;
  };
  readonly onSuspend?: {
    readonly addListener: (listener: () => void) => void;
  };
  readonly onMessage?: {
    readonly addListener: (
      listener: (
        message: unknown,
        sender: unknown,
        sendResponse: (response: TabDebuggerResponse) => void
      ) => boolean | void
    ) => void;
  };
}

export interface BackgroundExtensionApis {
  contextMenus?: NativeContextMenusApi;
  debugger?: ChromeDebuggerApi;
  downloads?: BrowserDownloadsApi;
  permissions?: DownloadHoldPermissionsApi;
  runtime?: ChromeRuntimeApi & { getURL?: (path: string) => string };
  scripting?: BrowserScriptingApi;
  sidePanel?: Parameters<typeof enableActionClickSidePanel>[0] & NativeSidePanelOpenApi;
  sidebarAction?: NativeSidebarActionApi;
  tabGroups?: BrowserTabGroupsApi;
  tabs?: NativeTabsApi;
}

const extensionScope = globalThis as typeof globalThis & {
  browser?: BackgroundExtensionApis;
  chrome?: BackgroundExtensionApis;
};

/*
 * The download hold, built while this worker's module is evaluated: `onDeterminingFilename`
 * only reaches an extension that was listening when the browser created the download, so the
 * listener cannot wait for `defineBackground` to run or for the first message.
 */
const profileDownloadHold = startDownloadHold({
  // Resolved per call so the global is read consistently with the rest of the worker.
  downloads: () => resolveExtensionApi(extensionScope, 'downloads'),
  // `chrome-extension://` on Chrome, `moz-extension://` on Firefox: the one signal that separates a browser that
  // Raises `onDeterminingFilename` from one that never can, before the optional permission decides anything.
  extensionOrigin: () => resolveExtensionApi(extensionScope, 'runtime')?.getURL?.(''),
  permissions: () => resolveExtensionApi(extensionScope, 'permissions'),
  // `storage` is the whole area multiplexer; the record's key selects `session:`.
  sessionStorage: () => storage,
});

/*
 * One browser runtime per tabs API — in the browser, the one `chrome.tabs`
 * object. Every browser-tool and eval message goes through it: it owns the
 * per-tab lease, the single debugger attachment per tab, one ref registry per
 * caller, and the serial call chain. Where `debuggerApi` is absent (Firefox)
 * the tab session builds the scripting backend.
 */
const browserRuntimes = new WeakMap<BrowserTabsApi, BrowserRuntime>();

// The lease registry outlives the runtime: a fresh worker's release must reach it before the first acquire loads stored leases.
const browserLeaseRegistries = new WeakMap<BrowserTabsApi, TabLeaseRegistry>();

const leaseRegistryFor = (tabsApi: BrowserTabsApi): TabLeaseRegistry => {
  const existing = browserLeaseRegistries.get(tabsApi);

  if (existing !== undefined) {
    return existing;
  }

  const leases = createTabLeaseRegistry({
    persistence: createStorageSessionLeasePersistence(storage),
  });

  browserLeaseRegistries.set(tabsApi, leases);

  return leases;
};

// One onRemoved listener per tabs API, wired lazily on the first message; the WeakSet keeps a second registration a no-op.
const runtimeCleanupWiredTabsApis = new WeakSet<BrowserTabsApi>();

const localAgentStorage: LocalAgentStorageArea = {
  getItem: key => storage.getItem(key),
  removeItem: key => storage.removeItem(key),
  setItem: (key, value) => storage.setItem(key, value),
};

// One shared registry persists session rows and their tab groups for the host and runtime.
const localAgentRegistry = createLocalAgentControllerRegistry({
  createHandle: () => crypto.randomUUID(),
  now: () => Date.now(),
  storage: localAgentStorage,
});

/** `chrome.tabs.group` is the one tab-group call that lives on the tabs API; the rest are `chrome.tabGroups`. */
type NativeTabsApi = BrowserTabsApi & Pick<BrowserTabGroupsApi, 'group'>;

/** Every dependency of a cached browser runtime; the tabs API keys the one runtime per browser. */
export interface BrowserRuntimeDependencies {
  readonly debuggerApi: ChromeDebuggerApi | undefined;
  /** The hold that decides a download before its file exists; absent on Firefox, which has no such event. */
  readonly downloadHold?: DownloadHold | undefined;
  /** `chrome.downloads`, resolved per call: the optional permission can change while the worker lives. */
  readonly downloadsApi?: (() => BrowserDownloadsApi | undefined) | undefined;
  readonly scriptingApi: BrowserScriptingApi | undefined;
  /** Absent on Firefox or without the `tabGroups` permission: sessions track their tabs by id. */
  readonly tabGroupsApi?: BrowserTabGroupsApi | undefined;
  readonly tabsApi: NativeTabsApi;
}

/** The runtime dependencies resolved from the extension globals; the tabs API is absent without a browser. */
export interface BackgroundBrowserRuntimeDependencies extends Omit<
  BrowserRuntimeDependencies,
  'tabsApi'
> {
  readonly tabsApi: NativeTabsApi | undefined;
}

/**
 * The one way background code assembles browser runtime dependencies: browser-first with chrome
 * fallback per namespace, `downloads` resolved per call, and the profile hold omitted when absent.
 */
export const resolveBackgroundBrowserRuntimeDependencies = (
  scope: ExtensionGlobalScope<BackgroundExtensionApis>,
  downloadHold: DownloadHold | undefined
): BackgroundBrowserRuntimeDependencies => ({
  debuggerApi: resolveExtensionApi(scope, 'debugger'),
  ...(downloadHold === undefined ? {} : { downloadHold }),
  downloadsApi: () => resolveExtensionApi(scope, 'downloads'),
  scriptingApi: resolveExtensionApi(scope, 'scripting'),
  tabGroupsApi: resolveExtensionApi(scope, 'tabGroups'),
  tabsApi: resolveExtensionApi(scope, 'tabs'),
});

export const getBrowserRuntime = ({
  debuggerApi,
  downloadHold: hold,
  downloadsApi,
  scriptingApi,
  tabGroupsApi,
  tabsApi,
}: BrowserRuntimeDependencies): BrowserRuntime => {
  const existing = browserRuntimes.get(tabsApi);

  if (existing !== undefined) {
    return existing;
  }

  const runtime = createBrowserRuntime({
    debuggerApi,
    ...(hold === undefined ? {} : { downloadHold: hold }),
    ...(downloadsApi === undefined ? {} : { downloadsApi }),
    leases: leaseRegistryFor(tabsApi),
    responseInterceptPersistence: createStorageSessionResponseInterceptPersistence(storage),
    scriptingApi,
    // Every session gets its group `Kilo · <title>`; an ended one collapses, greys and stays adoptable (D12).
    // `tabs.group` lives on the tabs API and the rest of the group surface on `chrome.tabGroups`.
    // Without the group API sessions track their tabs by id. Either way they outlive a worker restart in `storage.session`.
    tabGroups: createBrowserTabGroupController({
      api:
        tabGroupsApi === undefined
          ? { tabQuery: query => tabsApi.query(query) }
          : {
              ...(tabsApi.group === undefined ? {} : { group: tabsApi.group.bind(tabsApi) }),
              ...(tabGroupsApi.get === undefined
                ? {}
                : { get: groupId => tabGroupsApi.get?.(groupId) }),
              tabGroupOf: async tabId => {
                const tab = await tabsApi.get?.(tabId);

                return tab?.groupId;
              },
              tabQuery: query => tabsApi.query(query),
              ...(tabGroupsApi.update === undefined
                ? {}
                : {
                    update: async (groupId, props) => {
                      await tabGroupsApi.update?.(groupId, props);
                    },
                  }),
            },
      persistence: createRegistryTabGroupPersistence(localAgentRegistry),
    }),
    tabsApi,
  });

  browserRuntimes.set(tabsApi, runtime);

  if (!runtimeCleanupWiredTabsApis.has(tabsApi)) {
    runtimeCleanupWiredTabsApis.add(tabsApi);
    tabsApi.onRemoved?.addListener(tabId => {
      void runtime.disposeTab(tabId);
    });
    // A tab leaving its Kilo group (ungrouped or moved elsewhere) loses the session's access to it.
    tabsApi.onUpdated?.addListener((tabId, changeInfo) => {
      if (changeInfo.groupId !== undefined) {
        void runtime.noteTabGroupUpdated(tabId, changeInfo.groupId);
      }
    });
    // Dissolving a Kilo tab group revokes every tab in the session and clears its stale group id.
    tabGroupsApi?.onRemoved?.addListener(group => {
      if (group.id !== undefined) {
        void runtime.noteTabGroupRemoved(group.id);
      }
    });
    // A tab opened from a tab in a session's group joins that session (D9).
    tabsApi.onCreated?.addListener(tab => {
      if (tab.id !== undefined) {
        void runtime.noteTabCreated(tab.id, tab.openerTabId);
      }
    });
  }

  return runtime;
};

export const handleTabDebuggerRequest = async ({
  request,
  ...dependencies
}: BackgroundBrowserRuntimeDependencies & {
  request: TabDebuggerRequest;
}): Promise<TabDebuggerResponse> => {
  const { debuggerApi, scriptingApi, tabsApi } = dependencies;

  // One runtime per tabs API, and the same tab-group surface for the panel and the agent bridge. The hold goes in
  // On both paths: the cache is keyed by the tabs API alone, so a panel message that created the runtime without it
  // Would leave the agent bridge reusing a runtime whose guard can only cancel a file after it starts.
  const runtimeFor = (tabs: NativeTabsApi): BrowserRuntime =>
    getBrowserRuntime({ ...dependencies, tabsApi: tabs });

  try {
    if (request.type === LIST_INSPECTABLE_TABS_MESSAGE) {
      if (debuggerApi) {
        return {
          ok: true,
          tabs: await listInspectableTabs(debuggerApi),
          type: LIST_INSPECTABLE_TABS_MESSAGE,
        };
      }

      if (tabsApi) {
        return {
          ok: true,
          tabs: await listInspectableTabsWithTabsApi(tabsApi),
          type: LIST_INSPECTABLE_TABS_MESSAGE,
        };
      }

      return { error: 'Tab listing API is unavailable.', ok: false };
    }

    if (request.type === WEB_MCP_DISCOVER_MESSAGE) {
      if (scriptingApi) {
        return {
          ok: true,
          result: await discoverWebMcpToolsInTab({
            scriptingApi,
            tabId: request.tabId,
            tabsApi,
          }),
          type: WEB_MCP_DISCOVER_MESSAGE,
        };
      }

      return { error: 'WebMCP discovery API is unavailable.', ok: false };
    }

    if (request.type === WEB_MCP_EXECUTE_MESSAGE) {
      if (scriptingApi) {
        return {
          ok: true,
          result: await executeWebMcpToolInTab({
            arguments: request.arguments,
            definitionSignature: request.definitionSignature,
            documentId: request.documentId,
            scriptingApi,
            tabId: request.tabId,
            toolName: request.toolName,
          }),
          type: WEB_MCP_EXECUTE_MESSAGE,
        };
      }

      return { error: 'WebMCP execution API is unavailable.', ok: false };
    }

    if (request.type === EVAL_TAB_MESSAGE) {
      if (tabsApi === undefined) {
        return { error: 'Tab evaluation API is unavailable.', ok: false };
      }

      const runtime = runtimeFor(tabsApi);

      return {
        ok: true,
        result: await runtime.evalInTab({
          caller: request.caller,
          code: request.code,
          expectedOrigin: request.expectedOrigin,
          tabId: request.tabId,
          ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        }),
        type: EVAL_TAB_MESSAGE,
      };
    }

    if (request.type === CLAIM_TAB_MESSAGE) {
      if (tabsApi === undefined) {
        return { error: 'Tab lease API is unavailable.', ok: false };
      }

      const runtime = runtimeFor(tabsApi);

      return {
        granted: await runtime.claimTab({
          caller: request.caller,
          ...(request.from === undefined ? {} : { from: request.from }),
          tabId: request.tabId,
        }),
        ok: true,
        type: CLAIM_TAB_MESSAGE,
      };
    }

    if (request.type === RELEASE_BROWSER_CALLER_MESSAGE) {
      if (tabsApi === undefined) {
        return {
          ok: true,
          released: 0,
          type: RELEASE_BROWSER_CALLER_MESSAGE,
        };
      }

      const runtime = browserRuntimes.get(tabsApi);
      const released =
        runtime === undefined
          ? leaseRegistryFor(tabsApi).releaseCaller(request.caller)
          : runtime.releaseCaller(request.caller);

      return {
        ok: true,
        released,
        type: RELEASE_BROWSER_CALLER_MESSAGE,
      };
    }

    if (request.type === DISPOSE_BROWSER_CALLER_MESSAGE) {
      if (tabsApi === undefined) {
        // The session's storage deletion lands before the dispose answers, so a reader never sees the closed session.
        await dependencies.downloadHold?.flush?.();

        return {
          ok: true,
          released: 0,
          type: DISPOSE_BROWSER_CALLER_MESSAGE,
        };
      }

      if (request.caller.kind !== 'agent') {
        // Non-agent cleanup has no session storage to delete, so a cache miss must not build a runtime.
        const existing = browserRuntimes.get(tabsApi);

        if (existing === undefined) {
          const released = leaseRegistryFor(tabsApi).releaseCaller(request.caller);

          // The session's storage deletion lands before the dispose answers, so a reader never sees the closed session.
          await dependencies.downloadHold?.flush?.();

          return {
            ok: true,
            released,
            type: DISPOSE_BROWSER_CALLER_MESSAGE,
          };
        }

        const released = existing.disposeCaller(request.caller);

        // The session's storage deletion lands before the dispose answers, so a reader never sees the closed session.
        await dependencies.downloadHold?.flush?.();

        return {
          ok: true,
          released,
          type: DISPOSE_BROWSER_CALLER_MESSAGE,
        };
      }

      const released = runtimeFor(tabsApi).disposeCaller(request.caller);

      // The session's storage deletion lands before the dispose answers, so a reader never sees the closed session.
      await dependencies.downloadHold?.flush?.();

      return {
        ok: true,
        released,
        type: DISPOSE_BROWSER_CALLER_MESSAGE,
      };
    }

    if (request.type === BROWSER_TOOL_MESSAGE) {
      if (tabsApi === undefined) {
        return { error: 'Browser tool API is unavailable.', ok: false };
      }

      const runtime = runtimeFor(tabsApi);
      const outcome = await runtime.runTool({
        ...(request.agent === undefined ? {} : { agent: request.agent }),
        arguments: request.arguments,
        caller: request.caller,
        ...(request.safeMode === undefined ? {} : { safeMode: request.safeMode }),
        tabId: request.tabId,
        ...(request.takeOver === undefined ? {} : { takeOver: request.takeOver }),
        toolName: request.tool,
      });

      if (outcome.kind === 'needs_permission') {
        return {
          ok: true,
          permission: {
            items: outcome.items.map(item => ({ ...item })),
            ...(outcome.stepToken === undefined ? {} : { stepToken: outcome.stepToken }),
          },
          result: outcome.result,
          type: BROWSER_TOOL_MESSAGE,
        };
      }

      if (outcome.kind === 'origin_changed') {
        return {
          ok: true,
          originChanged: { from: outcome.from, to: outcome.to },
          result: outcome.result,
          type: BROWSER_TOOL_MESSAGE,
        };
      }

      if (outcome.kind === 'needs_take_over') {
        return {
          ok: true,
          takeOver: {
            holderKind: 'agent',
            sessionTitle: outcome.owner.title ?? 'Kilo CLI session',
            tabId: request.tabId,
          },
          type: BROWSER_TOOL_MESSAGE,
        };
      }

      if (outcome.kind === 'unsupported') {
        return { ok: true, result: outcome.result, type: BROWSER_TOOL_MESSAGE };
      }

      return {
        ok: true,
        result: outcome.result,
        type: BROWSER_TOOL_MESSAGE,
        ...(outcome.withheldFrames === undefined ? {} : { withheldFrames: outcome.withheldFrames }),
      };
    }

    // Every schema-valid request type is handled above; this keeps the chain total for future message types.
    return { error: 'Unsupported tab debugger request.', ok: false };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Debugger request failed.',
      ok: false,
    };
  }
};

const handleAddToMemoryClick = (
  info: NativeContextMenusOnClickData,
  tab: NativeContextMenusTab | undefined,
  {
    sidePanelOpen,
    sidebarAction,
  }: {
    sidePanelOpen?: NativeSidePanelOpenApi | undefined;
    sidebarAction?: NativeSidebarActionApi | undefined;
  }
): void => {
  if (info.menuItemId !== ADD_TO_MEMORY_MENU_ID) {
    return;
  }

  const draft = buildPendingMemoryDraft({
    now: Date.now(),
    pageTitle: tab?.title ?? '',
    pageUrl: info.pageUrl ?? tab?.url ?? '',
    selectionText: info.selectionText,
  });

  if (draft === undefined) {
    return;
  }

  const windowId = tab?.windowId;
  if (windowId !== undefined) {
    // User-gesture contract: open synchronously before any await.
    try {
      const openResult = openSidePanelInWindow({
        sidePanelOpen,
        sidebarAction,
        windowId,
      });
      // Fire-and-forget: must not await before storage save, and open failures are non-fatal.
      // eslint-disable-next-line promise/prefer-await-to-then, promise/prefer-await-to-callbacks -- user-gesture open must not await
      void Promise.resolve(openResult).catch((error: unknown) => {
        console.warn('Failed to open side panel for Add to memory:', error);
      });
    } catch (error) {
      console.warn('Failed to open side panel for Add to memory:', error);
    }
  }

  // Keep open/save non-blocking in the SW click path.
  void (async (): Promise<void> => {
    try {
      await navigator.locks.request(ACCOUNT_STORES_LOCK, async () => {
        const owner = await readOwner(storage);
        if (owner === null) {
          return;
        }
        await savePendingAgentMemoryDraft(
          storage,
          draft,
          memoryWriteScopeForSubject(owner.subject)
        );
      });
    } catch (error) {
      console.warn('Failed to save pending agent memory draft:', error);
    }
  })();
};

export default defineBackground(() => {
  // Resolve every extension API through one browser-first, chrome-fallback helper.
  // This keeps lifecycle, messaging, side panel, and bridge paths from binding different namespaces.
  const resolve = <TKey extends keyof BackgroundExtensionApis>(
    key: TKey
  ): BackgroundExtensionApis[TKey] | undefined => resolveExtensionApi(extensionScope, key);

  // Local agents register every listener here so one service-worker wake serves either feature.
  // The bridge resolves the runtime lazily: a CLI session opens it, not every worker boot.
  const tabsApi = resolve('tabs');

  // The hold decides every download of the profile; its listener was installed when this module was
  // Evaluated, so the first download of this worker already has an answer. Firefox has none: its guard
  // Cancels a file after it starts, and the runtime arms that tier when it is given no hold.
  startLocalAgentsHost({
    ...readLocalAgentsHostApis(),
    registry: localAgentRegistry,
    ...(tabsApi === undefined
      ? {}
      : {
          bridge: createRuntimeBrowserBridge({
            activeTabId: async () => {
              const tabs = await resolve('tabs')?.query({ active: true, lastFocusedWindow: true });

              return tabs?.[0]?.id;
            },
            runtime: () => {
              const dependencies = resolveBackgroundBrowserRuntimeDependencies(
                extensionScope,
                profileDownloadHold
              );

              return getBrowserRuntime({
                ...dependencies,
                tabsApi: dependencies.tabsApi ?? tabsApi,
              });
            },
          }),
        }),
  });

  const menusApi = resolve('contextMenus');
  const sidePanelApi = resolve('sidePanel');
  const sidePanelOpen: NativeSidePanelOpenApi | undefined = sidePanelApi;
  const sidebarAction = resolve('sidebarAction');

  void enableActionClickSidePanel(sidePanelApi);

  void registerAddToMemoryMenu(menusApi);
  const runtimeApi = resolve('runtime');
  runtimeApi?.onInstalled?.addListener(() => {
    void registerAddToMemoryMenu(menusApi);
  });
  runtimeApi?.onSuspend?.addListener(() => {
    const tabs = resolve('tabs');
    if (tabs === undefined) {
      return;
    }

    void browserRuntimes.get(tabs)?.suspend();
  });

  menusApi?.onClicked.addListener((info, tab) => {
    handleAddToMemoryClick(info, tab, { sidePanelOpen, sidebarAction });
  });

  runtimeApi?.onMessage?.addListener((message, sender, sendResponse) => {
    if (!isTrustedExtensionSender(sender, runtimeApi?.id)) {
      return;
    }

    if (!isTabDebuggerRequest(message)) {
      return;
    }

    void (async (): Promise<void> => {
      const response = await handleTabDebuggerRequest({
        ...resolveBackgroundBrowserRuntimeDependencies(extensionScope, profileDownloadHold),
        request: message,
      });
      sendResponse(response);
    })();

    return true;
  });
});
