/* eslint-disable max-lines */
import { z } from 'zod';
import { toBrowserOrigin } from './browser-agent-checks';
import { browserCallerSchema } from './browser-caller';
import type { BrowserCaller } from './browser-caller';
import { createSerialAsyncChain } from './serial-async-chain';

export const DEBUGGER_PROTOCOL_VERSION = '1.3';
export const LIST_INSPECTABLE_TABS_MESSAGE = 'kilo.tabs.listInspectable';
export const EVAL_TAB_MESSAGE = 'kilo.tabs.eval';
export const WEB_MCP_DISCOVER_MESSAGE = 'kilo.tabs.webMcpDiscover';
export const WEB_MCP_EXECUTE_MESSAGE = 'kilo.tabs.webMcpExecute';
export const BROWSER_TOOL_MESSAGE = 'kilo.tabs.browserTool';
export const CLAIM_TAB_MESSAGE = 'kilo.tabs.claim';
export const RELEASE_BROWSER_CALLER_MESSAGE = 'kilo.tabs.releaseBrowserCaller';
export const DISPOSE_BROWSER_CALLER_MESSAGE = 'kilo.tabs.disposeBrowserCaller';
export const DEFAULT_EVAL_TIMEOUT_MS = 5000;
/**
 * The debugger can only attach to ordinary pages. `chrome://`, extension and
 * devtools targets reject `debugger.attach`, so the browser-tool path checks
 * the tab URL first and fails with this message instead of surfacing a
 * browser-internal attach error.
 */
export const TAB_NOT_INSPECTABLE_ERROR = 'The selected tab is not inspectable.';

export interface ChromeDebuggerTargetInfo {
  readonly attached?: boolean;
  readonly tabId?: number;
  readonly title?: string;
  readonly type?: string;
  readonly url?: string;
}

export interface ChromeDebuggerTarget {
  readonly tabId: number;
  /**
   * A flattened child session of this tab — an out-of-process iframe, which
   * `Target.setAutoAttach` attaches under the tab's one debugger. Absent for
   * the tab's own session.
   */
  readonly sessionId?: string;
}

/** CDP events report which target they came from; a session filters on `tabId`. */
export interface ChromeDebuggerEventSource {
  readonly tabId?: number;
  /** Set when the event came from a flattened child session rather than the tab itself. */
  readonly sessionId?: string;
}

export type ChromeDebuggerEventListener = (
  source: ChromeDebuggerEventSource,
  method: string,
  params: Record<string, unknown> | undefined
) => void;

export type ChromeDebuggerDetachListener = (
  source: ChromeDebuggerEventSource,
  reason?: string
) => void;

/** `chrome.debugger.onEvent` — the CDP events a browser-tool session collects between calls. */
export interface ChromeDebuggerEventApi {
  readonly addListener: (listener: ChromeDebuggerEventListener) => void;
  readonly removeListener: (listener: ChromeDebuggerEventListener) => void;
}

/** `chrome.debugger.onDetach` — fires when the tab closes or the debugger detaches. */
export interface ChromeDebuggerDetachApi {
  readonly addListener: (listener: ChromeDebuggerDetachListener) => void;
  readonly removeListener: (listener: ChromeDebuggerDetachListener) => void;
}

export interface ChromeDebuggerApi {
  readonly attach: (target: ChromeDebuggerTarget, requiredVersion: string) => Promise<void> | void;
  readonly detach: (target: ChromeDebuggerTarget) => Promise<void> | void;
  readonly getTargets: () => Promise<ChromeDebuggerTargetInfo[]> | ChromeDebuggerTargetInfo[];
  readonly onDetach: ChromeDebuggerDetachApi;
  readonly onEvent: ChromeDebuggerEventApi;
  // The CDP response shape depends on `method`; callers validate it with a schema (see evalInTab).
  readonly sendCommand: (
    target: ChromeDebuggerTarget,
    method: string,
    commandParams?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined> | (Record<string, unknown> | undefined);
}

export interface BrowserTabInfo {
  readonly active?: boolean;
  /** `chrome.tabGroups` id the tab is in; `-1` (or absent) when ungrouped. */
  readonly groupId?: number;
  readonly id?: number;
  /** `loading` while a document loads, `complete` once it has. */
  readonly status?: string;
  readonly title?: string;
  readonly url?: string;
  readonly windowId?: number;
}

export interface BrowserTabCreatedApi {
  readonly addListener: (
    listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
  ) => void;
  readonly removeListener?: (
    listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
  ) => void;
}

export interface BrowserTabRemovedApi {
  readonly addListener: (listener: (tabId: number) => void) => void;
  readonly removeListener: (listener: (tabId: number) => void) => void;
}

export interface BrowserTabsApi {
  /** Firefox's `tabs.captureTab`: renders one tab's viewport without making it the active tab. */
  readonly captureTab?: (
    tabId: number,
    options?: { readonly format: 'png'; readonly scale?: number }
  ) => Promise<string> | string;
  readonly captureVisibleTab?: (
    windowId?: number,
    options?: { readonly format: 'png' }
  ) => Promise<string> | string;
  readonly get?: (tabId: number) => Promise<BrowserTabInfo> | BrowserTabInfo;
  /** `chrome.tabs.onRemoved` — a browser-tool session disposes when its tab closes. */
  /** `chrome.tabs.onCreated` — a tab opened from a session's tab joins that session. */
  readonly onCreated?: BrowserTabCreatedApi;
  readonly onRemoved?: BrowserTabRemovedApi;
  /**
   * `chrome.tabs.onUpdated` — the browser's own progress signal; a tab is
   * inspectable only after its document commits.
   */
  readonly onUpdated?: {
    readonly addListener: (
      listener: (
        tabId: number,
        changeInfo: {
          readonly groupId?: number;
          readonly pendingUrl?: string;
          readonly status?: string;
          readonly url?: string;
        },
        tab?: { readonly groupId?: number; readonly url?: string }
      ) => void
    ) => void;
    readonly removeListener: (
      listener: (tabId: number, changeInfo: never, tab?: never) => void
    ) => void;
  };
  readonly query: (
    queryInfo: Record<string, unknown>
  ) => Promise<BrowserTabInfo[]> | BrowserTabInfo[];
  /** `chrome.tabs.remove` — a call that opened a tab and cannot use it closes it again. */
  readonly remove?: ((tabId: number) => Promise<void> | void) | undefined;
  readonly update?: (
    tabId: number,
    updateProperties: { readonly active?: boolean; readonly url?: string }
  ) => Promise<BrowserTabInfo> | BrowserTabInfo;
}

export interface BrowserScriptingInjectionResult {
  // Firefox sets `error` (the thrown/rejected value) when the injected function fails; `result` is absent.
  readonly error?: unknown;
  readonly result?: unknown;
  // Chrome reports the target document and frame of a successful injection.
  readonly documentId?: string;
  readonly frameId?: number;
}

export interface BrowserScriptingApi {
  readonly executeScript: <Result>(details: {
    readonly args: string[];
    readonly func: (...args: string[]) => Result;
    readonly target: {
      readonly allFrames?: boolean;
      readonly documentIds?: string[];
      readonly frameIds?: number[];
      readonly tabId: number;
    };
    /** `ISOLATED` is the extension's content-script world, where page script cannot reach the DOM it reads. */
    readonly world: 'ISOLATED' | 'MAIN';
  }) => Promise<BrowserScriptingInjectionResult[]> | BrowserScriptingInjectionResult[];
}

export interface InspectableTab {
  readonly id: number;
  readonly title: string;
  readonly url: string;
}

export interface ViewportScreenshot {
  readonly dataUrl: string;
  readonly devicePixelRatio: number;
  readonly height: number;
  readonly mediaType: 'image/png';
  readonly width: number;
}

export interface WebMcpToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly origin: string;
  readonly inputSchema: unknown;
}

export interface WebMcpDiscoveryResult {
  readonly documentId: string;
  readonly tabOrigin?: string | undefined;
  readonly tools: WebMcpToolDescriptor[];
}

interface WebMcpDiscoveryPayload {
  readonly origin: string;
  readonly tools: WebMcpToolDescriptor[];
}

/** Pre-execution failures that a fresh discovery can recover from. */
export type WebMcpExecuteErrorCode = 'tool-unavailable' | 'tool-changed';

/*
 * Injected page code cannot report a rejection: Chrome turns a throw inside
 * `executeScript` into a null result with no error, which would read as a
 * successful tool call. The injected executor therefore reports through this
 * envelope, and a missing envelope is treated as a failure.
 */
export type WebMcpExecuteEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly code?: WebMcpExecuteErrorCode | undefined;
      readonly error: string;
      readonly ok: false;
    };

export type EvalTabResult =
  | {
      readonly description?: string;
      readonly ok: true;
      readonly value?: unknown;
    }
  | {
      readonly code?: WebMcpExecuteErrorCode | undefined;
      readonly error: string;
      readonly ok: false;
    };

/**
 * A panel asked for a tab an agent holds. The side panel shows the
 * confirmation and sends the call again with `takeOver: true`; without that
 * answer the agent keeps the tab and the panel does not take it.
 */
export interface BrowserTabTakeOverRequest {
  readonly holderKind: 'agent';
  readonly sessionTitle: string;
  readonly tabId: number;
}

export type TabDebuggerRequest =
  | {
      readonly type: typeof LIST_INSPECTABLE_TABS_MESSAGE;
    }
  | {
      readonly caller: BrowserCaller;
      readonly code: string;
      readonly expectedOrigin: string;
      readonly tabId: number;
      readonly timeoutMs?: number;
      readonly type: typeof EVAL_TAB_MESSAGE;
    }
  | {
      readonly caller: BrowserCaller;
      readonly from?: BrowserCaller;
      readonly tabId: number;
      readonly type: typeof CLAIM_TAB_MESSAGE;
    }
  | {
      readonly caller: BrowserCaller;
      readonly type: typeof RELEASE_BROWSER_CALLER_MESSAGE;
    }
  | {
      readonly caller: BrowserCaller;
      readonly type: typeof DISPOSE_BROWSER_CALLER_MESSAGE;
    }
  | {
      readonly tabId: number;
      readonly type: typeof WEB_MCP_DISCOVER_MESSAGE;
    }
  | {
      readonly arguments: string;
      readonly definitionSignature: string;
      readonly documentId: string;
      readonly tabId: number;
      readonly toolName: string;
      readonly type: typeof WEB_MCP_EXECUTE_MESSAGE;
    }
  | {
      /**
       * Present only for the CLI agent transport: the grant pairs the session
       * already approved and the sensitive step token a retry carries.
       */
      readonly agent?: BrowserToolAgentContext | undefined;
      readonly arguments: Record<string, unknown>;
      readonly caller: BrowserCaller;
      /**
       * The panel's mode, when it has one: safe mode exposes only the read-only
       * tools, so a modal state must not name an answer the caller cannot call.
       */
      readonly safeMode?: boolean | undefined;
      readonly tabId: number;
      readonly takeOver?: boolean;
      readonly tool: string;
      readonly type: typeof BROWSER_TOOL_MESSAGE;
    };

/** The grant pairs and step tokens one CLI agent call carries. */
export interface BrowserToolAgentContext {
  readonly authorized: readonly {
    readonly class: 'act' | 'navigate' | 'read';
    readonly origin: string;
  }[];
  readonly sensitive?: readonly string[] | undefined;
}

export type TabDebuggerResponse =
  | {
      readonly ok: true;
      readonly tabs: InspectableTab[];
      readonly type: typeof LIST_INSPECTABLE_TABS_MESSAGE;
    }
  | {
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof EVAL_TAB_MESSAGE;
    }
  | {
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof WEB_MCP_DISCOVER_MESSAGE;
    }
  | {
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof WEB_MCP_EXECUTE_MESSAGE;
    }
  | {
      readonly granted: boolean;
      readonly ok: true;
      readonly type: typeof CLAIM_TAB_MESSAGE;
    }
  | {
      readonly released: number;
      readonly ok: true;
      readonly type: typeof RELEASE_BROWSER_CALLER_MESSAGE;
    }
  | {
      /** `needs_permission`: the transport maps this to JSON-RPC -32010. */
      readonly permission?:
        | {
            readonly items: readonly Record<string, unknown>[];
            readonly stepToken?: string | undefined;
          }
        | undefined;
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof BROWSER_TOOL_MESSAGE;
      /** Origins whose frames this agent call could not read. */
      readonly withheldFrames?: readonly string[] | undefined;
    }
  | {
      /** `origin_changed`: the transport maps this to JSON-RPC -32012. */
      readonly originChanged: { readonly from: string; readonly to: string };
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof BROWSER_TOOL_MESSAGE;
    }
  | {
      readonly released: number;
      readonly ok: true;
      readonly type: typeof DISPOSE_BROWSER_CALLER_MESSAGE;
    }
  | {
      readonly result: EvalTabResult;
      readonly ok: true;
      readonly type: typeof BROWSER_TOOL_MESSAGE;
    }
  | {
      readonly ok: true;
      readonly takeOver: BrowserTabTakeOverRequest;
      readonly type: typeof BROWSER_TOOL_MESSAGE;
    }
  | {
      readonly error: string;
      readonly ok: false;
    };

const inspectableTabSchema = z.object({
  id: z.number(),
  title: z.string(),
  url: z.string(),
});
const evalTabResultSchema = z.union([
  z.object({
    description: z.string().optional(),
    ok: z.literal(true),
    value: z.unknown().optional(),
  }),
  z.object({
    code: z.enum(['tool-unavailable', 'tool-changed']).optional(),
    error: z.string(),
    ok: z.literal(false),
  }),
]);
const webMcpToolDescriptorSchema = z.object({
  description: z.string(),
  inputSchema: z.unknown(),
  name: z.string(),
  origin: z.string(),
  title: z.string(),
});
const webMcpToolDescriptorsSchema = z.array(webMcpToolDescriptorSchema);
export const webMcpDiscoveryResultSchema = z.object({
  documentId: z.string(),
  tabOrigin: z.string().optional(),
  tools: webMcpToolDescriptorsSchema,
});
const webMcpDiscoveryPayloadSchema = z.object({
  origin: z.string(),
  tools: z.array(z.unknown()),
});
const tabDebuggerRequestSchema = z.union([
  z.object({
    type: z.literal(LIST_INSPECTABLE_TABS_MESSAGE),
  }),
  z.object({
    tabId: z.number(),
    type: z.literal(WEB_MCP_DISCOVER_MESSAGE),
  }),
  z.object({
    arguments: z.string(),
    definitionSignature: z.string(),
    documentId: z.string(),
    tabId: z.number(),
    toolName: z.string(),
    type: z.literal(WEB_MCP_EXECUTE_MESSAGE),
  }),
  z.object({
    caller: browserCallerSchema,
    code: z.string(),
    expectedOrigin: z.string().min(1),
    tabId: z.number(),
    timeoutMs: z.number().optional(),
    type: z.literal(EVAL_TAB_MESSAGE),
  }),
  z.object({
    caller: browserCallerSchema,
    from: browserCallerSchema.optional(),
    tabId: z.number(),
    type: z.literal(CLAIM_TAB_MESSAGE),
  }),
  z.object({
    caller: browserCallerSchema,
    type: z.literal(RELEASE_BROWSER_CALLER_MESSAGE),
  }),
  z.object({
    caller: browserCallerSchema,
    type: z.literal(DISPOSE_BROWSER_CALLER_MESSAGE),
  }),
  z.object({
    agent: z
      .object({
        authorized: z.array(
          z.object({ class: z.enum(['act', 'navigate', 'read']), origin: z.string().min(1) })
        ),
        sensitive: z.array(z.string()).optional(),
      })
      .optional(),
    arguments: z.record(z.string(), z.unknown()),
    caller: browserCallerSchema,
    /**
     * The panel's mode when it has one: safe mode exposes only the read-only
     * tools, so a modal state must not name an answer the caller cannot call.
     * Absent for a CLI agent, whose tool set always has the handler.
     */
    safeMode: z.boolean().optional(),
    tabId: z.number(),
    takeOver: z.boolean().optional(),
    tool: z.string(),
    type: z.literal(BROWSER_TOOL_MESSAGE),
  }),
]);
const tabDebuggerResponseSchema = z.union([
  z.object({
    ok: z.literal(true),
    tabs: z.array(inspectableTabSchema),
    type: z.literal(LIST_INSPECTABLE_TABS_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    result: evalTabResultSchema,
    type: z.literal(EVAL_TAB_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    result: evalTabResultSchema,
    type: z.literal(WEB_MCP_DISCOVER_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    result: evalTabResultSchema,
    type: z.literal(WEB_MCP_EXECUTE_MESSAGE),
  }),
  z.object({
    granted: z.boolean(),
    ok: z.literal(true),
    type: z.literal(CLAIM_TAB_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    released: z.number(),
    type: z.literal(RELEASE_BROWSER_CALLER_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    originChanged: z.object({ from: z.string(), to: z.string() }),
    result: evalTabResultSchema,
    type: z.literal(BROWSER_TOOL_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    released: z.number(),
    type: z.literal(DISPOSE_BROWSER_CALLER_MESSAGE),
  }),
  z.object({
    ok: z.literal(true),
    permission: z
      .object({
        items: z.array(z.record(z.string(), z.unknown())),
        stepToken: z.string().optional(),
      })
      .optional(),
    result: evalTabResultSchema,
    type: z.literal(BROWSER_TOOL_MESSAGE),
    withheldFrames: z.array(z.string()).optional(),
  }),
  z.object({
    ok: z.literal(true),
    takeOver: z.object({
      holderKind: z.literal('agent'),
      sessionTitle: z.string(),
      tabId: z.number(),
    }),
    type: z.literal(BROWSER_TOOL_MESSAGE),
  }),
  z.object({
    error: z.string(),
    ok: z.literal(false),
  }),
]);
const chromeEvalResultSchema = z.object({
  description: z.string().optional(),
  value: z.unknown().optional(),
});
const chromeEvalResponseSchema = z.object({
  exceptionDetails: z.unknown().optional(),
  result: chromeEvalResultSchema.optional(),
});
const chromeFrameTreeSchema = z.object({
  frameTree: z.object({
    frame: z.object({
      id: z.string().min(1),
      securityOrigin: z.string().optional(),
      url: z.string().optional(),
    }),
  }),
});
const chromeIsolatedWorldSchema = z.object({
  executionContextId: z.number().int().positive(),
});
const maxEvalStringLength = 8000;

/** The page URLs the debugger can attach to: ordinary http(s)/file documents, never browser-internal pages. */
export const isInspectablePageUrl = (url: string | undefined): url is string =>
  url?.startsWith('http://') === true ||
  url?.startsWith('https://') === true ||
  url?.startsWith('file://') === true;

export const listInspectableTabs = async (
  debuggerApi: ChromeDebuggerApi
): Promise<InspectableTab[]> => {
  const targets = await debuggerApi.getTargets();

  return targets
    .filter(
      (
        target
      ): target is ChromeDebuggerTargetInfo & { readonly tabId: number; readonly url: string } =>
        target.type === 'page' && target.tabId !== undefined && isInspectablePageUrl(target.url)
    )
    .map(target => {
      const title = target.title?.trim();

      return {
        id: target.tabId,
        title: title === undefined || title === '' ? target.url : title,
        url: target.url,
      };
    });
};

export const listInspectableTabsWithTabsApi = async (
  tabsApi: BrowserTabsApi
): Promise<InspectableTab[]> => {
  const tabs = await tabsApi.query({});

  return tabs
    .filter(
      (tab): tab is BrowserTabInfo & { readonly id: number; readonly url: string } =>
        tab.id !== undefined && isInspectablePageUrl(tab.url)
    )
    .map(tab => {
      const title = tab.title?.trim();

      return {
        id: tab.id,
        title: title === undefined || title === '' ? tab.url : title,
        url: tab.url,
      };
    });
};

const getTabId = (tab: BrowserTabInfo | undefined): number | undefined => tab?.id;

export type InspectableTabResolution =
  | {
      readonly ok: true;
      readonly tab: BrowserTabInfo | undefined;
    }
  | {
      readonly error: string;
      readonly ok: false;
    };

/**
 * Reads the selected tab and refuses the browser-tool session when the tab is
 * gone or is a browser-internal page the debugger cannot attach to. A tabs API
 * without `get` (Firefox scripting path) cannot check, so it is treated as
 * inspectable and the attach call reports any real failure.
 */
export const getInspectableTab = async ({
  tabId,
  tabsApi,
}: {
  readonly tabId: number;
  readonly tabsApi: BrowserTabsApi;
}): Promise<InspectableTabResolution> => {
  const getTab = tabsApi.get?.bind(tabsApi);

  if (getTab === undefined) {
    return { ok: true, tab: undefined };
  }

  try {
    const tab = await getTab(tabId);

    return isInspectablePageUrl(tab.url)
      ? { ok: true, tab }
      : { error: TAB_NOT_INSPECTABLE_ERROR, ok: false };
  } catch {
    // A closed or never-existing tab id is not inspectable.
    return { error: TAB_NOT_INSPECTABLE_ERROR, ok: false };
  }
};

const pngDataUrlPrefix = 'data:image/png;base64,';
const pngHeaderBase64Length = 32;
const pngHeaderScanLength = 64;
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const isAsciiWhitespace = (character: string): boolean =>
  character === ' ' ||
  character === '\t' ||
  character === '\n' ||
  character === '\r' ||
  character === '\f';

const getPngDimensions = (dataUrl: string): { height: number; width: number } | undefined => {
  try {
    const payloadStart = pngDataUrlPrefix.length;
    const scanEnd = Math.min(dataUrl.length, payloadStart + pngHeaderScanLength);
    let headerBase64 = '';

    // The PNG header is the first 24 bytes: signature, chunk header, then IHDR width and height.
    for (
      let index = payloadStart;
      index < scanEnd && headerBase64.length < pngHeaderBase64Length;
      index += 1
    ) {
      const character = dataUrl[index] ?? '';

      if (character !== '' && !isAsciiWhitespace(character)) {
        headerBase64 += character;
      }
    }

    if (headerBase64.length < pngHeaderBase64Length) {
      return undefined;
    }

    const header = atob(headerBase64);

    if (header.length < 24) {
      return undefined;
    }

    for (let index = 0; index < pngSignature.length; index += 1) {
      if (header.codePointAt(index) !== pngSignature[index]) {
        return undefined;
      }
    }

    const readUint32 = (offset: number): number => {
      let value = 0;

      for (let index = 0; index < 4; index += 1) {
        value = value * 256 + (header.codePointAt(offset + index) ?? 0);
      }

      return value;
    };

    return { height: readUint32(20), width: readUint32(16) };
  } catch {
    return undefined;
  }
};

// One global capture lock since captureVisibleTab grabs whichever tab is active in a window, so the activate/capture/restore window must not interleave (screenshots are rare; key per-window only if throughput matters).
const screenshotCaptureChain = createSerialAsyncChain();

const viewportScreenshotOf = (dataUrl: string): EvalTabResult => {
  if (!dataUrl.startsWith('data:image/png;base64,')) {
    return { error: 'Viewport screenshot API returned an invalid image.', ok: false };
  }
  const dimensions = getPngDimensions(dataUrl);

  return {
    ok: true,
    value: {
      dataUrl,
      devicePixelRatio: 1,
      height: dimensions?.height ?? 0,
      mediaType: 'image/png',
      width: dimensions?.width ?? 0,
    } satisfies ViewportScreenshot,
  };
};

export const getViewportScreenshotWithTabsApi = async ({
  tabId,
  tabsApi,
}: {
  readonly tabId: number;
  readonly tabsApi: BrowserTabsApi;
}): Promise<EvalTabResult> => {
  const captureTab = tabsApi.captureTab?.bind(tabsApi);

  // Firefox renders any tab on its own, so the user's foreground tab is never switched away (D9).
  if (captureTab !== undefined) {
    try {
      return viewportScreenshotOf(await captureTab(tabId, { format: 'png', scale: 1 }));
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'The tab could not be captured.',
        ok: false,
      };
    }
  }

  const captureVisibleTab = tabsApi.captureVisibleTab?.bind(tabsApi);
  const getTab = tabsApi.get?.bind(tabsApi);
  const updateTab = tabsApi.update?.bind(tabsApi);
  const queryTabs = tabsApi.query.bind(tabsApi);

  if (captureVisibleTab === undefined || getTab === undefined || updateTab === undefined) {
    return { error: 'Viewport screenshot API is unavailable.', ok: false };
  }

  return screenshotCaptureChain.enqueue(async () => {
    const { windowId } = await getTab(tabId);
    const activeTabQuery =
      windowId === undefined ? { active: true, currentWindow: true } : { active: true, windowId };
    const [previousActiveTab] = await queryTabs(activeTabQuery);
    const previousActiveTabId = getTabId(previousActiveTab);

    try {
      await updateTab(tabId, { active: true });
      const [activeTab] = await queryTabs(activeTabQuery);

      // A manual tab switch can land between activation and capture; refuse rather than capture and upload a different tab's contents.
      if (getTabId(activeTab) !== tabId) {
        return { error: 'The selected tab was not active at capture time.', ok: false };
      }

      return viewportScreenshotOf(await captureVisibleTab(windowId, { format: 'png' }));
    } finally {
      if (previousActiveTabId !== undefined && previousActiveTabId !== tabId) {
        try {
          await updateTab(previousActiveTabId, { active: true });
        } catch {
          // The previous tab may have closed; don't let restore mask the result.
        }
      }
    }
  });
};

const getEvalExpression = (code: string): string => `(async () => { ${code} })()`;
const getGuardedEvalExpression = (code: string, expectedOrigin: string): string =>
  `(async () => {
  const __expectedOrigin = ${JSON.stringify(expectedOrigin)};
  const __actualOrigin = typeof location === 'object' && location !== null ? location.origin : undefined;
  if (__actualOrigin !== __expectedOrigin) {
    throw new Error('Origin mismatch: expected ' + __expectedOrigin + ', got ' + String(__actualOrigin));
  }
  return await (async () => { ${code} })();
})()`;
const failedOriginVerification = (
  expectedOrigin: string,
  actualOrigin?: string
): EvalTabResult => ({
  error: `Origin mismatch: expected ${expectedOrigin}, got ${actualOrigin ?? 'unknown'}.`,
  ok: false,
});
const frameOriginOf = (frame: {
  readonly securityOrigin?: string | undefined;
  readonly url?: string | undefined;
}): string | undefined => toBrowserOrigin(frame.url) ?? toBrowserOrigin(frame.securityOrigin);
const verifyFrameOrigin = (
  frame: {
    readonly securityOrigin?: string | undefined;
    readonly url?: string | undefined;
  },
  expectedOrigin: string
): EvalTabResult | undefined => {
  const frameOrigin = frameOriginOf(frame);

  return frameOrigin === undefined || frameOrigin !== expectedOrigin
    ? failedOriginVerification(expectedOrigin, frameOrigin)
    : undefined;
};
const exceptionDetailsTextSchema = z.object({ text: z.string() });
const getExceptionMessage = (exceptionDetails: unknown): string => {
  const parsed = exceptionDetailsTextSchema.safeParse(exceptionDetails);

  return parsed.success && parsed.data.text.trim() !== ''
    ? `Page evaluation failed: ${parsed.data.text}`
    : 'Page evaluation failed.';
};
const injectionErrorStringSchema = z.string();
const injectionErrorMessageSchema = z.object({ message: z.string() });
const extractInjectionErrorText = (error: unknown): string | undefined => {
  const asString = injectionErrorStringSchema.safeParse(error);

  if (asString.success) {
    return asString.data.trim() === '' ? undefined : asString.data;
  }

  const asMessage = injectionErrorMessageSchema.safeParse(error);

  if (asMessage.success) {
    return asMessage.data.message.trim() === '' ? undefined : asMessage.data.message;
  }

  return undefined;
};
const evalStringValueSchema = z.string();
const toSerializableEvalResult = (
  value: unknown,
  { skipSerializabilityCheck = false }: { readonly skipSerializabilityCheck?: boolean } = {}
): EvalTabResult => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- the eval result arrives as an untyped page value; bigint cannot cross the JSON boundary.
  if (typeof value === 'bigint') {
    return { error: 'Eval result was not JSON-serializable.', ok: false };
  }

  // Primitives except bigint never throw from JSON.stringify; only objects can fail serialization.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- same untyped eval result: primitives skip the object serializability check.
  if (!skipSerializabilityCheck && typeof value === 'object' && value !== null) {
    try {
      JSON.stringify(value);
    } catch {
      return { error: 'Eval result was not JSON-serializable.', ok: false };
    }
  }

  const stringValue = evalStringValueSchema.safeParse(value);

  if (stringValue.success && stringValue.data.length > maxEvalStringLength) {
    return {
      ok: true,
      value: {
        originalLength: stringValue.data.length,
        truncated: true,
        type: 'string',
        value: stringValue.data.slice(0, maxEvalStringLength),
      },
    };
  }

  return { ok: true, value };
};

// oxlint-disable-next-line anti-slop/no-unknown-returns -- injected function; runs arbitrary model-authored code in the page and cannot import a schema to type its result.
const runInjectedEval = (code: string): unknown =>
  // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-call
  new Function(`return (async () => { ${code} })()`)();

type GuardedEvalEnvelope =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

const isGuardedEvalEnvelope = (value: unknown): value is GuardedEvalEnvelope =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- parse boundary for the page-side eval envelope's untyped response; there is no schema to hand it to.
  typeof value === 'object' &&
  value !== null &&
  'ok' in value &&
  ((value.ok === true && 'value' in value) ||
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- same boundary: the envelope's error text arrives as an untyped page-side value.
    (value.ok === false && 'error' in value && typeof value.error === 'string'));

/** Runs only in the isolated world: page script can replace `origin` in its own. */
const runGuardedEval = async (
  code: string,
  expectedOrigin: string
): Promise<GuardedEvalEnvelope> => {
  try {
    const pageLocation =
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- page-side function probing the page's document global; no narrower module type crosses the serialization boundary.
      typeof document === 'object' && document !== null ? document.location : undefined;
    // A local file's `location.origin` is `null`, and its grant names every file at once.
    const urlOrigin = pageLocation?.protocol === 'file:' ? 'file://' : pageLocation?.origin;
    // A child frame runs under its own origin, whatever its url spells: a srcdoc frame inherits its parent's and a sandboxed one has none. The tab's own document is granted by url.
    const documentOrigin = globalThis.window === globalThis.top ? urlOrigin : globalThis.origin;
    if (documentOrigin !== expectedOrigin) {
      return {
        error: `Origin mismatch: expected ${expectedOrigin}, got ${String(documentOrigin)}.`,
        ok: false,
      };
    }
    // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-call
    const value: unknown = await new Function(`return (async () => { ${code} })()`)();
    return { ok: true, value };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ok: false };
  }
};

const CHILD_FRAME_EVAL_UNAVAILABLE_ERROR =
  'this browser cannot run page code in a child frame safely. Firefox 153 or newer can.';

/**
 * Runs in the page's own world, where page script can replace every global but
 * `document` and its `location`. So a document is named by the browser's own id
 * for it (an empty `urlOrigin`), or, for the tab's own document, by its url.
 */
const runPageWorldEval = async (code: string, urlOrigin: string): Promise<GuardedEvalEnvelope> => {
  try {
    const { origin, protocol } = document.location;
    const actualOrigin = protocol === 'file:' ? 'file://' : origin;
    if (urlOrigin !== '' && actualOrigin !== urlOrigin) {
      return {
        error: `Origin mismatch: expected ${urlOrigin}, got ${actualOrigin}.`,
        ok: false,
      };
    }
    // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-call
    const value: unknown = await new Function(`return (async () => { ${code} })()`)();
    return { ok: true, value };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), ok: false };
  }
};

/* eslint-disable unicorn/consistent-function-scoping */
// eslint-disable-next-line max-params -- the injected function is serialized into the page, so every input must arrive as a positional string argument.
const runInjectedWebMcpDiscover = async (): Promise<WebMcpDiscoveryPayload> => {
  const { origin } = document.location;
  const { modelContext } = document as Document & {
    modelContext?: {
      getTools?: () => Promise<unknown[]>;
    };
  };
  const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
  const isToolRecord = (value: unknown): value is Record<string, unknown> =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- injected function reading an arbitrary third-party WebMCP tool object; cannot import a schema to parse it.
    typeof value === 'object' && value !== null;
  const isString = (value: unknown): value is string =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- injected function reading arbitrary third-party WebMCP tool fields; cannot import a schema to parse them.
    typeof value === 'string';
  const asString = (value: unknown): string => (isString(value) ? value : '');

  if (modelContext === undefined || modelContext.getTools === undefined) {
    return { origin, tools: [] };
  }

  const tools = await modelContext.getTools();
  if (!isArray(tools)) {
    return { origin, tools: [] };
  }

  const descriptors: WebMcpToolDescriptor[] = [];
  for (const tool of tools) {
    const record = isToolRecord(tool) ? tool : {};
    descriptors.push({
      description: asString(record['description']),
      inputSchema: record['inputSchema'],
      name: asString(record['name']),
      origin: asString(record['origin']),
      title: asString(record['title']),
    });
  }

  return { origin, tools: descriptors };
};

const runInjectedWebMcpExecute = async (
  toolNameText: string,
  argumentsText: string,
  definitionSignatureText: string
): Promise<WebMcpExecuteEnvelope> => {
  const { modelContext } = document as Document & {
    modelContext?: {
      getTools?: () => Promise<unknown[]>;
      // oxlint-disable-next-line anti-slop/no-unknown-returns -- injected function; the third-party tool result shape is arbitrary and cannot be parsed without importing a schema.
      executeTool?: (tool: unknown, args: unknown) => Promise<unknown>;
    };
  };
  const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
  const isToolRecord = (value: unknown): value is Record<string, unknown> =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- injected function reading an arbitrary third-party WebMCP tool object; cannot import a schema to parse it.
    typeof value === 'object' && value !== null;
  const isString = (value: unknown): value is string =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- injected function reading arbitrary third-party WebMCP tool fields; cannot import a schema to parse them.
    typeof value === 'string';
  const asString = (value: unknown): string => (isString(value) ? value : '');
  const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- injected function distinguishing a plain-object schema from a primitive/array in arbitrary third-party tool data; cannot import a schema to parse it.
    typeof value === 'object' && value !== null && !Array.isArray(value);
  /*
   * JSON key order is not part of a tool definition, and it changes when the
   * tool travels through extension messaging, so sort keys before comparing.
   */
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- recursive canonicalizer over arbitrary third-party tool data: it mirrors an unknown input, so no narrower named type can describe the output.
  const canonicalize = (value: unknown): unknown => {
    if (isArray(value)) {
      return value.map(entry => canonicalize(entry));
    }

    if (!isPlainObject(value)) {
      return value;
    }

    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => (left < right ? -1 : Number(left > right)))
        .map(([key, entry]) => [key, canonicalize(entry)])
    );
  };

  try {
    if (
      modelContext === undefined ||
      modelContext.getTools === undefined ||
      modelContext.executeTool === undefined
    ) {
      throw new Error('WebMCP is not available in this document.');
    }

    const tools = await modelContext.getTools();
    if (!isArray(tools)) {
      throw new TypeError('WebMCP returned no tools.');
    }

    let tool: unknown = undefined;
    for (const candidate of tools) {
      const record = isToolRecord(candidate) ? candidate : {};
      if (record['name'] === toolNameText) {
        tool = candidate;
        break;
      }
    }

    if (tool === undefined) {
      return {
        code: 'tool-unavailable',
        error: `WebMCP tool "${toolNameText}" is not available.`,
        ok: false,
      };
    }

    // Rebuild the definition signature identically to web-mcp-tools.ts and reject a changed registration as a stale tool.
    const record = isToolRecord(tool) ? tool : {};
    const name = asString(record['name']);
    const title = asString(record['title']);
    const description = asString(record['description']);
    const origin = asString(record['origin']);
    let schema = record['inputSchema'];
    if (isString(schema)) {
      try {
        schema = JSON.parse(schema) as unknown;
      } catch {
        schema = undefined;
      }
    }
    const normalizedSchema = isPlainObject(schema) ? schema : undefined;
    const definitionSignature = JSON.stringify(
      canonicalize([name, title, description, origin, normalizedSchema])
    );

    if (definitionSignature !== definitionSignatureText) {
      return {
        code: 'tool-changed',
        error: `WebMCP tool "${toolNameText}" changed; refresh the page tools.`,
        ok: false,
      };
    }

    // `executeTool` takes the tool arguments as an object. Chromium 145
    // Accepted a JSON string there; Chromium 158 rejects it with `parameter 2
    // Is not of type 'object'`. Parse inline because only the function source
    // Reaches the MAIN world, so a module-scope helper would be undefined.
    // JSON.parse can yield a non-object (null, array, number): wrap such a
    // Result as { value: parsed } so the browser receives an object. A
    // Non-JSON string body passes through verbatim.
    let args: unknown = argumentsText;
    try {
      const parsed: unknown = JSON.parse(argumentsText);
      args = isPlainObject(parsed) ? parsed : { value: parsed };
    } catch {
      // Non-JSON arguments text stays verbatim.
    }
    try {
      return { ok: true, value: await modelContext.executeTool(tool, args) };
    } catch (error) {
      // A tool that already ran may throw any text, including a retryable pre-execution message: return no code so callers never retry it.
      return {
        error: error instanceof Error ? error.message : 'The page failed to run the WebMCP tool.',
        ok: false,
      };
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'The page failed to run the WebMCP tool.',
      ok: false,
    };
  }
};
/* eslint-enable unicorn/consistent-function-scoping */

const withTimeout = async <Result>(
  promise: Promise<Result>,
  timeoutMs: number
): Promise<Result> => {
  let timeout: ReturnType<typeof setTimeout> | undefined = undefined;

  try {
    return await Promise.race([
      promise,
      // eslint-disable-next-line promise/avoid-new
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Page evaluation timed out.'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
};

export interface TabEvalSend {
  readonly send: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined>;
}

export type TabEvalWorld = 'ISOLATED' | 'MAIN';

/**
 * The top-level isolated world one tab uses for workflow evaluations. CDP
 * isolated worlds live until their document navigates, so callers keep this
 * per document and clear `executionContextId` on navigation or detach instead
 * of creating a new world (and renderer context) on every evaluation.
 */
export interface TabIsolatedWorldCache {
  executionContextId: number | undefined;
}

/**
 * Runs model-authored code in the tab through the tab's one attachment. The
 * browser-tool session owns attach/detach, so this never attaches or detaches:
 * a workflow eval cannot break a live tool session's refs or listeners.
 */
export const evaluateTabCode = async ({
  code,
  expectedOrigin,
  isolatedWorld,
  send,
  timeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
  world = 'ISOLATED',
}: TabEvalSend & {
  readonly code: string;
  readonly expectedOrigin?: string;
  readonly isolatedWorld?: TabIsolatedWorldCache;
  readonly timeoutMs?: number;
  readonly world?: TabEvalWorld;
}): Promise<EvalTabResult> => {
  try {
    const normalizedExpectedOrigin =
      expectedOrigin === undefined ? undefined : toBrowserOrigin(expectedOrigin);

    if (expectedOrigin !== undefined && normalizedExpectedOrigin === undefined) {
      return failedOriginVerification(expectedOrigin);
    }

    let contextId: number | undefined = undefined;
    const needsIsolatedWorld =
      world === 'ISOLATED' && isolatedWorld?.executionContextId === undefined;

    if (normalizedExpectedOrigin !== undefined || needsIsolatedWorld) {
      const frameTree = chromeFrameTreeSchema.safeParse(await send('Page.getFrameTree'));

      if (!frameTree.success) {
        return {
          error: 'Debugger returned an invalid frame tree for page evaluation.',
          ok: false,
        };
      }

      if (normalizedExpectedOrigin !== undefined) {
        const originFailure = verifyFrameOrigin(
          frameTree.data.frameTree.frame,
          normalizedExpectedOrigin
        );

        if (originFailure !== undefined) {
          return originFailure;
        }
      }

      if (needsIsolatedWorld) {
        const createdWorld = chromeIsolatedWorldSchema.safeParse(
          await send('Page.createIsolatedWorld', {
            frameId: frameTree.data.frameTree.frame.id,
            grantUniveralAccess: false,
            worldName: 'kilo-page-eval',
          })
        );

        if (!createdWorld.success) {
          return { error: 'Failed to create an isolated world for page evaluation.', ok: false };
        }

        contextId = createdWorld.data.executionContextId;

        if (isolatedWorld !== undefined) {
          isolatedWorld.executionContextId = contextId;
        }
      }
    }

    if (contextId === undefined && world === 'ISOLATED') {
      contextId = isolatedWorld?.executionContextId;
    }

    const response = await send('Runtime.evaluate', {
      awaitPromise: true,
      ...(contextId === undefined ? {} : { contextId }),
      expression:
        normalizedExpectedOrigin === undefined
          ? getEvalExpression(code)
          : getGuardedEvalExpression(code, normalizedExpectedOrigin),
      returnByValue: true,
      timeout: timeoutMs,
    });

    const parsed = chromeEvalResponseSchema.safeParse(response);

    if (!parsed.success) {
      return { error: 'Debugger returned an invalid eval response.', ok: false };
    }

    const { exceptionDetails, result } = parsed.data;

    if (exceptionDetails !== undefined) {
      return { error: getExceptionMessage(exceptionDetails), ok: false };
    }

    if (result === undefined) {
      return { error: 'Debugger returned an invalid eval result.', ok: false };
    }

    const normalizedResult = Object.hasOwn(result, 'value')
      ? toSerializableEvalResult(result.value, { skipSerializabilityCheck: true })
      : ({ ok: true } satisfies EvalTabResult);

    return normalizedResult.ok && result.description !== undefined
      ? { ...normalizedResult, description: result.description }
      : normalizedResult;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Page evaluation failed.',
      ok: false,
    };
  }
};

export const evalInTabWithScripting = async ({
  code,
  expectedOrigin,
  frameId,
  scriptingApi,
  skipSerializabilityCheck = false,
  tabId,
  timeoutMs = DEFAULT_EVAL_TIMEOUT_MS,
  world = 'ISOLATED',
}: {
  readonly code: string;
  readonly expectedOrigin?: string;
  /** One frame of the tab; absent runs in the top-level document. */
  readonly frameId?: number;
  readonly scriptingApi: BrowserScriptingApi;
  /**
   * Skips the JSON.stringify round-trip for already JSON-compatible
   * extension-authored page script results. Defaults to checking.
   */
  readonly skipSerializabilityCheck?: boolean;
  readonly tabId: number;
  readonly timeoutMs?: number;
  readonly world?: TabEvalWorld;
}): Promise<EvalTabResult> => {
  try {
    const normalizedExpectedOrigin =
      expectedOrigin === undefined ? undefined : toBrowserOrigin(expectedOrigin);

    if (expectedOrigin !== undefined && normalizedExpectedOrigin === undefined) {
      return failedOriginVerification(expectedOrigin);
    }

    /*
     * Soft timeout only. withTimeout rejects this promise, but a runaway model-authored snippet
     * keeps running in the page's world after we report a timeout — scripting has no
     * cancellation primitive. The Chrome/CDP path passes a real timeout to Runtime.evaluate; this
     * one can't. Revisit if scripting ever gains enforced cancellation.
     */
    const target = frameId === undefined ? { tabId } : { frameIds: [frameId], tabId };
    const runGuarded = async (origin: string): Promise<BrowserScriptingInjectionResult[]> => {
      if (world === 'ISOLATED') {
        return scriptingApi.executeScript({
          args: [code, origin],
          func: runGuardedEval,
          target,
          world,
        });
      }

      const checked = await scriptingApi.executeScript({
        args: ['return true;', origin],
        func: runGuardedEval,
        target,
        world: 'ISOLATED',
      });
      const envelope = checked[0]?.result;
      const documentId = checked[0]?.documentId;

      // A failed check is the answer: the page's world runs nothing.
      if (!isGuardedEvalEnvelope(envelope) || !envelope.ok) {
        return checked;
      }

      if (documentId !== undefined) {
        // The browser refuses the id once another document replaced the checked one.
        return scriptingApi.executeScript({
          args: [code, ''],
          func: runPageWorldEval,
          target: { documentIds: [documentId], tabId },
          world,
        });
      }

      // Firefox before 153 names no document. The url still proves the tab's own one, but not a child frame's.
      return frameId === undefined || frameId === 0
        ? scriptingApi.executeScript({
            args: [code, origin],
            func: runPageWorldEval,
            target,
            world,
          })
        : [{ error: CHILD_FRAME_EVAL_UNAVAILABLE_ERROR }];
    };
    const [response] = await withTimeout(
      normalizedExpectedOrigin === undefined
        ? Promise.resolve(
            scriptingApi.executeScript({
              args: [code],
              func: runInjectedEval,
              target,
              world,
            })
          )
        : runGuarded(normalizedExpectedOrigin),
      timeoutMs
    );

    if (response?.error !== undefined) {
      const detail = extractInjectionErrorText(response.error);

      return {
        error:
          detail === undefined ? 'Page evaluation failed.' : `Page evaluation failed: ${detail}`,
        ok: false,
      };
    }

    if (normalizedExpectedOrigin !== undefined) {
      const envelope = response?.result;

      if (!isGuardedEvalEnvelope(envelope)) {
        return {
          error: 'Page evaluation failed: the page returned no result.',
          ok: false,
        };
      }

      if (!envelope.ok) {
        return { error: `Page evaluation failed: ${envelope.error}`, ok: false };
      }

      return toSerializableEvalResult(envelope.value, { skipSerializabilityCheck });
    }

    return toSerializableEvalResult(response?.result, { skipSerializabilityCheck });
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Page evaluation failed.',
      ok: false,
    };
  }
};

/*
 * A missing or malformed envelope means the injected function never reported
 * back (Chrome nulls a thrown injected result), so callers must not read it as
 * a successful call.
 */
const isWebMcpExecuteErrorCode = (value: unknown): value is WebMcpExecuteErrorCode =>
  value === 'tool-unavailable' || value === 'tool-changed';

const isWebMcpExecuteEnvelope = (value: unknown): value is WebMcpExecuteEnvelope =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this guard is the parse boundary for the injected function's untrusted response; there is no schema to hand it to.
  typeof value === 'object' &&
  value !== null &&
  'ok' in value &&
  ((value.ok === true && 'value' in value) ||
    (value.ok === false &&
      'error' in value &&
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- same boundary: the envelope's error text arrives as an untyped injected value.
      typeof value.error === 'string' &&
      (!('code' in value) || value.code === undefined || isWebMcpExecuteErrorCode(value.code))));

const readTabOrigin = async (
  tabsApi: BrowserTabsApi | undefined,
  tabId: number
): Promise<string | undefined> => {
  const getTab = tabsApi?.get?.bind(tabsApi);

  if (getTab === undefined) {
    return undefined;
  }

  try {
    const tab = await getTab(tabId);
    return toBrowserOrigin(tab?.url);
  } catch {
    return undefined;
  }
};

export type WebMcpDiscoveryTabResult =
  | { readonly ok: true; readonly value: WebMcpDiscoveryResult }
  | { readonly error: string; readonly ok: false };

/** The page-side executor reports these two failures before calling the tool. */
export const webMcpToolUnavailableError = (toolName: string): string =>
  `WebMCP tool "${toolName}" is not available.`;

export const webMcpToolChangedError = (toolName: string): string =>
  `WebMCP tool "${toolName}" changed; refresh the page tools.`;

/** True only for the pre-execution failures a stale discovery can safely recover from. */
export const isRetryableWebMcpToolError = (
  result: EvalTabResult | { readonly code?: WebMcpExecuteErrorCode | undefined }
): boolean =>
  'code' in result && (result.code === 'tool-unavailable' || result.code === 'tool-changed');

export const discoverWebMcpToolsInTab = async ({
  scriptingApi,
  tabId,
  tabsApi,
}: {
  readonly scriptingApi: BrowserScriptingApi;
  readonly tabId: number;
  readonly tabsApi?: BrowserTabsApi | undefined;
}): Promise<WebMcpDiscoveryTabResult> => {
  try {
    const [response] = await withTimeout(
      Promise.resolve(
        scriptingApi.executeScript({
          args: [],
          func: runInjectedWebMcpDiscover,
          target: { tabId },
          world: 'MAIN',
        })
      ),
      DEFAULT_EVAL_TIMEOUT_MS
    );

    if (response?.error !== undefined) {
      const detail = extractInjectionErrorText(response.error);

      return {
        error:
          detail === undefined
            ? 'Failed to discover WebMCP tools.'
            : `Failed to discover WebMCP tools: ${detail}`,
        ok: false,
      };
    }

    const rawResult = response?.result;
    const payload = webMcpDiscoveryPayloadSchema.safeParse(rawResult);
    const documentOrigin = payload.success ? toBrowserOrigin(payload.data.origin) : undefined;
    const tabUrlOrigin = await readTabOrigin(tabsApi, tabId);
    const tabOrigin =
      documentOrigin === undefined || documentOrigin !== tabUrlOrigin ? undefined : documentOrigin;
    const documentId = response?.documentId ?? '';
    const rawTools = payload.success ? payload.data.tools : rawResult;
    const parsedTools = webMcpToolDescriptorsSchema.safeParse(rawTools);

    if (Array.isArray(rawTools) && !parsedTools.success) {
      return { error: 'WebMCP discovery returned an invalid result.', ok: false };
    }

    const tools = parsedTools.success ? parsedTools.data : [];

    // The browser must report the target document; without it the tools cannot be bound to a page.
    if (documentId === '') {
      return {
        ok: true,
        value: {
          documentId: '',
          ...(tabOrigin === undefined ? {} : { tabOrigin }),
          tools: [],
        } satisfies WebMcpDiscoveryResult,
      };
    }

    return {
      ok: true,
      value: {
        documentId,
        ...(tabOrigin === undefined ? {} : { tabOrigin }),
        tools,
      } satisfies WebMcpDiscoveryResult,
    };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'Failed to discover WebMCP tools.',
      ok: false,
    };
  }
};

export const executeWebMcpToolInTab = async ({
  arguments: argumentsText,
  definitionSignature,
  documentId,
  scriptingApi,
  tabId,
  toolName,
}: {
  readonly arguments: string;
  readonly definitionSignature: string;
  readonly documentId: string;
  readonly scriptingApi: BrowserScriptingApi;
  readonly tabId: number;
  readonly toolName: string;
}): Promise<EvalTabResult> => {
  try {
    const [response] = await withTimeout(
      Promise.resolve(
        scriptingApi.executeScript({
          args: [toolName, argumentsText, definitionSignature],
          func: runInjectedWebMcpExecute,
          target: { documentIds: [documentId], tabId },
          world: 'MAIN',
        })
      ),
      DEFAULT_EVAL_TIMEOUT_MS
    );

    if (response?.error !== undefined) {
      const detail = extractInjectionErrorText(response.error);

      return {
        error:
          detail === undefined
            ? 'WebMCP tool execution failed.'
            : `WebMCP tool execution failed: ${detail}`,
        ok: false,
      };
    }

    const envelope = response?.result;

    if (!isWebMcpExecuteEnvelope(envelope)) {
      return {
        error: 'WebMCP tool execution failed: the page returned no result.',
        ok: false,
      };
    }

    return envelope.ok
      ? { ok: true, value: envelope.value }
      : {
          ...(envelope.code === undefined ? {} : { code: envelope.code }),
          error: envelope.error,
          ok: false,
        };
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : 'WebMCP tool execution failed.',
      ok: false,
    };
  }
};

export const isTabDebuggerRequest = (value: unknown): value is TabDebuggerRequest =>
  tabDebuggerRequestSchema.safeParse(value).success;

export const isTabDebuggerResponse = (value: unknown): value is TabDebuggerResponse =>
  tabDebuggerResponseSchema.safeParse(value).success;

type TabDebuggerSuccessResponse = Extract<TabDebuggerResponse, { readonly ok: true }>;
type TabDebuggerResponseOfType<Type extends TabDebuggerSuccessResponse['type']> = Extract<
  TabDebuggerSuccessResponse,
  { readonly type: Type }
>;

export type ParsedTabDebuggerResponse<Type extends TabDebuggerSuccessResponse['type']> =
  | { readonly ok: true; readonly response: TabDebuggerResponseOfType<Type> }
  | { readonly error: string; readonly ok: false };

const isTabDebuggerResponseOfType = <Type extends TabDebuggerSuccessResponse['type']>(
  response: TabDebuggerSuccessResponse,
  expectedType: Type
): response is TabDebuggerResponseOfType<Type> => response.type === expectedType;

export const parseTabDebuggerResponse = <Type extends TabDebuggerSuccessResponse['type']>(
  value: unknown,
  expectedType: Type
): ParsedTabDebuggerResponse<Type> => {
  if (!isTabDebuggerResponse(value)) {
    return { error: 'Extension background returned an invalid response.', ok: false };
  }

  if (!value.ok) {
    return { error: value.error, ok: false };
  }

  if (!isTabDebuggerResponseOfType(value, expectedType)) {
    return { error: 'Extension background returned the wrong response.', ok: false };
  }

  return { ok: true, response: value };
};
