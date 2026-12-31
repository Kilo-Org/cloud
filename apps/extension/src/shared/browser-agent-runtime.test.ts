/* eslint-disable vitest/no-conditional-in-test -- the fake CDP and tabs API answer per method and per tab id */
/* eslint-disable import/max-dependencies, max-lines, require-await, vitest/max-expects -- the suite drives one fake CDP session and one fake tab-group API through every agent tool path, whose fakes are async by contract. */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createBrowserTabGroupController } from './browser-tab-groups';
import type {
  BrowserTabGroupController,
  BrowserTabGroupPersistence,
  PersistedTabGroupSession,
} from './browser-tab-groups';
import { createTabLeaseRegistry } from './browser-tab-leases';
import type { TabLeaseRegistry } from './browser-tab-leases';
import {
  createBrowserRuntime,
  createReleasedInterceptorTabs,
  createSessionAbortRegistry,
  createSessionIncarnationRegistry,
} from './browser-runtime';
import type {
  BrowserDownloadItem,
  BrowserDownloadsApi,
  BrowserRuntime,
  BrowserRuntimeTimings,
  BrowserToolRunOutcome,
} from './browser-runtime';
import {
  AGENT_TAB_OUTSIDE_GROUP_ERROR,
  DOWNLOAD_BLOCKED_BY_BROWSER_ERROR,
  DOWNLOAD_STEP_TAB_GONE_ERROR,
  hashBrowserToolArguments,
  hashStepTokenArguments,
  NEEDS_PERMISSION_ERROR,
  ORIGIN_CHANGED_ERROR,
  SENSITIVE_REASON,
} from './browser-agent-checks';
import type { BrowserGrant } from './browser-agent-checks';
import { createRuntimeBrowserBridge } from './local-agents/browser-bridge';
import { LOCAL_AGENT_ERROR_CODES } from './local-agents/jsonrpc';
import { INTERCEPT_IDLE_DISARM_MS } from './browser-download-intercept';
import {
  INTERCEPT_POLL_MS,
  INTERCEPT_START_GRACE_MS,
  INTERCEPT_WAIT_MS,
} from './browser-download-intercept-wait';
import {
  createStorageSessionResponseInterceptPersistence,
  RESPONSE_INTERCEPT_STATE_KEY,
} from './browser-download-intercept-state';
import type { ResponseInterceptPersistence } from './browser-download-intercept-state';
import { createDownloadHold } from './browser-download-hold';
import type {
  ApprovalNeed,
  DownloadHold,
  DownloadHoldNavigation,
  DownloadHoldReport,
  DownloadHoldTimings,
  SettleWindow,
  TrackedDownload,
} from './browser-download-hold';
import { TAB_BUSY_ERROR, TAB_TAKEN_ERROR } from './browser-caller';
import type { BrowserCaller } from './browser-caller';
import type {
  BrowserTabInfo,
  BrowserTabsApi,
  ChromeDebuggerApi,
  ChromeDebuggerEventListener,
  EvalTabResult,
} from './tab-debugger';

const TAB_ID = 7;
const MAIN_ORIGIN = 'https://app.example.com';
const FRAME_ORIGIN = 'https://pay.example.com';

/**
 * Real-timer tests cannot spend the production windows waiting; short ones keep every ordering.
 * Fake-timer tests advance the production windows themselves, so they resolve to the defaults.
 */
const SHORT_RUNTIME_TIMINGS: BrowserRuntimeTimings = {
  actionRendererSettleMs: 5,
  announceGraceMs: 10,
  announcePollMs: 2,
  announcePolls: 10,
  attributionWaitMs: 10,
  bodySniffMs: 1000,
  guardLingerMs: 30,
  holdSettleMs: 100,
  interceptIdleDisarmMs: 200,
  interceptPollMs: 2,
  interceptStartGraceMs: 3,
  interceptWaitMs: 40,
  itemWaitMs: 100,
  keptDownloadPollMs: 2,
  keptDownloadPolls: 4,
  navigateDownloadPollMs: 1,
  navigateDownloadPolls: 3,
  observePollMs: 2,
  observePolls: 5,
  settlePollMs: 5,
  settlePolls: 4,
  startGraceMs: 3,
};

const SHORT_HOLD_TIMINGS: DownloadHoldTimings = {
  announcementTtlMs: 100,
  attributionWaitMs: 10,
  holdPollMs: 2,
  settleQuietMs: 10,
  tripwireMs: 20,
};

/** A test's delayed download lands well inside the shortened hold window while its timer stays real. */
const DELAYED_DOWNLOAD_MS = 10;

const REAL_SET_TIMEOUT = globalThis.setTimeout;

const whenRealTimers =
  <Timings extends object>(overrides: Timings): (() => Timings | undefined) =>
  () =>
    globalThis.setTimeout === REAL_SET_TIMEOUT ? overrides : undefined;

/** Polls faster than Vitest's 50 ms default so the test adds no wall time the runtime did not. */
const fastWaitFor = <Result>(
  callback: () => Result | Promise<Result>,
  options: { readonly interval?: number; readonly timeout?: number } = {}
): Promise<Result> => vi.waitFor(callback, { interval: 5, ...options });

const agent = (sessionHandle = 'session-1'): BrowserCaller => ({
  controllerId: 'controller-1',
  kind: 'agent',
  sessionHandle,
});

/** The side panel: a caller with no model to report a download to. */
const panel = (): BrowserCaller => ({
  conversationId: 'conversation-1',
  kind: 'panel',
  panelId: 'panel-1',
});

type CdpHandler = (
  params: Record<string, unknown> | undefined,
  /** The tab the command was sent to: a deferred answer can be scoped to the tab a call drives. */
  target?: { readonly tabId: number }
) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;

type AgentResult = Extract<EvalTabResult, { readonly ok: true }>;

/**
 * Asserts the call produced a tool result and hands back the narrowed result, so
 * the test body never has to branch on the outcome's kind.
 */
const expectResult = (
  outcome: BrowserToolRunOutcome,
  message = 'expected a tool result'
): { readonly result: AgentResult; readonly withheldFrames: readonly string[] | undefined } => {
  if (outcome.kind !== 'result' || !outcome.result.ok) {
    throw new Error(message);
  }

  return { result: outcome.result, withheldFrames: outcome.withheldFrames };
};

/** The step token a refused sensitive call returns, so the retry can carry it. */
const expectStepToken = (outcome: BrowserToolRunOutcome): string => {
  if (outcome.kind !== 'needs_permission' || outcome.stepToken === undefined) {
    throw new Error('expected a step token');
  }

  return outcome.stepToken;
};

/** The result a navigate call reports alongside its `origin_changed` kind. */
const originChangedResultOf = (outcome: BrowserToolRunOutcome): EvalTabResult | undefined =>
  outcome.kind === 'origin_changed' ? outcome.result : undefined;

interface FakeCdp {
  /** Tabs this fake is attached to, so events reach listeners only while attached, as in Chrome. */
  readonly attachedTabs: () => readonly number[];
  /** Records the ordered CDP method names. */
  readonly commands: () => readonly string[];
  /** Tabs this fake detached from, in order. */
  readonly detachedTabs: () => readonly number[];
  /** Every command with the tab it went to, its params and the url it named, in dispatch order. */
  readonly sent: () => readonly {
    readonly method: string;
    readonly params: Record<string, unknown> | undefined;
    readonly tabId: number;
    readonly url: string | undefined;
  }[];
  readonly downloadsDenied: () => number;
  readonly downloadsRestored: () => number;
  readonly emit: (method: string, params: Record<string, unknown>) => void;
  /** Simulates the browser detaching the debugger from a tab (DevTools, close, another consumer). */
  readonly emitDetach: (tabId: number, reason?: string) => void;
  /** One event from a child (out-of-process frame) session, the way chrome.debugger reports it. */
  readonly emitFrom: (method: string, params: Record<string, unknown>, sessionId: string) => void;
  /** One event on a named tab, for a call that drives a tab the call itself opened. */
  readonly emitOn: (tabId: number, method: string, params: Record<string, unknown>) => void;
  readonly setHandlers: (handlers: Record<string, CdpHandler>) => void;
  readonly setFrameUrl: (url: string) => void;
  readonly setProbe: (probe: Record<string, unknown>) => void;
  readonly api: ChromeDebuggerApi;
}

const MAIN_TREE = {
  nodes: [
    { backendDOMNodeId: 1, childIds: ['2', '4'], nodeId: '1', role: { value: 'RootWebArea' } },
    { backendDOMNodeId: 2, name: { value: 'Pay now' }, nodeId: '2', role: { value: 'button' } },
    { backendDOMNodeId: 20, childIds: ['5'], nodeId: '4', role: { value: 'Iframe' } },
    {
      backendDOMNodeId: 21,
      name: { value: 'leaked frame text' },
      nodeId: '5',
      role: { value: 'StaticText' },
    },
  ],
};

const FRAME_TREE = {
  nodes: [
    { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
    {
      backendDOMNodeId: 31,
      name: { value: 'card marker-42' },
      nodeId: '2',
      role: { value: 'StaticText' },
    },
  ],
};

const frameTreePayload = (mainUrl: string): Record<string, unknown> => ({
  frameTree: {
    childFrames: [
      {
        frame: {
          id: 'f1',
          parentId: 'main',
          securityOrigin: FRAME_ORIGIN,
          url: `${FRAME_ORIGIN}/widget`,
        },
      },
    ],
    frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: mainUrl },
  },
});

const createFakeCdp = (): FakeCdp => {
  const attachedTabs = new Set<number>();
  const commands: string[] = [];
  const detachedTabs: number[] = [];
  /** Every command with the tab it went to, its params and the url it named, so a test can tell one tab's call from another's. */
  const sent: {
    method: string;
    params: Record<string, unknown> | undefined;
    tabId: number;
    url: string | undefined;
  }[] = [];
  const eventListeners: ChromeDebuggerEventListener[] = [];
  const detachListeners: Parameters<ChromeDebuggerApi['onDetach']['addListener']>[0][] = [];
  let denied = 0;
  let restored = 0;
  let mainUrl = `${MAIN_ORIGIN}/dashboard`;
  let probe: Record<string, unknown> = { fields: [], paymentFormSubmit: false };
  let emitDownloadOnClick = false;
  const handlers: Record<string, CdpHandler> = {};

  /** The fake's own answer for a method no test handler claims. */
  const answerDefault = (
    method: string,
    params: Record<string, unknown> | undefined
  ): Record<string, unknown> => {
    switch (method) {
      case 'Accessibility.getFullAXTree': {
        const { frameId } = params ?? {};

        return frameId === undefined || frameId === 'main' ? MAIN_TREE : FRAME_TREE;
      }
      case 'DOM.getDocument': {
        return { root: { nodeId: 1 } };
      }
      case 'DOM.querySelectorAll': {
        return { nodeIds: [5] };
      }
      case 'DOM.resolveNode': {
        return { object: { objectId: 'obj-5' } };
      }
      case 'DOM.getBoxModel': {
        return { model: { content: [10, 10, 110, 10, 110, 60, 10, 60], height: 50, width: 100 } };
      }
      case 'DOM.describeNode': {
        return { node: { frameId: 'main' } };
      }
      case 'DOM.getContentQuads': {
        return { quads: [[10, 10, 110, 10, 110, 60, 10, 60]] };
      }
      case 'DOM.getFrameOwner': {
        return { backendNodeId: 20 };
      }
      case 'Page.captureScreenshot': {
        return { data: 'aGVsbG8=' };
      }
      case 'Page.createIsolatedWorld': {
        return { executionContextId: 3 };
      }
      case 'Page.getFrameTree': {
        return frameTreePayload(mainUrl);
      }
      case 'Page.getLayoutMetrics': {
        return {
          cssLayoutViewport: { clientWidth: 800 },
          cssVisualViewport: { pageX: 0, pageY: 0 },
          layoutViewport: { clientWidth: 800 },
        };
      }
      case 'Page.navigate': {
        return { frameId: 'main' };
      }
      case 'Page.setDownloadBehavior': {
        if ((params ?? {})['behavior'] === 'deny') {
          denied += 1;
        } else {
          restored += 1;
        }

        return {};
      }
      case 'Runtime.callFunctionOn': {
        const declaration = (params ?? {})['functionDeclaration'];

        // `browser_type` focuses and selects the field before it inserts the text.
        if (typeof declaration === 'string' && declaration.includes("status: 'ready'")) {
          return { result: { value: { status: 'ready' } } };
        }

        return { result: { value: JSON.stringify(probe) } };
      }
      case 'Runtime.evaluate': {
        const requested = (params ?? {})['expression'];
        const expression = typeof requested === 'string' ? requested : '';

        if (expression.includes('visibilityState')) {
          return { result: { value: 'visible' } };
        }

        if (expression.includes('readyState')) {
          return { result: { value: 'complete' } };
        }

        if (expression.includes('document.title')) {
          return { result: { value: { title: 'Example', url: mainUrl } } };
        }

        if (expression.includes('HIDDEN') || expression.includes('values')) {
          return { result: { value: JSON.stringify({ hidden: [], values: [] }) } };
        }

        if (expression.includes('activeElement')) {
          return { result: { value: JSON.stringify(probe) } };
        }

        // The script tools' page probe: this page holds no protected field.
        if (expression.includes('present')) {
          return { result: { value: JSON.stringify({ present: false }) } };
        }

        return { result: { value: 1 } };
      }
      default: {
        return {};
      }
    }
  };

  /**
   * A test handler answers first; one that answers `undefined` declines, so the call falls through to the fake's own
   * answer for that method and a handler can claim only the commands it is about.
   */
  const sendMailbox = async (
    method: string,
    params: Record<string, unknown> | undefined,
    target?: { readonly tabId: number }
  ): Promise<Record<string, unknown>> => {
    const handler = handlers[method];

    if (handler !== undefined) {
      const answered = await handler(params, target);

      if (answered !== undefined) {
        return answered;
      }
    }

    return answerDefault(method, params);
  };

  const api: ChromeDebuggerApi = {
    attach: async target => {
      attachedTabs.add(target.tabId);
    },
    detach: async target => {
      attachedTabs.delete(target.tabId);
      detachedTabs.push(target.tabId);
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
    sendCommand: async (target, method, params) => {
      commands.push(method);
      sent.push({
        method,
        params,
        tabId: target.tabId,
        url: typeof params?.['url'] === 'string' ? params['url'] : undefined,
      });

      if (method === 'Input.dispatchMouseEvent' && emitDownloadOnClick) {
        emitDownloadOnClick = false;
        const guid = 'download-1';

        for (const listener of eventListeners) {
          listener({ tabId: target.tabId }, 'Browser.downloadWillBegin', {
            guid,
            suggestedFilename: 'invoice.pdf',
            url: `${MAIN_ORIGIN}/invoice.pdf`,
          });
        }
      }

      const answer = await sendMailbox(method, params, target);

      // A loaderId-less Page.navigate response is a same-document navigation; the browser names it with this event.
      if (
        method === 'Page.navigate' &&
        (typeof answer['errorText'] !== 'string' || answer['errorText'].trim() === '') &&
        (typeof answer['loaderId'] !== 'string' || answer['loaderId'] === '')
      ) {
        const frameId = typeof answer['frameId'] === 'string' ? answer['frameId'] : 'main';

        for (const listener of eventListeners) {
          listener({ tabId: target.tabId }, 'Page.navigatedWithinDocument', { frameId });
        }
      }

      return answer;
    },
  };

  return {
    api,
    attachedTabs: () => [...attachedTabs],
    commands: () => commands,
    detachedTabs: () => detachedTabs,
    downloadsDenied: () => denied,
    downloadsRestored: () => restored,
    emit: (method, params) => {
      for (const listener of eventListeners) {
        listener({ tabId: TAB_ID }, method, params);
      }
    },
    emitDetach: (tabId, reason = 'detached') => {
      attachedTabs.delete(tabId);

      for (const listener of detachListeners) {
        listener({ tabId }, reason);
      }
    },
    emitFrom: (method, params, sessionId) => {
      for (const listener of eventListeners) {
        listener({ sessionId, tabId: TAB_ID }, method, params);
      }
    },
    emitOn: (tabId, method, params) => {
      if (!attachedTabs.has(tabId)) {
        return;
      }

      for (const listener of eventListeners) {
        listener({ tabId }, method, params);
      }
    },
    sent: () => sent,
    setFrameUrl: url => {
      mainUrl = url;
    },
    setHandlers: next => {
      Object.assign(handlers, next);
    },
    setProbe: next => {
      probe = next;
    },
  };
};

const createTabsApi = (): BrowserTabsApi => {
  const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };

  return {
    get: async () => tab,
    query: async () => [tab],
  };
};

/** What the fake `chrome.downloads` hands a test: the API the runtime reads, and the records it left behind. */
interface FakeDownloads {
  readonly api: BrowserDownloadsApi;
  readonly cancelled: readonly number[];
  /** Records an item and tells the guard, as `chrome.downloads.onCreated` does. */
  readonly emit: (item: BrowserDownloadItem) => void;
  readonly erased: readonly { readonly id: number }[];
  /** How many `onCreated` listeners the guard has installed right now. */
  readonly live: () => number;
  /** Records an item without telling the guard: the browser creates one after the call's own command returned. */
  readonly record: (item: BrowserDownloadItem) => void;
  readonly removed: readonly number[];
  /** The history a `startedAfter` search answers with, which a test seeds itself. */
  readonly searched: BrowserDownloadItem[];
}

/** `chrome.downloads` as the runtime sees it: the single `onCreated` stream and the erase that deletes the file. */
const createFakeDownloads = (
  options: { readonly cancelRejects?: boolean; readonly removeRejects?: boolean } = {}
): FakeDownloads => {
  const listeners: ((item: BrowserDownloadItem) => void)[] = [];
  const cancelled: number[] = [];
  const erased: { readonly id: number }[] = [];
  const removed: number[] = [];
  const searched: BrowserDownloadItem[] = [];
  // One entry per item, as `chrome.downloads.search({ id })` reports it after the guard's cancel.
  const items = new Map<number, BrowserDownloadItem>();
  /** When the browser created each item, so a `startedAfter` search sees only that call's own window. */
  const recordedAt = new Map<number, number>();
  /** The items the browser itself created, in creation order; a url search answers the seeded history instead. */
  const created: BrowserDownloadItem[] = [];
  const api: BrowserDownloadsApi = {
    // Sorted keys: `cancel` first, as chrome.downloads declares them.
    cancel: async downloadId => {
      cancelled.push(downloadId);

      if (options.cancelRejects === true) {
        throw new Error('complete');
      }
    },
    erase: async query => {
      erased.push(query);
    },
    onCreated: {
      addListener: listener => {
        listeners.push(listener);
      },
      removeListener: listener => {
        const index = listeners.indexOf(listener);

        if (index !== -1) {
          listeners.splice(index, 1);
        }
      },
    },
    removeFile: async downloadId => {
      if (options.removeRejects === true) {
        throw new Error('cannot delete');
      }

      removed.push(downloadId);
    },
    search: async query => {
      if (query.id !== undefined) {
        const item = items.get(query.id);

        return item === undefined ? [] : [item];
      }

      const since = query.startedAfter;

      if (since !== undefined && typeof since !== 'string') {
        // Chrome validates `DownloadQuery.startedAfter` as an ISO-8601 string and rejects the whole search otherwise.
        throw new Error("Invalid value for argument 1. Property '.startedAfter': Expected string");
      }

      if (since !== undefined) {
        const sinceMs = Date.parse(since);
        // The items the browser created inside this call's window, plus whatever a test placed in the history itself.
        return [...searched, ...created.filter(item => (recordedAt.get(item.id) ?? 0) >= sinceMs)];
      }

      return searched;
    },
  };

  const record = (item: BrowserDownloadItem): void => {
    // A cancel that landed leaves the browser's own `interrupted`; a test says `complete` when it lost the race.
    const recorded = { state: 'interrupted', ...item };

    items.set(item.id, recorded);
    recordedAt.set(item.id, Date.now());
    created.push(recorded);
  };

  return {
    api,
    cancelled,
    /** Records an item and tells the guard, as `chrome.downloads.onCreated` does. */
    emit: (item: BrowserDownloadItem) => {
      record(item);

      for (const listener of listeners) {
        listener(item);
      }
    },
    erased,
    live: () => listeners.length,
    /** Records an item without telling the guard: the browser creates one after the call's own command returned. */
    record,
    removed,
    searched,
  };
};

const createHarness = async (
  options: {
    readonly downloadHold?: DownloadHold | undefined;
    readonly downloadsApi?: BrowserDownloadsApi | undefined;
    readonly downloadsGranted?: boolean;
    readonly downloadsResolver?: () => BrowserDownloadsApi | undefined;
    readonly leases?: TabLeaseRegistry;
    readonly responseInterceptPersistence?: ResponseInterceptPersistence;
    readonly share?: boolean;
    readonly tabGroups?: BrowserTabGroupController;
    readonly tabsApi?: BrowserTabsApi;
    readonly useProductionTimings?: boolean;
    readonly wrapDebuggerApi?: (api: ChromeDebuggerApi) => ChromeDebuggerApi;
  } = {}
) => {
  const cdp = createFakeCdp();
  const leases = options.leases ?? createTabLeaseRegistry({});
  // The normal state is the granted permission: the switch asks for it, and without it every page load is refused.
  const grantedByDefault =
    options.downloadsGranted !== false &&
    options.downloadsResolver === undefined &&
    options.downloadsApi === undefined;
  const fallbackDownloads = grantedByDefault ? createFakeDownloads() : undefined;
  const provided = options.downloadsApi;
  let downloadsApi =
    options.downloadsResolver ?? (provided === undefined ? undefined : () => provided);

  if (downloadsApi === undefined && fallbackDownloads !== undefined) {
    downloadsApi = () => fallbackDownloads.api;
  }
  const runtime = createBrowserRuntime({
    debuggerApi: options.wrapDebuggerApi?.(cdp.api) ?? cdp.api,
    ...(downloadsApi === undefined ? {} : { downloadsApi }),
    ...(options.downloadHold === undefined ? {} : { downloadHold: options.downloadHold }),
    leases,
    ...(options.responseInterceptPersistence === undefined
      ? {}
      : { responseInterceptPersistence: options.responseInterceptPersistence }),
    scriptingApi: undefined,
    ...(options.tabGroups === undefined ? {} : { tabGroups: options.tabGroups }),
    tabsApi: options.tabsApi ?? createTabsApi(),
    ...(options.useProductionTimings === true
      ? {}
      : { timings: whenRealTimers(SHORT_RUNTIME_TIMINGS) }),
  });

  // D9: an agent reaches only its session's group, so session-1 owns the tab unless a case says otherwise.
  if (options.share !== false) {
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID });
  }

  return { cdp, downloads: fallbackDownloads, leases, runtime };
};

/** A `storage.session` stand-in shared by two runtimes, as the worker before and after a restart see it. */
const createInterceptPersistence = (): {
  readonly persistence: ResponseInterceptPersistence;
  readonly store: Map<typeof RESPONSE_INTERCEPT_STATE_KEY, unknown>;
} => {
  const store = new Map<typeof RESPONSE_INTERCEPT_STATE_KEY, unknown>();

  return {
    persistence: createStorageSessionResponseInterceptPersistence({
      getItem: key => store.get(key),
      setItem: (key, value) => {
        store.set(key, value);
      },
    }),
    store,
  };
};

const createGroups = () => {
  const updates: { readonly groupId: number; readonly props: Record<string, unknown> }[] = [];
  const controller = createBrowserTabGroupController({
    api: {
      get: async () => ({ id: 42 }),
      group: async () => 42,
      queryGroup: async () => [{ id: 42 }],
      tabQuery: async () => [{ active: true, id: TAB_ID, windowId: 1 }],
      update: async (groupId, props) => {
        updates.push({ groupId, props });
      },
    },
  });

  return { controller, updates };
};

/** The first grouping attempt fails (so a share leaves no group), later ones succeed. */
const failFirstGroupCall = (
  calls: { readonly groupId?: number; readonly tabIds: readonly number[] }[]
): ((options: {
  readonly groupId?: number;
  readonly tabIds: readonly number[];
}) => Promise<number>) => {
  let attempts = 0;

  return options => {
    attempts += 1;

    if (attempts === 1) {
      return Promise.reject(new Error('group failed'));
    }

    calls.push(options);

    return Promise.resolve(42);
  };
};

const readGrant = { class: 'read' as const, origin: MAIN_ORIGIN };
const actGrant = { class: 'act' as const, origin: MAIN_ORIGIN };

describe('agent browser calls', () => {
  it('refuses a read the CLI did not approve, before any page work', async () => {
    const { cdp, runtime } = await createHarness();

    const outcome = await runtime.runTool({
      agent: { authorized: [] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(outcome).toMatchObject({
      items: [{ class: 'read', origin: MAIN_ORIGIN }],
      kind: 'needs_permission',
      result: { error: NEEDS_PERMISSION_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Accessibility.getFullAXTree');
  });

  it.each(['browser_evaluate', 'kilo_browser_evaluate'])(
    'asks before %s runs page code next to a protected field',
    async toolName => {
      const { cdp, runtime } = await createHarness();

      cdp.setHandlers({
        'Runtime.evaluate': () => ({
          result: { value: JSON.stringify({ closed: false, present: true }) },
        }),
      });

      await expect(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { function: '() => 1' },
          caller: agent(),
          tabId: TAB_ID,
          toolName,
        })
      ).resolves.toMatchObject({
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.script }],
        kind: 'needs_permission',
      });
    }
  );

  it('reads the tab frame tree fresh before dispatching an agent act call', async () => {
    const { cdp, runtime } = await createHarness();

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome.kind).toBe('result');
    const commands = cdp.commands();
    const dispatch = commands.indexOf('Input.dispatchMouseEvent');

    expect(dispatch).toBeGreaterThan(-1);
    expect(
      commands.slice(0, dispatch).filter(method => method === 'Page.getFrameTree')
    ).toHaveLength(2);
  });

  it('withholds an iframe origin from the snapshot and reports it', async () => {
    const { runtime } = await createHarness();

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(outcome.kind).toBe('result');

    const { result, withheldFrames } = expectResult(outcome, 'expected a snapshot result');
    const text = String(result.value);

    expect(text).toContain(`[origin withheld: ${FRAME_ORIGIN}]`);
    expect(text).not.toContain('marker-42');
    expect(withheldFrames).toStrictEqual([FRAME_ORIGIN]);
  });

  it('reports an iframe attached during a read-class tool in withheldFrames', async () => {
    const { cdp, runtime } = await createHarness();
    let frameTreeReads = 0;

    cdp.setHandlers({
      'Page.getFrameTree': () => {
        frameTreeReads += 1;

        return frameTreeReads === 1
          ? {
              frameTree: {
                frame: {
                  id: 'main',
                  securityOrigin: MAIN_ORIGIN,
                  url: `${MAIN_ORIGIN}/dashboard`,
                },
              },
            }
          : frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: { all: true, level: 'info' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_console_messages',
    });

    expect(expectResult(outcome, 'expected a console result').withheldFrames).toStrictEqual([
      FRAME_ORIGIN,
    ]);
  });

  it('returns no snapshot when nothing can show that the page stayed the same while it was read', async () => {
    const { cdp, runtime } = await createHarness();
    let frameTreeReads = 0;

    cdp.setHandlers({
      'Page.getFrameTree': () => {
        frameTreeReads += 1;

        if (frameTreeReads === 1) {
          return frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
        }

        throw new Error('Page.getFrameTree failed');
      },
    });

    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toMatchObject({ kind: 'result', result: { ok: false } });
  });

  it('keeps the preflight withheldFrames when the post-call frame tree read fails', async () => {
    const { cdp, runtime } = await createHarness();
    let frameTreeReads = 0;

    cdp.setHandlers({
      'Page.getFrameTree': () => {
        frameTreeReads += 1;

        // The preflight and the snapshot's own check of the frames it read; the post-call report comes third.
        if (frameTreeReads <= 2) {
          return frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
        }

        throw new Error('Page.getFrameTree failed');
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    const { result, withheldFrames } = expectResult(outcome, 'expected a snapshot result');

    expect(String(result.value)).toContain(`[origin withheld: ${FRAME_ORIGIN}]`);
    expect(withheldFrames).toStrictEqual([FRAME_ORIGIN]);
  });

  it('splices the iframe in once its origin is approved and still drops its withheld console entries', async () => {
    const { cdp, runtime } = await createHarness();
    const authorized = [readGrant, { class: 'read' as const, origin: FRAME_ORIGIN }];

    const outcome = await runtime.runTool({
      agent: { authorized },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    const { result, withheldFrames } = expectResult(outcome, 'expected a snapshot result');

    expect(String(result.value)).toContain('marker-42');
    expect(withheldFrames).toStrictEqual([]);

    // A console entry sourced from another origin the agent may not read is dropped.
    cdp.emit('Runtime.consoleAPICalled', {
      args: [{ value: 'secret from frame' }],
      timestamp: 1_000_000,
      type: 'log',
    });

    const consoleOutcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: { all: true, level: 'info' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_console_messages',
    });

    expect(consoleOutcome.kind).toBe('result');
  });

  it('reports origin_changed when a navigation redirects to another origin', async () => {
    const { cdp, runtime } = await createHarness();
    const destination = 'https://other.example.com';

    cdp.setFrameUrl('https://accounts.example.org/login');

    const outcome = await runtime.runTool({
      agent: {
        authorized: [readGrant, actGrant, { class: 'navigate', origin: destination }],
      },
      arguments: { url: `${destination}/home` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(outcome).toMatchObject({
      from: destination,
      kind: 'origin_changed',
      to: 'https://accounts.example.org',
    });
    expect(originChangedResultOf(outcome)).toBeDefined();
  });

  it('completes a redirect that lands on an origin the call was granted', async () => {
    const { cdp, runtime } = await createHarness();
    const destination = 'https://other.example.com';

    cdp.setFrameUrl('https://accounts.example.org/login');

    const outcome = await runtime.runTool({
      agent: {
        authorized: [
          readGrant,
          actGrant,
          { class: 'navigate', origin: destination },
          { class: 'read', origin: 'https://accounts.example.org' },
        ],
      },
      arguments: { url: `${destination}/home` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(outcome.kind).toBe('result');
  });

  it('needs a step token for a password field and accepts the retry that carries it', async () => {
    const { cdp, runtime } = await createHarness();

    cdp.setProbe({ fields: [{ kind: 'password' }], paymentFormSubmit: false });

    const args = { target: '#cc', text: 'hunter2' };
    const refused = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: args,
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_type',
    });

    expect(refused).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.password }],
      kind: 'needs_permission',
      result: { error: NEEDS_PERMISSION_ERROR, ok: false },
    });

    const stepToken = expectStepToken(refused);

    const allowed = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant], sensitive: [stepToken] },
      arguments: args,
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_type',
    });

    expect(allowed.kind).toBe('result');
    expect(cdp.commands()).toContain('Input.insertText');

    // The token is single use: a second call with the same token is refused again.
    const replayed = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant], sensitive: [stepToken] },
      arguments: args,
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_type',
    });

    expect(replayed.kind).toBe('needs_permission');
  });

  it('cancels a download an unapproved act call started and asks for a step token', async () => {
    const { cdp, runtime } = await createHarness();

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        cdp.emit('Browser.downloadWillBegin', {
          guid: 'download-9',
          suggestedFilename: 'invoice.pdf',
          url: `${MAIN_ORIGIN}/invoice.pdf`,
        });

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    // The refusal names the file the announcement named, so the one approval is for a file the model can point at.
    expect(
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : ''
    ).toContain('invoice.pdf');
    // The click ran once: a click is a press and a release, and nothing ran the action a second time.
    expect(cdp.commands().filter(method => method === 'Input.dispatchMouseEvent')).toHaveLength(2);
    // Denying is what stops an unapproved file; restoring puts the profile back as the human had it.
    expect([cdp.downloadsDenied(), cdp.downloadsRestored()]).toStrictEqual([1, 1]);

    expect(expectStepToken(outcome)).toBeDefined();
  });

  it('cancels the file through chrome.downloads, which a tab target cannot do itself', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // A click is a press and a release; the browser names the download once, while the command is still in flight.
        if (emitting) {
          emitting = false;
          downloads.emit({ id: 41, tabId: TAB_ID });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    // The unapproved file is cancelled and the listener does not outlive the call.
    expect([downloads.cancelled, downloads.removed, downloads.live()]).toStrictEqual([[41], [], 0]);

    const approved = await click([expectStepToken(refused)]);

    // The approval keeps its download: nothing is cancelled on the unguarded run.
    expect(approved.kind).toBe('result');
    const { cancelled } = downloads;
    expect(cancelled).toStrictEqual([41]);
  });

  it('guards the file a payment-form submit starts, and keeps it once that file is approved', async () => {
    const downloads = createFakeDownloads();
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: () => {},
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const first = { filename: 'report.txt', id: 51, url: `${MAIN_ORIGIN}/report.txt` };
    const second = { filename: 'report.txt', id: 52, url: `${MAIN_ORIGIN}/report.txt` };
    const suggested: number[] = [];

    // The click target is a submit control inside a form that holds a payment field: the step is sensitive.
    cdp.setProbe({ fields: [], paymentFormSubmit: true });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        // A click is a press and a release; the press is the event that starts the file. The gate refuses the first
        // Call before the tool runs, so the first press is the approved retry's.
        if (params?.['type'] === 'mousePressed') {
          const file = suggested.length === 0 ? first : second;

          hold.handle({ id: file.id, referrer: dashboard, url: file.url }, () => {
            suggested.push(file.id);
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const sensitiveRefusal = await click([]);

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.cardFormSubmit }],
      kind: 'needs_permission',
    });

    // The form's approval lets the submit run; the file it starts keeps the ordinary download rule.
    const refused = await click([expectStepToken(sensitiveRefusal)]);

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(suggested).toStrictEqual([51]);

    // The download approval that refusal issues names the one file it buys, so that file is kept and nothing else.
    const approved = await click([expectStepToken(refused)]);

    expect(approved.kind).toBe('result');
    expect(suggested).toStrictEqual([51, 52]);
  });

  it('redeems a file approval when the retried step is no longer sensitive', async () => {
    const downloads = createFakeDownloads();
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: () => {},
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const first = { filename: 'report.txt', id: 51, url: `${MAIN_ORIGIN}/report.txt` };
    const second = { filename: 'report.txt', id: 52, url: `${MAIN_ORIGIN}/report.txt` };
    const suggested: number[] = [];

    // The submit inside a form that holds a payment field is a sensitive step: the gate refuses the first call.
    cdp.setProbe({ fields: [], paymentFormSubmit: true });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        // A click is a press and a release; the press is the event that starts the file.
        if (params?.['type'] === 'mousePressed') {
          const file = suggested.length === 0 ? first : second;

          hold.handle({ id: file.id, referrer: dashboard, url: file.url }, () => {
            suggested.push(file.id);
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const sensitiveRefusal = await click([]);

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.cardFormSubmit }],
      kind: 'needs_permission',
    });

    // The step's approval lets the submit run; the file it starts is stopped and gets an approval of its own.
    const refused = await click([expectStepToken(sensitiveRefusal)]);

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(suggested).toStrictEqual([51]);

    // The page now answers as an ordinary submit, so the gate classifies no step for the retry: the file's approval
    // Is still the one that was issued for this call, and it buys the file it named.
    cdp.setProbe({ fields: [], paymentFormSubmit: false });

    const approved = await click([expectStepToken(refused)]);

    expect(approved.kind).toBe('result');
    // The retried file was kept, not cancelled again, and the human was not asked a second time.
    expect(downloads.cancelled).toStrictEqual([51]);
    expect(suggested).toStrictEqual([51, 52]);
  });

  it('keeps a download approval to the tab it was issued for', async () => {
    // A granted `downloads` permission and no hold is the legacy tier: a call no approval covers runs one guard.
    const downloads = createFakeDownloads();
    const otherTab = TAB_ID + 6;
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    // Both tabs are the session's, so the same call may be sent on either.
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: otherTab });

    /** The presses that reached the page, and the file each one started. */
    const started: number[] = [];
    let nextFileId = 61;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': (params, target) => {
        // A click is a press and a release; the press is the event that starts the file.
        if (params?.['type'] === 'mousePressed') {
          const id = nextFileId;

          nextFileId += 1;
          started.push(id);
          // The file starts on the tab the call drives, and its refusal names no url.
          downloads.emit({ id, tabId: target?.tabId ?? TAB_ID });
        }

        return {};
      },
    });

    const click = (tabId: number, sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId,
        toolName: 'browser_click',
      });

    // The first click starts one file, and the guard stops it before it is saved.
    const refused = await click(TAB_ID, []);

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect([started, downloads.cancelled]).toStrictEqual([[61], [61]]);

    // The approval that refusal issued buys the file on the tab it answered for: the repeat is accepted there.
    const approved = await click(TAB_ID, [expectStepToken(refused)]);

    expect(approved.kind).toBe('result');
    expect([started, downloads.cancelled]).toStrictEqual([[61, 62], [61]]);

    // Another click on that tab starts a further file: its refusal issues an approval of its own.
    const otherRefusal = await click(TAB_ID, []);

    expect(otherRefusal).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect([started, downloads.cancelled]).toStrictEqual([
      [61, 62, 63],
      [61, 63],
    ]);

    // The same call on another tab is a new step, so that approval does not carry over and its file is stopped.
    const otherToken = expectStepToken(otherRefusal);
    const otherTabRepeat = await click(otherTab, [otherToken]);

    expect(otherTabRepeat).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect([started, downloads.cancelled]).toStrictEqual([
      [61, 62, 63, 64],
      [61, 63, 64],
    ]);
    // Nothing was kept: the stopped files were interrupted, so the downloads folder holds none of them.
    expect(downloads.removed).toStrictEqual([]);
    // The refusal asks for the other tab's own approval, never the one the call presented.
    expect(expectStepToken(otherTabRepeat)).not.toBe(otherToken);
  });

  it('redeems a download approval on the tab it was issued for', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const otherTab = TAB_ID + 6;

    // Both tabs are the session's, so the same call and the same arguments may be sent on either.
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: otherTab });

    /** Whether the pay frame's field is sensitive: the retry is driven with an ordinary field presentation. */
    let sensitive = true;
    /** The pay frame's field is sensitive; every node of the tab's own document is an ordinary one. */
    const passwordProbe = { fields: [{ kind: 'password' }], paymentFormSubmit: false };
    const plainProbe = { fields: [], paymentFormSubmit: false };
    // The pay frame's tree gives node 31 an interactive role, so a snapshot surfaces it as the ref `e31`.
    const payTree = {
      nodes: [
        { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 31,
          name: { value: 'Card number' },
          nodeId: '2',
          role: { value: 'textbox' },
        },
      ],
    };
    // One isolated world per frame, so the ownership probe can tell which document holds a node.
    const worlds = new Map<number, string>();
    let nextWorld = 3;
    /** The presses that reached the page and the tab each drove: a refused call never runs the tool. */
    const started: { readonly id: number; readonly tabId: number }[] = [];
    let nextFileId = 71;

    cdp.setHandlers({
      'Accessibility.getFullAXTree': params => {
        const { frameId } = params ?? {};

        return frameId === 'f1' ? payTree : MAIN_TREE;
      },
      'DOM.resolveNode': params => {
        const requested = params?.['backendNodeId'] ?? params?.['nodeId'];
        const backendNodeId = typeof requested === 'number' ? String(requested) : 'none';
        const contextId = params?.['executionContextId'];
        const world = typeof contextId === 'number' ? (worlds.get(contextId) ?? 'main') : 'main';

        return { object: { objectId: `obj-${backendNodeId}-${world}` } };
      },
      'Input.dispatchMouseEvent': (params, target) => {
        // A drag is one press and one release: only the press can start the file. A refused call never ran the tool.
        if (params?.['type'] === 'mousePressed') {
          const id = nextFileId;
          const tabId = target?.tabId ?? TAB_ID;

          nextFileId += 1;
          started.push({ id, tabId });
          downloads.emit({ id, tabId, url: `${MAIN_ORIGIN}/report.txt` });
        }

        return {};
      },
      'Page.createIsolatedWorld': params => {
        const frameId = typeof params?.['frameId'] === 'string' ? params['frameId'] : 'main';
        const executionContextId = nextWorld;

        nextWorld += 1;
        worlds.set(executionContextId, frameId);

        return { executionContextId };
      },
      'Runtime.callFunctionOn': params => {
        const declaration = params?.['functionDeclaration'];
        const objectId = typeof params?.['objectId'] === 'string' ? params['objectId'] : '';
        const [backendNodeId = 'none', world = 'main'] = objectId.split('-').slice(1);
        // The gate's ownership probe: node 31 is the pay frame's field, every other node the tab's document.
        const nodeFrame = backendNodeId === '31' ? 'f1' : 'main';

        return {
          result: {
            value:
              typeof declaration === 'string' && declaration.includes('ownerDocument')
                ? nodeFrame === world
                : JSON.stringify(sensitive && backendNodeId === '31' ? passwordProbe : plainProbe),
          },
        };
      },
    });

    const grants: readonly BrowserGrant[] = [
      readGrant,
      actGrant,
      { class: 'read', origin: FRAME_ORIGIN },
      { class: 'act', origin: FRAME_ORIGIN },
    ];

    // A ref belongs to the caller and the tab it was read on, so each tab needs its own snapshot of `e2` and `e31`.
    for (const tabId of [TAB_ID, otherTab]) {
      // eslint-disable-next-line no-await-in-loop -- one tab's snapshot per call, in order
      const snapshot = await runtime.runTool({
        agent: { authorized: grants },
        arguments: {},
        caller: agent(),
        tabId,
        toolName: 'browser_snapshot',
      });

      expect(snapshot.kind).toBe('result');
    }

    const drag = (tabId: number, presented: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: grants, sensitive: [...presented] },
        arguments: { endTarget: 'e31', startTarget: 'e2' },
        caller: agent(),
        tabId,
        toolName: 'browser_drag',
      });

    /** One tab's refusal of the step, then of the file its approved repeat starts. */
    const refuseFile = async (tabId: number): Promise<string> => {
      // The sensitive element is in the pay frame while the call's first target is in the tab's own document.
      const refusedStep = await drag(tabId, []);

      expect(refusedStep).toMatchObject({
        items: [{ class: 'sensitive', origin: FRAME_ORIGIN, reason: SENSITIVE_REASON.password }],
        kind: 'needs_permission',
      });

      // The step's approval lets the drag run; the file it starts keeps the ordinary download rule.
      const refusedFile = await drag(tabId, [expectStepToken(refusedStep)]);

      expect(refusedFile).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
      });

      return expectStepToken(refusedFile);
    };

    // Each tab's refusal issues an approval of its own.
    const firstToken = await refuseFile(TAB_ID);
    const secondToken = await refuseFile(otherTab);

    expect(secondToken).not.toBe(firstToken);
    expect(started).toStrictEqual([
      { id: 71, tabId: TAB_ID },
      { id: 72, tabId: otherTab },
    ]);
    expect(downloads.cancelled).toStrictEqual([71, 72]);

    // The pay frame answers as an ordinary field, so this repeat names no element of its own and is answered by the
    // Record filed for the first tab.
    sensitive = false;

    const approved = await drag(TAB_ID, [firstToken]);

    // The repeated drag keeps the one file that approval bought, and nothing was stopped again.
    expect(started).toStrictEqual([
      { id: 71, tabId: TAB_ID },
      { id: 72, tabId: otherTab },
      { id: 73, tabId: TAB_ID },
    ]);
    expect(downloads.cancelled).toStrictEqual([71, 72]);
    expect(downloads.removed).toStrictEqual([]);
    expect(JSON.stringify(expectResult(approved).result)).toContain('report.txt');
  });

  it('gives the file a step-approved submit starts its own approval', async () => {
    // A granted `downloads` permission and no hold is the legacy tier.
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    // A submit inside a form that holds a payment field: the gate refuses the first call before the tool runs.
    cdp.setProbe({ fields: [], paymentFormSubmit: true });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          downloads.emit({ id: 61, tabId: TAB_ID, url: `${MAIN_ORIGIN}/report.txt` });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const sensitiveRefusal = await click([]);

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.cardFormSubmit }],
      kind: 'needs_permission',
    });

    // The submit runs on the step approval, and the file it starts takes an approval of its own.
    const refused = await click([expectStepToken(sensitiveRefusal)]);

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    // The guard cancelled the file through chrome.downloads and named it.
    expect(downloads.cancelled).toStrictEqual([61]);
    expect(expectStepToken(refused)).toBeDefined();
  });

  it('runs one guard on the retry a step approval covers', async () => {
    // A granted `downloads` permission and no hold means the item guard is this browser's one guard.
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let presses = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          presses += 1;

          // The approved repeat is the press that starts the file: the refused call never ran the tool.
          if (presses === 1) {
            downloads.emit({ id: 61, tabId: TAB_ID, url: `${MAIN_ORIGIN}/report.txt` });
          }
        }

        return {};
      },
    });

    const consent = 'https://github.com';
    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'act' as const, origin: consent }],
          sensitive: [...sensitive],
        },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    // A consent page is a sensitive step with no element, so its token binds no element either.
    cdp.setFrameUrl(`${consent}/login/oauth/authorize?client_id=fixture`);
    const sensitiveRefusal = await click([]);

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', reason: SENSITIVE_REASON.oauthConsent }],
      kind: 'needs_permission',
    });

    // The same origin answers as an ordinary page, so the gate classifies no step for the retry.
    cdp.setFrameUrl(`${consent}/settings`);
    const retried = await click([expectStepToken(sensitiveRefusal)]);

    // A step approval buys the step. The retry still runs one guard, so the file it starts is stopped and named.
    expect(retried).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(downloads.cancelled).toStrictEqual([61]);
  });

  it('redeems a file approval a cross-frame sensitive step issued on its retry', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    /** The pay frame's field is sensitive; every node of the tab's own document is an ordinary one. */
    const passwordProbe = { fields: [{ kind: 'password' }], paymentFormSubmit: false };
    const plainProbe = { fields: [], paymentFormSubmit: false };
    // The pay frame's tree gives node 31 an interactive role, so a snapshot surfaces it as the ref `e31`.
    const payTree = {
      nodes: [
        { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 31,
          name: { value: 'Card number' },
          nodeId: '2',
          role: { value: 'textbox' },
        },
      ],
    };
    // One isolated world per frame, so the ownership probe can tell which document holds a node.
    const worlds = new Map<number, string>();
    let nextWorld = 3;
    /** The presses that reached the page: the refused call never runs the tool. */
    let presses = 0;

    cdp.setHandlers({
      'Accessibility.getFullAXTree': params => {
        const { frameId } = params ?? {};

        return frameId === 'f1' ? payTree : MAIN_TREE;
      },
      'DOM.resolveNode': params => {
        const requested = params?.['backendNodeId'] ?? params?.['nodeId'];
        const backendNodeId = typeof requested === 'number' ? String(requested) : 'none';
        const contextId = params?.['executionContextId'];
        const world = typeof contextId === 'number' ? (worlds.get(contextId) ?? 'main') : 'main';

        return { object: { objectId: `obj-${backendNodeId}-${world}` } };
      },
      'Input.dispatchMouseEvent': params => {
        // A drag is one press and one release: only the press can start the file. The approved retry is the second
        // Press, because the refused call never ran the tool.
        if (params?.['type'] === 'mousePressed') {
          presses += 1;
          downloads.emit({
            id: 70 + presses,
            tabId: TAB_ID,
            url: `${MAIN_ORIGIN}/report.txt`,
          });
        }

        return {};
      },
      'Page.createIsolatedWorld': params => {
        const frameId = typeof params?.['frameId'] === 'string' ? params['frameId'] : 'main';
        const executionContextId = nextWorld;

        nextWorld += 1;
        worlds.set(executionContextId, frameId);

        return { executionContextId };
      },
      'Runtime.callFunctionOn': params => {
        const declaration = params?.['functionDeclaration'];
        const objectId = typeof params?.['objectId'] === 'string' ? params['objectId'] : '';
        const [backendNodeId = 'none', world = 'main'] = objectId.split('-').slice(1);
        // The gate's ownership probe: node 31 is the pay frame's field, every other node the tab's document.
        const nodeFrame = backendNodeId === '31' ? 'f1' : 'main';

        return {
          result: {
            value:
              typeof declaration === 'string' && declaration.includes('ownerDocument')
                ? nodeFrame === world
                : JSON.stringify(backendNodeId === '31' ? passwordProbe : plainProbe),
          },
        };
      },
    });

    const grants: readonly BrowserGrant[] = [
      readGrant,
      actGrant,
      { class: 'read', origin: FRAME_ORIGIN },
      { class: 'act', origin: FRAME_ORIGIN },
    ];

    // The refs the drag targets: `e2` in the tab's own document, `e31` in the pay frame.
    const snapshot = await runtime.runTool({
      agent: { authorized: grants },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(snapshot.kind).toBe('result');

    const drag = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: grants, sensitive: [...sensitive] },
        arguments: { endTarget: 'e31', startTarget: 'e2' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_drag',
      });

    // The sensitive element is in the pay frame while the call's first target is in the tab's own document.
    const refusedStep = await drag([]);

    expect(refusedStep).toMatchObject({
      items: [{ class: 'sensitive', origin: FRAME_ORIGIN, reason: SENSITIVE_REASON.password }],
      kind: 'needs_permission',
    });

    // The step's approval lets the drag run; the file it starts keeps the ordinary download rule.
    const refusedFile = await drag([expectStepToken(refusedStep)]);

    // The refusal still names the call's own origin.
    expect(refusedFile).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(downloads.cancelled).toStrictEqual([71]);

    // The file approval is bound to the origin the gate classified, so the retry redeems it instead of asking again.
    const retried = await drag([expectStepToken(refusedFile)]);

    // The approval bought the one file the refusal named: that file is kept, and nothing else was stopped.
    expect(downloads.cancelled).toStrictEqual([71]);
    expect(JSON.stringify(expectResult(retried).result)).toContain('report.txt');
  });

  it('fails the response of a file a payment-form submit starts when the downloads permission is withheld', async () => {
    // No downloads API and no hold: the response that would become a file is the one guard this browser has.
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    let commands = 0;
    let paused = 0;

    cdp.setProbe({ fields: [], paymentFormSubmit: true });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        commands += 1;

        if (commands % 2 === 0) {
          paused += 1;
          cdp.emit('Fetch.requestPaused', {
            requestId: `sensitive-${String(paused)}`,
            responseHeaders: [
              { name: 'Content-Disposition', value: 'attachment; filename="report.txt"' },
              { name: 'Content-Type', value: 'text/plain' },
            ],
            responseStatusCode: 200,
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const sensitiveRefusal = await click([]);

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.cardFormSubmit }],
      kind: 'needs_permission',
    });

    const refused = await click([expectStepToken(sensitiveRefusal)]);
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    // The response that would become the file is failed before any byte lands.
    expect(answers).toStrictEqual([['Fetch.failRequest', 'sensitive-1']]);
    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    // The refusal names the file, so the model reports one instead of a saved file nobody mentioned.
    expect(
      refused.kind === 'needs_permission' && !refused.result.ok ? refused.result.error : ''
    ).toContain('report.txt');
    // No approval is offered where none could be spent: without `downloads`, no guard can honour a token.
    expect(refused.kind === 'needs_permission' ? refused.stepToken : 'unexpected').toBeUndefined();
  });

  it('keeps only the approved file when the approved call starts a second download', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let commands = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        const click = Math.floor(commands / 2);

        commands += 1;

        if (commands % 2 === 0) {
          if (click === 0) {
            downloads.emit({ id: 41, tabId: TAB_ID, url: `${MAIN_ORIGIN}/invoice.pdf` });
          } else if (click === 1) {
            downloads.emit({ id: 42, tabId: TAB_ID, url: `${MAIN_ORIGIN}/invoice.pdf` });
            downloads.emit({ id: 43, tabId: TAB_ID, url: `${MAIN_ORIGIN}/other.pdf` });
          }
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);

    expect(refused.kind).toBe('needs_permission');
    expect(downloads.cancelled).toStrictEqual([41]);

    const approved = await click([expectStepToken(refused)]);

    expect(approved).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
    });
    expect(expectStepToken(approved)).toBeDefined();
    expect([downloads.cancelled, downloads.removed]).toStrictEqual([[41, 43], []]);
  });

  it('reports the browser blocking an approved download, and keeps the approval unspent', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let clicks = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        clicks += 1;

        // Only the press runs the step: the release is the second command of the same click.
        if (clicks === 1) {
          // The browser names the file first, and the item it creates is stamped well before either call: the
          // Refusal is built from the announcement, and neither guard claims the pre-existing item as its own.
          // No item is created for the approved repeat, which is what Chrome's multiple-downloads limiter does.
          cdp.emit('Browser.downloadWillBegin', {
            guid: 'blocked-1',
            suggestedFilename: 'invoice.pdf',
            url: `${MAIN_ORIGIN}/invoice.pdf`,
          });
          downloads.emit({
            id: 41,
            startTime: new Date(Date.now() - 60_000).toISOString(),
            tabId: TAB_ID,
            url: `${MAIN_ORIGIN}/invoice.pdf`,
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);

    expect(refused.kind).toBe('needs_permission');

    const approved = await click([expectStepToken(refused)]);

    // Never a plain success: the file the human approved never arrived, and the text says who blocked it.
    expect(approved).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(
      approved.kind === 'needs_permission' && !approved.result.ok ? approved.result.error : ''
    ).toBe(DOWNLOAD_BLOCKED_BY_BROWSER_ERROR);

    // The approval is unspent and a fresh token is offered, so the repeat needs no second decision once the site
    // Is allowed: a human is never asked again for a file the browser itself refused.
    expect(expectStepToken(approved)).not.toBe('');

    // The site is still not allowed, so the next repeat is blocked the same way — and still offers an unspent token.
    const retried = await click([expectStepToken(approved)]);

    expect(
      retried.kind === 'needs_permission' && !retried.result.ok ? retried.result.error : ''
    ).toBe(DOWNLOAD_BLOCKED_BY_BROWSER_ERROR);
  });

  it('names the file in the refusal and in the approval text, and keeps the file it named', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let clicks = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        clicks += 1;

        // One press per click: the release is the second command of the same click, and it starts nothing.
        if (clicks % 2 === 1) {
          cdp.emit('Browser.downloadWillBegin', {
            guid: `download-${String(clicks)}`,
            suggestedFilename: 'quarterly-report.txt',
            url: `${MAIN_ORIGIN}/statement`,
          });
          downloads.emit({
            filename: '/home/me/Downloads/quarterly-report.txt',
            id: clicks === 1 ? 41 : 42,
            tabId: TAB_ID,
            url: `${MAIN_ORIGIN}/statement`,
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);
    const refusalText =
      refused.kind === 'needs_permission' && !refused.result.ok ? refused.result.error : '';

    // The refusal names the file the announcement named, not the url's last segment.
    expect(refusalText).toContain('quarterly-report.txt');

    const approved = await click([expectStepToken(refused)]);

    // The success names the same file, once, and it is the item the approval kept.
    expect(approved).toMatchObject({ kind: 'result', result: { ok: true } });
    const approvedText =
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : '';

    expect(approvedText).toContain('quarterly-report.txt');
    expect(approvedText).toContain('The file was downloaded; the page did not change.');
    // The second item is the approved file; the first was the refused one.
    expect([downloads.cancelled, downloads.removed]).toStrictEqual([[41], []]);
  });

  it('never touches a download on another tab while an approved call runs', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const otherTab = TAB_ID + 1;
    let commands = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        const click = Math.floor(commands / 2);

        commands += 1;

        if (commands % 2 === 0 && click === 0) {
          downloads.emit({ id: 41, tabId: TAB_ID, url: `${MAIN_ORIGIN}/invoice.pdf` });
        } else if (commands % 2 === 0) {
          downloads.emit({ id: 42, tabId: TAB_ID, url: `${MAIN_ORIGIN}/invoice.pdf` });
          // The user's own download, in another tab: no approval of this session covers it.
          downloads.emit({ id: 90, tabId: otherTab, url: `${MAIN_ORIGIN}/user.pdf` });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);

    expect(refused.kind).toBe('needs_permission');

    const approved = await click([expectStepToken(refused)]);

    // The approved call keeps its file and answers with its own result: the other tab's download is not reported.
    expect(approved.kind).toBe('result');
    expect([downloads.cancelled, downloads.removed]).toStrictEqual([[41], []]);
  });

  it('keeps the approved file when the human approves thirty seconds later', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const invoice = `${MAIN_ORIGIN}/invoice.pdf`;
    let events = 0;
    let presses = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // A click is a press and a release: only a press is a call that really ran the tool.
        const press = events % 2 === 0;

        events += 1;

        if (press) {
          presses += 1;
        }

        // The first press is the refused click: its file is stopped by the guard the call runs.
        if (press && presses === 1) {
          downloads.emit({ id: 41, tabId: TAB_ID, url: invoice });
        }

        // The second press is the approved repeat. Its page starts the approved file — under a regenerated url, as
        // A page that counts its clicks does — and a second, different file that is nobody's approval.
        if (press && presses === 2) {
          downloads.emit({ id: 42, tabId: TAB_ID, url: `${invoice}?click=2` });
          downloads.emit({ id: 43, tabId: TAB_ID, url: `${MAIN_ORIGIN}/statement.pdf` });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    vi.useFakeTimers();

    try {
      const refused = await runTimed(click([]));

      if (refused.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${JSON.stringify(refused)}`);
      }

      // The refused click's own file: stopped, and the only stop until the approval.
      expect(downloads.cancelled).toStrictEqual([41]);

      // A human takes their time, and the model keeps working meanwhile: the next call prunes the reported record,
      // So only the token can still name the file.
      await vi.advanceTimersByTimeAsync(20_000);
      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: {},
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_take_screenshot',
        }),
        0
      );
      await vi.advanceTimersByTimeAsync(10_000);

      const approved = await runTimed(click([expectStepToken(refused)]), 300);

      // The token's need is what keeps 42 and stops 43: without it the repeat runs unguarded, keeps both files and
      // Reports neither, so this pair of assertions is the test.
      expect(downloads.cancelled).toStrictEqual([41, 43]);
      expect(downloads.removed).toStrictEqual([]);

      if (approved.kind !== 'needs_permission') {
        throw new Error(`expected the second file to be reported, got ${JSON.stringify(approved)}`);
      }

      expect(approved.afterAction).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops and reports a download the approved call starts after it returned', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let commands = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        const click = Math.floor(commands / 2);

        commands += 1;

        // The same file both times: the refused click starts it, and the approved repeat starts it again.
        if (commands % 2 === 0) {
          downloads.emit({
            id: click === 0 ? 41 : 42,
            tabId: TAB_ID,
            url: `${MAIN_ORIGIN}/invoice.pdf`,
          });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);

    expect(refused.kind).toBe('needs_permission');

    const approved = await click([expectStepToken(refused)]);

    expect(approved.kind).toBe('result');

    // The page starts a second download after the call answered: the approved call's own linger still owns the tab,
    // And the file it must not keep is stopped rather than left where the user finds it later.
    downloads.emit({ id: 44, tabId: TAB_ID, url: `${MAIN_ORIGIN}/late.pdf` });

    const next = await click([]);

    expect(next.kind).toBe('needs_permission');
    expect(downloads.cancelled).toStrictEqual([41, 44]);
  });

  it('completes an approved browser_tabs new that is refused again for a second download', async () => {
    const downloads = createFakeDownloads();
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 6;
    let navigations = 0;
    downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 72 });

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: `${MAIN_ORIGIN}/report.txt`, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    cdp.setHandlers({
      'Page.navigate': () => {
        navigations += 1;

        // The guarded step starts the file; the approved repeat starts it again and the page adds a second one.
        if (navigations === 1) {
          downloads.emit({ id: 71, tabId: newTab, url: `${MAIN_ORIGIN}/report.txt` });
        } else if (navigations === 2) {
          downloads.emit({ id: 72, tabId: newTab, url: `${MAIN_ORIGIN}/report.txt` });
          downloads.emit({ id: 73, tabId: newTab, url: `${MAIN_ORIGIN}/extra.txt` });
        }

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const openTab = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_tabs',
      });

    const guarded = await openTab([]);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    const refusedAgain = await openTab([expectStepToken(guarded)]);

    // The second download is guarded, and the new token names the tab the repeat is driving.
    if (refusedAgain.kind !== 'needs_permission') {
      throw new Error(`expected a second refusal, got ${JSON.stringify(refusedAgain)}`);
    }

    const approved = await openTab([expectStepToken(refusedAgain)]);

    // The approval completes on the tab it already opened: no vanished step tab, and no second tab.
    expect(approved.kind).toBe('result');
    expect([created.length, downloads.cancelled]).toStrictEqual([1, [71, 73]]);

    // The refusal re-recorded that tab, so the repeat navigated it — the tab the step opened, at the approved url —
    // Rather than the caller's tab or a fresh one. A `DOWNLOAD_STEP_TAB_GONE_ERROR` would have been a result too, so
    // The kept-file text is what separates a completed approval from a refused one.
    expect(cdp.sent().findLast(command => command.method === 'Page.navigate')).toStrictEqual({
      method: 'Page.navigate',
      params: { url },
      tabId: newTab,
      url,
    });
    expect(
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : ''
    ).toContain('report.txt: The file was downloaded; the page did not change.');
  });

  it('runs a normal navigate without the optional permission and arms only Document pauses', async () => {
    // No downloads API: no item can be held, so the response interceptor is the guard a call has.
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    // An ordinary page load succeeds: a user who declined the permission keeps the browser.
    expect(outcome).toMatchObject({ kind: 'result', result: { ok: true } });
    expect(cdp.commands()).toContain('Page.navigate');

    // A catch-all pattern would pause every image, script and font on the tab: only documents are paused.
    expect(cdp.sent().find(command => command.method === 'Fetch.enable')?.params).toStrictEqual({
      patterns: [{ requestStage: 'Response', resourceType: 'Document' }],
    });
    // The interceptor stays armed after the call so a delayed response is still failed; only an explicit disarm releases it.
    expect(cdp.commands()).not.toContain('Fetch.disable');
  });

  it('waits its start grace for an attachment pause that arrives after the click returned', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    let scheduled = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (!scheduled) {
          scheduled = true;
          // The click returned before the attachment response paused; the pause arrives after one poll but inside the grace.
          setTimeout(() => {
            cdp.emit('Fetch.requestPaused', {
              documentURL: `${MAIN_ORIGIN}/report.txt`,
              networkId: 'net-late-attachment',
              requestId: 'late-attachment',
              responseHeaders: [
                { name: 'Content-Disposition', value: 'attachment; filename="report.txt"' },
                { name: 'Content-Type', value: 'text/plain' },
              ],
              responseStatusCode: 200,
            });
          }, 40);
        }

        return {};
      },
    });

    vi.useFakeTimers();

    try {
      const pending = runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

      await vi.advanceTimersByTimeAsync(40);
      await vi.advanceTimersByTimeAsync(INTERCEPT_START_GRACE_MS + INTERCEPT_POLL_MS * 2);

      const outcome = await pending;

      expect(outcome).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
      });
      expect(
        outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : ''
      ).toContain('optional Downloads permission');
      expect(cdp.commands()).toContain('Fetch.failRequest');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a delayed attachment response after the call settles and reports it on the next call', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // The click started a Document whose response has not arrived yet, so the settle waits its full bound.
        cdp.emit('Network.requestWillBeSent', {
          request: { method: 'GET', url: `${MAIN_ORIGIN}/delayed.pdf` },
          requestId: 'nav-delayed',
          timestamp: 1,
          type: 'Document',
        });

        return {};
      },
    });

    vi.useFakeTimers();

    try {
      const pending = runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

      await vi.advanceTimersByTimeAsync(INTERCEPT_WAIT_MS + INTERCEPT_POLL_MS * 2);

      const clicked = await pending;

      expect(clicked).toMatchObject({ kind: 'result', result: { ok: true } });
      expect(cdp.commands()).not.toContain('Fetch.disable');

      // The response arrives well after the settle stopped blocking: the still-armed interceptor must fail it.
      cdp.emit('Fetch.requestPaused', {
        documentURL: `${MAIN_ORIGIN}/delayed.pdf`,
        networkId: 'net-delayed',
        requestId: 'delayed-1',
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="delayed.pdf"' },
          { name: 'Content-Type', value: 'application/pdf' },
        ],
        responseStatusCode: 200,
      });
      await vi.advanceTimersByTimeAsync(0);

      const answers = cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => [command.method, command.params?.['requestId']]);

      expect(answers).toStrictEqual([['Fetch.failRequest', 'delayed-1']]);

      const reported = await runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

      expect(reported).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
        result: { ok: false },
      });
      const error =
        reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : '';

      expect(error).toContain('delayed.pdf');
      expect(error).toContain('Granting the optional Downloads permission');
      expect(
        reported.kind === 'needs_permission' ? reported.stepToken : 'unexpected'
      ).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails a deferred navigation response after the call settles and reports it on the next call', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    vi.useFakeTimers();

    try {
      const pending = runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

      await vi.advanceTimersByTimeAsync(INTERCEPT_START_GRACE_MS + INTERCEPT_POLL_MS * 2);

      const clicked = await pending;

      expect(clicked).toMatchObject({ kind: 'result', result: { ok: true } });
      expect(cdp.commands()).not.toContain('Fetch.disable');

      // A page script's deferred navigation pauses after the start grace already finished.
      cdp.emit('Fetch.requestPaused', {
        documentURL: `${MAIN_ORIGIN}/deferred.pdf`,
        requestId: 'deferred-1',
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="deferred.pdf"' },
          { name: 'Content-Type', value: 'text/plain' },
        ],
        responseStatusCode: 200,
      });
      await vi.advanceTimersByTimeAsync(0);

      const answers = cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => [command.method, command.params?.['requestId']]);

      expect(answers).toStrictEqual([['Fetch.failRequest', 'deferred-1']]);

      const reported = await runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

      expect(reported).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
        result: { ok: false },
      });
      const error =
        reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : '';

      expect(error).toContain('deferred.pdf');
    } finally {
      vi.useRealTimers();
    }
  });

  it('matches a Network document request id through the pause network id so the settle stops waiting', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        cdp.emit('Network.requestWillBeSent', {
          request: { method: 'GET', url: `${MAIN_ORIGIN}/matched.pdf` },
          requestId: 'net-match',
          timestamp: 1,
          type: 'Document',
        });
        setTimeout(() => {
          cdp.emit('Fetch.requestPaused', {
            documentURL: `${MAIN_ORIGIN}/matched.pdf`,
            networkId: 'net-match',
            requestId: 'pause-match',
            responseHeaders: [
              { name: 'Content-Disposition', value: 'attachment; filename="matched.pdf"' },
              { name: 'Content-Type', value: 'application/pdf' },
            ],
            responseStatusCode: 200,
          });
        }, INTERCEPT_POLL_MS);

        return { frameId: 'main' };
      },
    });

    vi.useFakeTimers();

    try {
      const pending = runtime.runTool({
        agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
        arguments: { url: `${MAIN_ORIGIN}/matched.pdf` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

      // The pause's networkId answers the Document request, so the settle finishes in a few polls rather than
      // Waiting the full INTERCEPT_WAIT_MS for a Document already answered.
      await vi.advanceTimersByTimeAsync(INTERCEPT_POLL_MS * 3);
      const outcome = await pending;

      expect(outcome).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
      });
      const error =
        outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';

      expect(error).toContain('matched.pdf');
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-answers a reused Fetch request id after the tab interceptor is re-armed for the next call', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        cdp.emit('Fetch.requestPaused', {
          requestId: 'interception-reused',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="again.pdf"' },
            { name: 'Content-Type', value: 'text/plain' },
          ],
          responseStatusCode: 200,
        });

        return { errorText: 'net::ERR_ABORTED' };
      },
    });
    const navigate = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
        arguments: { url: `${MAIN_ORIGIN}/again.pdf` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    const first = await navigate();

    expect(first).toMatchObject({ kind: 'needs_permission' });

    // A debugger detach and re-attach restarts Chromium's Fetch request ids: the re-armed interceptor must answer
    // The reused id instead of treating it as an already-answered pause and leaving the response hanging.
    const second = await navigate();

    expect(second).toMatchObject({ kind: 'needs_permission' });
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    expect(answers).toStrictEqual([
      ['Fetch.failRequest', 'interception-reused'],
      ['Fetch.failRequest', 'interception-reused'],
    ]);
  });

  it('answers both responses of a redirect that reuse one network id', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        // A redirect reuses the network id across the 302 and its target, while each pause has its own Fetch id.
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/start`,
          networkId: 'net-redirect',
          requestId: 'redirect-1',
          responseHeaders: [
            { name: 'Content-Type', value: 'text/html' },
            { name: 'Location', value: `${MAIN_ORIGIN}/report.pdf` },
          ],
          responseStatusCode: 302,
        });
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/report.pdf`,
          networkId: 'net-redirect',
          requestId: 'redirect-2',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="redirect.pdf"' },
            { name: 'Content-Type', value: 'application/pdf' },
          ],
          responseStatusCode: 200,
        });

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/redirect` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    // Deduplication is by Fetch request id only: the 200 target still needs its own answer, or the redirect hangs.
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    expect(answers).toStrictEqual([
      ['Fetch.continueResponse', 'redirect-1'],
      ['Fetch.failRequest', 'redirect-2'],
    ]);
    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
      result: { ok: false },
    });
    const error =
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';

    expect(error).toContain('redirect.pdf');
  });

  it('holds the settle through a continued redirect until the redirected attachment is paused', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        cdp.emit('Network.requestWillBeSent', {
          request: { method: 'GET', url: `${MAIN_ORIGIN}/start` },
          requestId: 'net-redirect',
          timestamp: 1,
          type: 'Document',
        });
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/start`,
          networkId: 'net-redirect',
          requestId: 'redirect-1',
          responseHeaders: [
            { name: 'Content-Type', value: 'text/html' },
            { name: 'Location', value: `${MAIN_ORIGIN}/report.pdf` },
          ],
          responseStatusCode: 302,
        });
        setTimeout(() => {
          cdp.emit('Fetch.requestPaused', {
            documentURL: `${MAIN_ORIGIN}/report.pdf`,
            networkId: 'net-redirect',
            requestId: 'redirect-2',
            responseHeaders: [
              { name: 'Content-Disposition', value: 'attachment; filename="redirect.pdf"' },
              { name: 'Content-Type', value: 'application/pdf' },
            ],
            responseStatusCode: 200,
          });
        }, INTERCEPT_POLL_MS * 3);

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    vi.useFakeTimers();

    try {
      const pending = runtime.runTool({
        agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
        arguments: { url: `${MAIN_ORIGIN}/redirect` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

      await vi.advanceTimersByTimeAsync(INTERCEPT_POLL_MS * 10);
      const outcome = await pending;

      expect(outcome).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
      });
      const error =
        outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';

      expect(error).toContain('redirect.pdf');
      expect(
        cdp
          .sent()
          .filter(
            command =>
              command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
          )
          .map(command => [command.method, command.params?.['requestId']])
      ).toStrictEqual([
        ['Fetch.continueResponse', 'redirect-1'],
        ['Fetch.failRequest', 'redirect-2'],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('continues a redirect response whose headers look like a file and fails the followed response', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/start`,
          networkId: 'net-redirect-attachment',
          requestId: 'redirect-attachment-1',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="redirect-hop.pdf"' },
            { name: 'Content-Type', value: 'application/octet-stream' },
            { name: 'Location', value: `${MAIN_ORIGIN}/final.pdf` },
          ],
          responseStatusCode: 302,
        });
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/final.pdf`,
          networkId: 'net-redirect-attachment',
          requestId: 'redirect-attachment-2',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="final.pdf"' },
            { name: 'Content-Type', value: 'application/pdf' },
          ],
          responseStatusCode: 200,
        });

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/redirect` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(
      cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => [command.method, command.params?.['requestId']])
    ).toStrictEqual([
      ['Fetch.continueResponse', 'redirect-attachment-1'],
      ['Fetch.failRequest', 'redirect-attachment-2'],
    ]);
    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
      result: { ok: false },
    });
    const error =
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';

    expect(error).toContain('final.pdf');
    expect(error).not.toContain('redirect-hop.pdf');
  });

  it('names every download stopped while no intercept call was active', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    for (const [requestId, url, filename] of [
      ['delayed-a', `${MAIN_ORIGIN}/a.pdf`, 'a.pdf'],
      ['delayed-b', `${FRAME_ORIGIN}/b.pdf`, 'b.pdf'],
    ] as const) {
      cdp.emit('Fetch.requestPaused', {
        documentURL: url,
        networkId: `net-${requestId}`,
        requestId,
        responseHeaders: [
          { name: 'Content-Disposition', value: `attachment; filename="${filename}"` },
          { name: 'Content-Type', value: 'application/pdf' },
        ],
        responseStatusCode: 200,
      });
    }

    await Promise.resolve();

    const reported = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(reported).toMatchObject({
      afterAction: true,
      kind: 'needs_permission',
      result: { ok: false },
    });
    expect(reported.kind === 'needs_permission' ? reported.items : []).toStrictEqual([
      { class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download },
      { class: 'sensitive', origin: FRAME_ORIGIN, reason: SENSITIVE_REASON.download },
    ]);
    const error =
      reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : '';

    expect(error).toContain('a.pdf');
    expect(error).toContain('b.pdf');
  });

  it('bounds the delayed-stop queue and keeps the newest entries', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    for (let index = 0; index < 70; index += 1) {
      const name = `file-${String(index).padStart(2, '0')}.pdf`;

      // The same late file twice must not take two queue slots.
      for (let repeat = 0; repeat < (index === 0 ? 2 : 1); repeat += 1) {
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${MAIN_ORIGIN}/${name}`,
          networkId: `net-${index}-${repeat}`,
          requestId: `late-${index}-${repeat}`,
          responseHeaders: [
            { name: 'Content-Disposition', value: `attachment; filename="${name}"` },
            { name: 'Content-Type', value: 'application/pdf' },
          ],
          responseStatusCode: 200,
        });
      }
    }

    await Promise.resolve();

    const reported = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });
    const error =
      reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : '';

    expect(error).toContain('file-69.pdf');
    expect(error).toContain('file-06.pdf');
    expect(error).not.toContain('file-00.pdf');
    expect(error).not.toContain('file-05.pdf');
  });

  it('answers a pause that lands while Fetch.disable is still in flight', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const disableGate = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.disable': async () => {
        await disableGate.promise;

        return {};
      },
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    vi.useFakeTimers();

    try {
      const closing = runtime.closeSession({ sessionHandle: 'session-1' });

      for (let turn = 0; turn < 20; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- let the disarm transition reach its Fetch.disable round trip
        await Promise.resolve();
      }
      expect(cdp.commands()).toContain('Fetch.disable');

      cdp.emit('Fetch.requestPaused', {
        documentURL: `${MAIN_ORIGIN}/during.pdf`,
        networkId: 'net-during',
        requestId: 'during-disable',
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="during.pdf"' },
          { name: 'Content-Type', value: 'application/pdf' },
        ],
        responseStatusCode: 200,
      });
      for (let turn = 0; turn < 10; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- let the pause listener run while Fetch.disable is still pending
        await Promise.resolve();
      }

      expect(
        cdp
          .sent()
          .filter(command => command.method === 'Fetch.failRequest')
          .map(command => command.params?.['requestId'])
      ).toContain('during-disable');

      disableGate.resolve();
      await closing;

      cdp.emit('Fetch.requestPaused', {
        documentURL: `${MAIN_ORIGIN}/after.pdf`,
        networkId: 'net-after',
        requestId: 'after-disable',
        responseHeaders: [
          { name: 'Content-Disposition', value: 'attachment; filename="after.pdf"' },
          { name: 'Content-Type', value: 'application/pdf' },
        ],
        responseStatusCode: 200,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(
        cdp
          .sent()
          .filter(command => command.method === 'Fetch.failRequest')
          .map(command => command.params?.['requestId'])
      ).not.toContain('after-disable');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses to arm an interceptor for a call whose session closed during preflight', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parked = false;

    cdp.setHandlers({
      'Page.getFrameTree': async () => {
        if (!parked) {
          parked = true;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return {
          frameTree: {
            childFrames: [],
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
          },
        };
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await preflightReached.promise;
    // The session closes while the call is parked before armTabInterceptor: the snapshot misses the interceptor.
    await runtime.closeSession({ sessionHandle: 'session-1' });
    preflightGate.resolve();
    const outcome = await pending;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Fetch.enable');
    expect(cdp.commands()).not.toContain('Page.navigate');

    cdp.emit('Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/closed.pdf`,
      networkId: 'net-closed',
      requestId: 'closed-session',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="closed.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
      responseStatusCode: 200,
    });
    await Promise.resolve();

    expect(
      cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => command.params?.['requestId'])
    ).not.toContain('closed-session');
  });

  it('does not arm an interceptor for a caller disposed while the call is in preflight', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parked = false;

    cdp.setHandlers({
      'Page.getFrameTree': async () => {
        if (!parked) {
          parked = true;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return {
          frameTree: {
            childFrames: [],
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
          },
        };
      },
    });

    const caller = agent();
    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller,
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await preflightReached.promise;
    runtime.disposeCaller(caller);
    preflightGate.resolve();
    const outcome = await pending;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Fetch.enable');
    expect(cdp.commands()).not.toContain('Page.navigate');

    cdp.emit('Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/disposed.pdf`,
      networkId: 'net-disposed',
      requestId: 'disposed-session',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="disposed.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
      responseStatusCode: 200,
    });
    await Promise.resolve();

    expect(
      cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => command.params?.['requestId'])
    ).not.toContain('disposed-session');
  });

  it('keeps a later call registered when an earlier call unregisters again', () => {
    const registry = createSessionAbortRegistry();
    const firstAborted = vi.fn();
    const secondAborted = vi.fn();
    const unregisterFirst = registry.register('session-1', firstAborted);

    unregisterFirst();
    registry.register('session-1', secondAborted);
    unregisterFirst();
    registry.abortAll('session-1');

    expect(firstAborted).not.toHaveBeenCalled();
    expect(secondAborted).toHaveBeenCalledWith();
  });

  it('treats unregistering the same callback as a one-shot operation', () => {
    const registry = createSessionAbortRegistry();
    const aborted = vi.fn();
    const keepAlive = vi.fn();
    const unregister = registry.register('session-1', aborted);

    registry.register('session-1', keepAlive);
    unregister();
    registry.register('session-1', aborted);
    unregister();
    registry.abortAll('session-1');

    expect(aborted).toHaveBeenCalledWith();
  });

  it('forgets idle session incarnations once the registry grows past its limit', () => {
    const registry = createSessionIncarnationRegistry(() => true, 2);

    expect(registry.rotate('session-1')).toBe(0);
    registry.rotate('session-2');
    registry.rotate('session-3');

    expect(registry.has('session-1')).toBe(false);
    expect(registry.current('session-1')).toBe(0);
    expect(registry.has('session-2')).toBe(true);
    expect(registry.has('session-3')).toBe(true);
  });

  it('keeps an incarnation while its session still has work', () => {
    const busy = new Set(['session-1']);
    const registry = createSessionIncarnationRegistry(session => !busy.has(session), 2);

    expect(registry.rotate('session-1')).toBe(0);
    registry.rotate('session-2');
    registry.rotate('session-3');

    expect(registry.has('session-1')).toBe(true);
    expect(registry.current('session-1')).toBe(1);
    expect(registry.has('session-2')).toBe(false);

    busy.delete('session-1');
    registry.rotate('session-4');

    expect(registry.has('session-1')).toBe(false);
  });

  it('drops released tabs when their session or tab ends', () => {
    const registry = createReleasedInterceptorTabs(() => false);

    registry.release('session-1', TAB_ID);
    registry.release('session-1', 8);
    registry.release('session-2', TAB_ID);
    expect(registry.isReleased('session-1', TAB_ID)).toBe(true);

    registry.forgetTab(TAB_ID);
    expect(registry.isReleased('session-1', TAB_ID)).toBe(false);
    expect(registry.isReleased('session-2', TAB_ID)).toBe(false);
    expect(registry.isReleased('session-1', 8)).toBe(true);

    registry.forgetSession('session-1');
    expect(registry.isReleased('session-1', 8)).toBe(false);
  });

  it('aborts a call whose session closes while its interceptor is being enabled', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const enableGate = Promise.withResolvers<void>();
    const enableReached = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.enable': async () => {
        enableReached.resolve();
        await enableGate.promise;

        return {};
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await enableReached.promise;
    const closing = runtime.closeSession({ sessionHandle: 'session-1' });
    enableGate.resolve();
    const outcome = await pending;

    await closing;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Page.navigate');
    expect(cdp.commands()).toContain('Fetch.disable');
  });

  it('releases the interceptor a call enables after its tab leaves the session group', async () => {
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      tabGroups: controller,
    });
    const enableGate = Promise.withResolvers<void>();
    const enableReached = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.enable': async () => {
        enableReached.resolve();
        await enableGate.promise;

        return {};
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await enableReached.promise;
    const revoking = runtime.noteTabGroupUpdated(TAB_ID, -1);
    enableGate.resolve();
    const outcome = await pending;

    await revoking;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Page.navigate');
    expect(cdp.commands()).toContain('Fetch.disable');
  });

  it('refuses a call on a session that closed before the call began', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    await runtime.closeSession({ sessionHandle: 'session-1' });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Page.navigate');
    expect(cdp.commands()).not.toContain('Fetch.enable');
  });

  it('refuses a call arriving while its session close is still winding down', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    const disableReached = Promise.withResolvers<void>();
    const disableGate = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.disable': async () => {
        disableReached.resolve();
        await disableGate.promise;

        return {};
      },
    });

    const closing = runtime.closeSession({ sessionHandle: 'session-1' });
    await disableReached.promise;

    const during = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(during).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands().filter(method => method === 'Page.navigate')).toHaveLength(1);

    disableGate.resolve();
    await closing;
  });

  it('keeps a reopened session interceptor armed when an aborted call settles later', async () => {
    const otherTabId = 8;
    const firstTab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const otherTab: BrowserTabInfo = {
      id: otherTabId,
      title: 'Other',
      url: `${MAIN_ORIGIN}/other`,
    };
    const tabsApi: BrowserTabsApi = {
      get: async tabId => (tabId === otherTabId ? otherTab : firstTab),
      query: async () => [firstTab, otherTab],
    };
    const { cdp, runtime } = await createHarness({ downloadsGranted: false, tabsApi });

    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: otherTabId });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parked = false;

    cdp.setHandlers({
      'Page.getFrameTree': async (_params, target) => {
        if (target?.tabId === TAB_ID && !parked) {
          parked = true;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
      },
    });

    const aborted = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await preflightReached.promise;
    await runtime.closeSession({ sessionHandle: 'session-1' });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Reopened',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: otherTabId });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/other` },
      caller: agent(),
      tabId: otherTabId,
      toolName: 'browser_navigate',
    });

    preflightGate.resolve();
    const outcome = await aborted;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });

    cdp.emitOn(otherTabId, 'Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/later.pdf`,
      networkId: 'net-reopened',
      requestId: 'reopened-pause',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="later.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
      responseStatusCode: 200,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      cdp
        .sent()
        .filter(command => command.method === 'Fetch.failRequest')
        .map(command => command.params?.['requestId'])
    ).toContain('reopened-pause');
  });

  it('leaves another session interceptor armed when a closed call settles after reopen', async () => {
    const otherTabId = 8;
    const firstTab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const otherTab: BrowserTabInfo = {
      id: otherTabId,
      title: 'Other',
      url: `${MAIN_ORIGIN}/other`,
    };
    const tabsApi: BrowserTabsApi = {
      get: async tabId => (tabId === otherTabId ? otherTab : firstTab),
      query: async () => [firstTab, otherTab],
    };
    const { cdp, runtime } = await createHarness({ downloadsGranted: false, tabsApi });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-2',
      title: 'Other',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-2', tabId: otherTabId });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parked = false;

    cdp.setHandlers({
      'Page.getFrameTree': async (_params, target) => {
        if (target?.tabId === TAB_ID && !parked) {
          parked = true;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
      },
    });

    const aborted = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await preflightReached.promise;
    await runtime.closeSession({ sessionHandle: 'session-1' });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Reopened',
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/other` },
      caller: agent('session-2'),
      tabId: otherTabId,
      toolName: 'browser_navigate',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: otherTabId });

    preflightGate.resolve();
    const outcome = await aborted;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });

    cdp.emitOn(otherTabId, 'Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/other-session.pdf`,
      networkId: 'net-other-session',
      requestId: 'other-session-pause',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="other-session.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
      responseStatusCode: 200,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(
      cdp
        .sent()
        .filter(command => command.method === 'Fetch.failRequest')
        .map(command => command.params?.['requestId'])
    ).toContain('other-session-pause');
  });

  it('keeps disarming a closed session interceptor after its handle reopens', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parked = false;

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });
    expect(cdp.commands()).toContain('Fetch.enable');
    expect(cdp.commands()).not.toContain('Fetch.disable');

    cdp.setHandlers({
      'Page.getFrameTree': async () => {
        if (!parked) {
          parked = true;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return frameTreePayload(`${MAIN_ORIGIN}/dashboard`);
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await preflightReached.promise;
    await runtime.closeSession({ sessionHandle: 'session-1' });
    // The close deferred disarming while the call was active; reopening the handle must not lose that deferral.
    expect(cdp.commands()).not.toContain('Fetch.disable');
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Reopened',
    });
    preflightGate.resolve();

    const outcome = await pending;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).toContain('Fetch.disable');
  });

  it('stops a disposed call whose reachability probe resolves after its handle reopens', async () => {
    const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };
    const probeReached = Promise.withResolvers<void>();
    const probeGate = Promise.withResolvers<void>();
    let park = false;
    let parked = false;
    const tabsApi: BrowserTabsApi = {
      get: async () => {
        if (park && !parked) {
          parked = true;
          probeReached.resolve();
          await probeGate.promise;
        }

        return tab;
      },
      query: async () => [tab],
    };
    const { cdp, runtime } = await createHarness({ downloadsGranted: false, tabsApi });
    const caller = agent();

    park = true;

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller,
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await probeReached.promise;
    runtime.disposeCaller(caller);
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Reopened',
    });
    probeGate.resolve();

    const outcome = await pending;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Fetch.enable');
    expect(cdp.commands()).not.toContain('Page.navigate');
  });

  it('admits a session call after its browser caller is disposed while the session stays live', async () => {
    const { runtime } = await createHarness();

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });
    runtime.disposeCaller(agent());

    const next = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(next).toMatchObject({ kind: 'result', result: { ok: true } });
  });

  it('releases the stale debugger when its session closes during restore', async () => {
    const { persistence, store } = createInterceptPersistence();
    store.set(RESPONSE_INTERCEPT_STATE_KEY, {
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
      late: {},
    });
    const tab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const tabGate = Promise.withResolvers<void>();
    const tabReached = Promise.withResolvers<void>();
    let parked = false;
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        if (tabId === TAB_ID && !parked) {
          parked = true;
          tabReached.resolve();
          await tabGate.promise;
        }

        return tab;
      },
      query: async () => [tab],
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });

    await tabReached.promise;
    const closing = runtime.closeSession({ sessionHandle: 'session-1' });
    tabGate.resolve();
    await closing;

    expect(cdp.detachedTabs()).toContain(TAB_ID);
    expect(cdp.commands()).not.toContain('Fetch.enable');
  });

  it('releases the stale debugger when its caller is disposed during restore', async () => {
    const { persistence, store } = createInterceptPersistence();
    store.set(RESPONSE_INTERCEPT_STATE_KEY, {
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
      late: {},
    });
    const tab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const tabGate = Promise.withResolvers<void>();
    const tabReached = Promise.withResolvers<void>();
    let parked = false;
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        if (tabId === TAB_ID && !parked) {
          parked = true;
          tabReached.resolve();
          await tabGate.promise;
        }

        return tab;
      },
      query: async () => [tab],
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });

    await tabReached.promise;
    runtime.disposeCaller(agent());
    tabGate.resolve();

    for (let turn = 0; turn < 20; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- let hydration and the dispose sweep settle
      await Promise.resolve();
    }

    expect(cdp.detachedTabs()).toContain(TAB_ID);
    expect(cdp.commands()).not.toContain('Fetch.enable');
  });

  it('releases the stale debugger when a close overlaps restore and the handle reopens', async () => {
    const { persistence, store } = createInterceptPersistence();
    store.set(RESPONSE_INTERCEPT_STATE_KEY, {
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
      late: {},
    });
    const tab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const tabGate = Promise.withResolvers<void>();
    const tabReached = Promise.withResolvers<void>();
    let parked = false;
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        if (tabId === TAB_ID && !parked) {
          parked = true;
          tabReached.resolve();
          await tabGate.promise;
        }

        return tab;
      },
      query: async () => [tab],
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });

    await tabReached.promise;
    const closing = runtime.closeSession({ sessionHandle: 'session-1' });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Reopened',
    });
    tabGate.resolve();
    await closing;

    expect(cdp.detachedTabs()).toContain(TAB_ID);
    expect(cdp.commands()).not.toContain('Fetch.enable');
  });

  it('keeps the stored interceptor record when hydration cannot read it', async () => {
    let writes = 0;
    const persistence: ResponseInterceptPersistence = {
      read: async () => {
        throw new Error('storage read failed');
      },
      write: async () => {
        writes += 1;
      },
    };
    const { runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
    });

    await runtime.suspend();

    expect(writes).toBe(0);
  });

  it('keeps the stored interceptor record when restoring it fails', async () => {
    const { persistence, store } = createInterceptPersistence();
    const stored = {
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
      late: {
        'session-1': [{ filename: 'deferred.pdf', url: `${MAIN_ORIGIN}/deferred.pdf` }],
      },
    };
    store.set(RESPONSE_INTERCEPT_STATE_KEY, stored);
    let permissionReads = 0;
    const { runtime } = await createHarness({
      downloadsGranted: false,
      downloadsResolver: () => {
        permissionReads += 1;

        if (permissionReads === 1) {
          throw new Error('permission read failed');
        }
      },
      responseInterceptPersistence: persistence,
      share: false,
    });

    await runtime.suspend();

    expect(store.get(RESPONSE_INTERCEPT_STATE_KEY)).toStrictEqual(stored);
  });

  it('coalesces interceptor writes blocked during a sweep and waits for the final snapshot', async () => {
    const store = new Map<typeof RESPONSE_INTERCEPT_STATE_KEY, unknown>();
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    let blocked = false;
    let writes = 0;
    const persistence: ResponseInterceptPersistence = {
      read: async () => ({
        armed: [
          { ownerSession: 'session-1', tabId: TAB_ID },
          { ownerSession: 'session-1', tabId: TAB_ID + 1 },
        ],
        late: {},
      }),
      write: async state => {
        writes += 1;

        if (!blocked) {
          blocked = true;
          reached.resolve();
          await gate.promise;
        }

        store.set(RESPONSE_INTERCEPT_STATE_KEY, structuredClone(state));
      },
    };
    const tabs = [TAB_ID, TAB_ID + 1].map(id => ({
      id,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    }));
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        const tab = tabs.find(entry => entry.id === tabId);

        if (tab === undefined) {
          throw new Error(`No tab with id: ${String(tabId)}.`);
        }

        return tab;
      },
      query: async () => tabs,
    };
    const { runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });

    await reached.promise;

    let suspended = false;
    const suspending = (async (): Promise<void> => {
      await runtime.suspend();
      suspended = true;
    })();

    await Promise.resolve();
    await runtime.disposeTab(TAB_ID);
    await Promise.resolve();
    expect(suspended).toBe(false);

    gate.resolve();
    await suspending;

    expect(suspended).toBe(true);
    expect(store.get(RESPONSE_INTERCEPT_STATE_KEY)).toStrictEqual({
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID + 1 }],
      late: {},
    });
    expect(writes).toBe(2);
  });

  it('restores an armed interceptor after a worker restart and reports its delayed stop', async () => {
    const { persistence, store } = createInterceptPersistence();
    const first = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
    });

    await first.runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    first.cdp.emit('Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/persisted.pdf`,
      networkId: 'net-persisted',
      requestId: 'persisted-1',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="persisted.pdf"' },
        { name: 'Content-Type', value: 'application/pdf' },
      ],
      responseStatusCode: 200,
    });
    await Promise.resolve();
    await first.runtime.suspend();

    expect(store.get(RESPONSE_INTERCEPT_STATE_KEY)).toMatchObject({
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
    });

    const second = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
    });
    const reported = await second.runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(reported).toMatchObject({
      afterAction: true,
      kind: 'needs_permission',
      result: { ok: false },
    });
    const error =
      reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : '';

    expect(error).toContain('persisted.pdf');
    expect(second.cdp.commands()).toContain('Fetch.enable');
  });

  it('disarms an idle interceptor before the worker sleeps and wakes it on the next call', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    vi.useFakeTimers();

    try {
      const navigate = runtime.runTool({
        agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
        arguments: { url: `${MAIN_ORIGIN}/dashboard` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

      await vi.advanceTimersByTimeAsync(INTERCEPT_START_GRACE_MS + INTERCEPT_POLL_MS * 2);
      const navigated = await navigate;
      expect(navigated).toMatchObject({ kind: 'result', result: { ok: true } });
      expect(cdp.commands()).not.toContain('Fetch.disable');

      await vi.advanceTimersByTimeAsync(INTERCEPT_IDLE_DISARM_MS);
      for (let turn = 0; turn < 20; turn += 1) {
        // eslint-disable-next-line no-await-in-loop -- let the idle disarm finish its Fetch.disable round trip
        await Promise.resolve();
      }
      expect(cdp.commands()).toContain('Fetch.disable');

      const snapshot = await runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

      expect(snapshot.kind).toBe('result');
      expect(cdp.commands().filter(method => method === 'Fetch.enable')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the tab response interceptor when the agent session closes or the tab is disposed', async () => {
    const closing = await createHarness({ downloadsGranted: false });
    const navigate = (runtime: BrowserRuntime) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
        },
        arguments: { url: `${MAIN_ORIGIN}/dashboard` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    await expect(navigate(closing.runtime)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
    expect(closing.cdp.commands()).not.toContain('Fetch.disable');
    await closing.runtime.closeSession({ sessionHandle: 'session-1' });
    expect(closing.cdp.commands()).toContain('Fetch.disable');

    const disposed = await createHarness({ downloadsGranted: false });

    await expect(navigate(disposed.runtime)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
    expect(disposed.cdp.commands()).not.toContain('Fetch.disable');
    await disposed.runtime.disposeTab(TAB_ID);
    expect(disposed.cdp.commands()).toContain('Fetch.disable');

    const callerDisposed = await createHarness({ downloadsGranted: false });

    await expect(navigate(callerDisposed.runtime)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
    expect(callerDisposed.cdp.commands()).not.toContain('Fetch.disable');
    callerDisposed.runtime.disposeCaller(agent());

    for (let turn = 0; turn < 20; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- let the session sweep reach its Fetch.disable round trip
      await Promise.resolve();
    }

    expect(callerDisposed.cdp.commands()).toContain('Fetch.disable');
  });

  it('releases the tab response interceptor when a panel runs on the tab or permission is granted', async () => {
    const panelFixture = await createHarness({ downloadsGranted: false });
    const navigate = (runtime: BrowserRuntime) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
        },
        arguments: { url: `${MAIN_ORIGIN}/dashboard` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    await navigate(panelFixture.runtime);
    expect(panelFixture.cdp.commands()).not.toContain('Fetch.disable');

    const panelOutcome = await panelFixture.runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panel(),
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'browser_evaluate',
    });

    expect(panelOutcome.kind).toBe('result');
    expect(panelFixture.cdp.commands()).toContain('Fetch.disable');

    const downloads = createFakeDownloads();
    const granted: { downloads?: BrowserDownloadsApi } = {};
    const grantFixture = await createHarness({ downloadsResolver: () => granted.downloads });

    await navigate(grantFixture.runtime);
    expect(grantFixture.cdp.commands()).not.toContain('Fetch.disable');

    const { api } = downloads;
    granted.downloads = api;

    const snapshot = await grantFixture.runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(snapshot.kind).toBe('result');
    expect(grantFixture.cdp.commands()).toContain('Fetch.disable');
  });

  it('fails a download response and reports the file by the name the response asked for', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        // The browser pauses the response that would become a file, before any byte reaches the disk.
        cdp.emit('Fetch.requestPaused', {
          requestId: 'interception-1',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="report.txt"' },
            { name: 'Content-Type', value: 'text/plain' },
          ],
          responseStatusCode: 200,
        });

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/download` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    // The response is failed, never continued: continuing it would write the file the human never approved.
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    expect(answers).toStrictEqual([['Fetch.failRequest', 'interception-1']]);

    // Without the optional permission no approval can be redeemed, so the text names the file and the grant.
    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : ''
    ).toContain('report.txt');
    // The token is offered only where it can be spent: without `downloads` nothing can honour it.
    expect(outcome.kind === 'needs_permission' ? outcome.stepToken : 'unexpected').toBeUndefined();
  });

  it('continues a pdf document response, which is a page Chrome renders rather than a file', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.navigate': () => {
        cdp.emit('Fetch.requestPaused', {
          requestId: 'interception-2',
          responseHeaders: [{ name: 'Content-Type', value: 'application/pdf' }],
          responseStatusCode: 200,
        });

        return { frameId: 'main' };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/file.pdf` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(
      cdp
        .sent()
        .filter(
          command =>
            command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
        )
        .map(command => [command.method, command.params?.['requestId']])
    ).toStrictEqual([['Fetch.continueResponse', 'interception-2']]);
    // A rendered document is a page load, and it answers as one.
    expect(outcome).toMatchObject({ kind: 'result', result: { ok: true } });
  });

  it('reports a blob download, which no response can stop, as possibly saved', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // No network response exists for a blob: the announcement is the only thing that names the file.
        cdp.emit('Browser.downloadWillBegin', {
          guid: 'blob-1',
          suggestedFilename: 'blob.txt',
          url: 'blob:https://app.example.com/6f1a',
        });

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#export' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    const message =
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';

    // Honest, not a claim that nothing was written: the file may exist under the name the page gave it.
    expect(message).toContain('blob.txt');
    expect(message).toContain('may have been saved');
  });

  it('stops a file whose response only its bytes give away, and shows a text page', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const bodies = new Map([
      ['archive', btoa('PK\u0003\u0004\u0000\u0000')],
      ['page', btoa('<!doctype html><title>Report</title>')],
    ]);

    cdp.setHandlers({
      'Fetch.getResponseBody': params => ({
        base64Encoded: true,
        body: bodies.get(String(params?.['requestId'])) ?? '',
      }),
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          for (const requestId of bodies.keys()) {
            cdp.emit('Fetch.requestPaused', {
              documentURL: `${MAIN_ORIGIN}/${requestId}`,
              requestId,
              responseHeaders: [],
              responseStatusCode: 200,
            });
          }
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    const answers = cdp
      .sent()
      .filter(({ method }) => ['Fetch.continueResponse', 'Fetch.failRequest'].includes(method))
      .map(({ method, params }) => `${method} ${String(params?.['requestId'])}`);

    expect(answers.toSorted()).toStrictEqual([
      'Fetch.continueResponse page',
      'Fetch.failRequest archive',
    ]);
    expect(JSON.stringify(outcome)).toContain('archive');
  });

  it('reports a stop that outlasted its call under the file’s origin, not as the running call’s own', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    const fileOrigin = 'https://files.example.com';
    const body = Promise.withResolvers<Record<string, unknown>>();
    const failed = Promise.withResolvers<void>();
    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    cdp.setHandlers({
      'Fetch.failRequest': () => {
        failed.resolve();

        return {};
      },
      'Fetch.getResponseBody': () => body.promise,
    });
    await click();
    // The first call left its interceptor armed; its download pauses here and its body is still on the way.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        cdp.emit('Fetch.requestPaused', {
          documentURL: `${fileOrigin}/archive`,
          requestId: 'archive',
          responseHeaders: [],
          responseStatusCode: 200,
        });

        return {};
      },
    });
    await expect(click()).resolves.toMatchObject({ kind: 'result' });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': async () => {
        body.resolve({ base64Encoded: true, body: btoa('PK\u0003\u0004\u0000\u0000') });
        await failed.promise;

        return {};
      },
    });

    // The running call carries the session's late report. As its own stop, the file would be named under the tab's origin.
    const carried = await click();

    expect(carried).toMatchObject({
      items: [{ class: 'sensitive', origin: fileOrigin, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(JSON.stringify(carried)).toContain('archive');
  });

  it('guards a popup whose opener went idle before it opened', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    vi.useFakeTimers();

    try {
      const clicked = runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

      await vi.advanceTimersByTimeAsync(INTERCEPT_START_GRACE_MS + INTERCEPT_POLL_MS * 2);
      await clicked;
      await vi.advanceTimersByTimeAsync(INTERCEPT_IDLE_DISARM_MS * 2);
      expect(cdp.commands()).toContain('Fetch.disable');

      await runtime.noteTabCreated(8, TAB_ID);
      await vi.advanceTimersByTimeAsync(0);
      expect(
        cdp.sent().filter(({ method, tabId }) => method === 'Fetch.enable' && tabId === 8)
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops the file a popup opens with, before the popup has run any call', async () => {
    const tabsApi: BrowserTabsApi = {
      get: async tabId => ({ id: tabId, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` }),
      query: async () => [{ id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` }],
    };
    const { cdp, runtime } = await createHarness({ downloadsGranted: false, tabsApi });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    await runtime.noteTabCreated(8, TAB_ID);
    await fastWaitFor(() => {
      expect(cdp.sent().some(({ method, tabId }) => method === 'Fetch.enable' && tabId === 8)).toBe(
        true
      );
    });

    cdp.emitOn(8, 'Fetch.requestPaused', {
      documentURL: `${MAIN_ORIGIN}/invoice.pdf`,
      requestId: 'popup-1',
      responseHeaders: [
        { name: 'Content-Disposition', value: 'attachment; filename="invoice.pdf"' },
      ],
      responseStatusCode: 200,
    });

    await fastWaitFor(() => {
      expect(
        cdp
          .sent()
          .some(
            ({ method, params }) =>
              method === 'Fetch.failRequest' && params?.['requestId'] === 'popup-1'
          )
      ).toBe(true);
    });
  });

  /** An interceptor record the worker has not read until `read` is called; it names no tab. */
  const createUnreadInterceptRecord = () => {
    const gate = Promise.withResolvers<void>();
    const persistence: ResponseInterceptPersistence = {
      read: async () => {
        await gate.promise;

        return { armed: [], late: {} };
      },
      write: async () => {},
    };

    return {
      persistence,
      read: () => {
        gate.resolve();
      },
    };
  };
  const fetchCommandsOf = (cdp: FakeCdp, tabId: number): readonly string[] =>
    cdp
      .sent()
      .filter(entry => entry.tabId === tabId && entry.method.startsWith('Fetch.'))
      .map(entry => entry.method);

  it('guards a popup before the stored interceptor record is read, until the record clears its opener', async () => {
    const record = createUnreadInterceptRecord();
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: record.persistence,
    });

    await runtime.noteTabCreated(8, TAB_ID);
    await fastWaitFor(() => {
      expect(fetchCommandsOf(cdp, 8)).toStrictEqual(['Fetch.enable']);
    });

    record.read();
    await fastWaitFor(() => {
      expect(fetchCommandsOf(cdp, 8)).toContain('Fetch.disable');
    });
  });

  it.each([
    ['already read', true],
    ['still being read', false],
  ])('drops a guarded popup whose opener is gone, groups %s', async (_name, readFirst) => {
    const record = createUnreadInterceptRecord();
    const checked = Promise.withResolvers<void>();
    const sessionsRead = Promise.withResolvers<PersistedTabGroupSession[]>();
    const readSessions = () => {
      sessionsRead.resolve([
        { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
      ]);
    };
    const tabGroups = createBrowserTabGroupController({
      api: {},
      persistence: { read: () => sessionsRead.promise, write: async () => {} },
    });
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: record.persistence,
      share: false,
      tabGroups,
      tabsApi: {
        get: async tabId => {
          if (tabId === TAB_ID) {
            await checked.promise;
            throw new Error(`No tab with id: ${String(tabId)}.`);
          }

          return { id: tabId, title: 'Popup', url: `${MAIN_ORIGIN}/invoice` };
        },
        query: async () => [],
      },
    });

    if (readFirst) {
      readSessions();
      await tabGroups.restore();
    }

    const noted = runtime.noteTabCreated(8, TAB_ID);

    readSessions();
    // The guard is on before the stored tabs are checked.
    await fastWaitFor(() => {
      expect(fetchCommandsOf(cdp, 8)).toStrictEqual(['Fetch.enable']);
    });

    checked.resolve();
    await noted;

    expect(cdp.attachedTabs()).not.toContain(8);
    expect(runtime.listSessions()[0]?.tabs).toStrictEqual([]);
  });

  it('sets up nothing for a popup that closed before its session was known', async () => {
    const record = createUnreadInterceptRecord();
    const sessionsRead = Promise.withResolvers<PersistedTabGroupSession[]>();
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: record.persistence,
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: { read: () => sessionsRead.promise, write: async () => {} },
      }),
    });
    const noted = runtime.noteTabCreated(8, TAB_ID);

    await runtime.disposeTab(8);
    sessionsRead.resolve([
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ]);
    await noted;
    record.read();
    await runtime.suspend();

    expect(cdp.sent().filter(entry => entry.tabId === 8)).toStrictEqual([]);
    expect(runtime.listSessions()[0]?.tabs).toStrictEqual([TAB_ID]);
  });

  it('leaves no tab listener behind when the optional permission is missing', async () => {
    const created = new Set<(tab: { readonly id?: number }) => void>();
    const tabsApi: BrowserTabsApi = {
      get: async () => ({ id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` }),
      onCreated: {
        addListener: listener => created.add(listener),
        removeListener: listener => created.delete(listener),
      },
      query: async () => [{ id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` }],
    };
    const { cdp, runtime } = await createHarness({ downloadsGranted: false, tabsApi });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    // The response interceptor is the guard, so nothing subscribes to the item stream it cannot read.
    await expect(click()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(created.size).toBe(0);
    expect(cdp.commands()).not.toContain('Fetch.disable');
  });

  it('runs a download call unguarded once with the approval token, then burns it', async () => {
    const { cdp, runtime } = await createHarness();
    // Chrome names every download with its own guid, so each click's announcement is a new download.
    let announced = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        announced += 1;
        cdp.emit('Browser.downloadWillBegin', {
          guid: `download-9-${String(announced)}`,
          suggestedFilename: 'invoice.pdf',
          url: `${MAIN_ORIGIN}/invoice.pdf`,
        });

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click([]);
    const token = expectStepToken(refused);

    const approved = await click([token]);

    // The next identical call runs with the guard off and keeps its download.
    expect(approved.kind).toBe('result');
    expect(cdp.downloadsDenied()).toBe(1);

    const replay = await click([token]);

    expect(replay).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    expect(cdp.downloadsDenied()).toBe(2);
  });

  it('leaves a download another tab or the user started alone', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          // The user's own download in another tab: another tab id and another referrer.
          downloads.emit({ id: 77, referrer: `${MAIN_ORIGIN}/elsewhere`, tabId: TAB_ID + 1 });
          downloads.emit({ id: 78, referrer: `${MAIN_ORIGIN}/other-page` });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // Nothing was cancelled and nothing was refused: the call started no download of its own.
    expect(outcome.kind).toBe('result');
    expect([downloads.cancelled, downloads.erased]).toStrictEqual([[], []]);
  });

  it('leaves another tab\u2019s download of the navigate\u2019s destination alone', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({
      'Page.navigate': () => {
        // The same attachment in the user's own tab: the url matches this navigate's destination, the tab does not.
        downloads.emit({
          finalUrl: `${MAIN_ORIGIN}/invoice.pdf`,
          id: 79,
          tabId: TAB_ID + 1,
          url: `${MAIN_ORIGIN}/invoice.pdf`,
        });

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/invoice.pdf` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    // The url alone is not ownership: nothing of another tab's is cancelled or reported as this call's.
    expect(outcome.kind).toBe('result');
    expect([downloads.cancelled, downloads.erased]).toStrictEqual([[], []]);
  });

  it('cancels a download a tab this call opened started, and leaves the session\u2019s other tabs alone', async () => {
    const downloads = createFakeDownloads();
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };
    const tabsApi: BrowserTabsApi = {
      get: async () => tab,
      onCreated: {
        addListener: listener => {
          openedListeners.push(listener);
        },
        removeListener: listener => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [tab],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });
    // A second tab the session holds before the call: the user shared it, so its downloads are the user's.
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID + 4 });
    const opened = (id: number, openerTabId?: number): void => {
      for (const listener of openedListeners) {
        listener(openerTabId === undefined ? { id } : { id, openerTabId });
      }
    };
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // A click is a press and a release; the browser opens the tab and names each download once.
        if (emitting) {
          emitting = false;
          // A link with a target opens a tab this call owns; the session's own tab is not this call's.
          opened(TAB_ID + 3, TAB_ID);
          downloads.emit({ id: 64, tabId: TAB_ID + 3 });
          downloads.emit({ id: 65, tabId: TAB_ID + 4 });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    // Only the tab this call opened is the call's; the listener does not outlive the call either.
    expect([downloads.cancelled, openedListeners.length]).toStrictEqual([[64], 0]);
  });

  it('arms the download guard for a select-option call', async () => {
    const { cdp, runtime } = await createHarness();

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#export', values: ['pdf'] },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_select_option',
    });

    // The call runs with downloads denied: an export-style `change` handler is cancelled like a click.
    expect([cdp.downloadsDenied(), cdp.downloadsRestored()]).toStrictEqual([1, 1]);
  });

  it('carries a browser_drop retry through upload and download approvals', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let dropping = false;

    cdp.setHandlers({
      // The file this call starts is created while its own command runs.
      'Input.dispatchDragEvent': () => {
        if (dropping) {
          dropping = false;
          downloads.emit({ id: 61, tabId: TAB_ID, url: `${MAIN_ORIGIN}/report.txt` });
        }

        return {};
      },
    });

    const drop = (sensitive: readonly string[], args: Record<string, unknown>) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: args,
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_drop',
      });

    const refused = await drop([], { paths: ['/tmp/receipt.pdf'], target: '#zone' });

    expect(refused).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.fileUpload }],
      kind: 'needs_permission',
    });
    expect(cdp.downloadsDenied()).toBe(0);

    // The retry runs one download guard, so the file it starts is stopped and named.
    dropping = true;
    const guarded = await drop([expectStepToken(refused)], {
      paths: ['/tmp/receipt.pdf'],
      target: '#zone',
    });

    expect(guarded).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(downloads.cancelled).toStrictEqual([61]);

    // The download approval that refusal issues allows the same drop to run on its retry:
    // The file it starts again is kept instead of stopped.
    dropping = true;
    const approved = await drop([expectStepToken(guarded)], {
      paths: ['/tmp/receipt.pdf'],
      target: '#zone',
    });

    expect(approved.kind).toBe('result');
    expect(approved.kind === 'result' ? approved.result.ok : false).toBe(true);
    expect(downloads.cancelled).toStrictEqual([61]);
    expect(cdp.sent().filter(entry => entry.method === 'Input.dispatchDragEvent')).toHaveLength(6);
  });

  it('runs a side-panel drop that carries MIME-typed data without upload approval', async () => {
    const { cdp, runtime } = await createHarness({ share: false });

    const dropped = await runtime.runTool({
      arguments: { data: { 'text/plain': 'x' }, target: '#zone' },
      caller: panel(),
      tabId: TAB_ID,
      toolName: 'kilo_browser_drop',
    });

    expect(dropped.kind).toBe('result');
    expect(dropped.kind === 'result' ? dropped.result.ok : false).toBe(true);
    expect(cdp.sent().filter(entry => entry.method === 'Input.dispatchDragEvent')).toHaveLength(3);
  });

  it('runs a drop that carries page data under the ordinary act rule', async () => {
    const { cdp, runtime } = await createHarness();

    const dropped = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { data: { 'text/plain': 'x' }, target: '#zone' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_drop',
    });

    expect(dropped.kind).toBe('result');
    expect(cdp.downloadsDenied()).toBe(1);
  });

  it('cancels the download whose referrer is this tab\u2019s page', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          downloads.emit({ id: 42, referrer: `${MAIN_ORIGIN}/dashboard` });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    expect(downloads.cancelled).toStrictEqual([42]);
  });

  it('asks for approval for a download the browser created after the click returned', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let announcing = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (announcing) {
          announcing = false;
          // The item is created once the click's own command has returned, so the stream never names it in time.
          // By the time the guard looks for it, the small file is already complete.
          downloads.record({
            filename: '/home/me/Downloads/report.txt',
            id: 47,
            state: 'complete',
            tabId: TAB_ID,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The model must be told a download happened, and the file the browser finished before the cancel is deleted.
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    expect(downloads.removed).toStrictEqual([47]);
  });

  it('deletes a download it stopped while the browser was still writing it', async () => {
    const downloads = createFakeDownloads({ cancelRejects: true });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let announcing = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (announcing) {
          announcing = false;
          downloads.record({
            filename: '/home/me/Downloads/slow.bin',
            id: 48,
            state: 'in_progress',
            tabId: TAB_ID,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The call reports the download and answers; the file that lands is deleted after the call, not inside it.
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });

    await fastWaitFor(
      () => {
        expect(downloads.removed).toStrictEqual([48]);
      },
      { timeout: 4000 }
    );
  });

  it('deletes the file of a download that completed before the cancel', async () => {
    const downloads = createFakeDownloads({ cancelRejects: true });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          downloads.emit({
            filename: '/home/me/Downloads/report.txt',
            id: 43,
            state: 'complete',
            tabId: TAB_ID,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // `cancel` lost the race: `removeFile` deletes the file and `erase` drops the history entry; the call still reports the real stop.
    expect([downloads.removed, downloads.erased]).toStrictEqual([[43], [{ id: 43 }]]);
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
  });

  it('names a file it could not delete instead of claiming it was removed', async () => {
    const downloads = createFakeDownloads({ cancelRejects: true, removeRejects: true });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          // The file finished before the cancel and the browser refuses to delete it, so the guard has to admit it.
          downloads.emit({
            filename: '/home/me/Downloads/report.txt',
            id: 44,
            state: 'complete',
            tabId: TAB_ID,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The call is still refused as a sensitive step, and the refusal names the file the browser kept.
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    const message =
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : '';
    expect(message).toContain('report.txt');
    expect(message).not.toContain('Nothing was changed');
    expect(downloads.removed).toStrictEqual([]);
  });

  it('deletes a file whose cancel resolved but whose item finished first', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          // `cancel` resolves for an item that already completed; only its terminal state proves a file exists.
          downloads.emit({
            filename: '/home/me/Downloads/report.txt',
            id: 46,
            state: 'complete',
            tabId: TAB_ID,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect([downloads.cancelled, downloads.removed, downloads.erased]).toStrictEqual([
      [46],
      [46],
      [{ id: 46 }],
    ]);
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
  });

  it('returns without a settle window and still deletes a download that starts late', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The click started nothing, so the call pays no wait; the guard stays armed briefly for a late item.
    expect([outcome.kind, downloads.live()]).toStrictEqual(['result', 1]);

    downloads.emit({ id: 71, tabId: TAB_ID });

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([71]);
    });
  });

  it('ends an earlier call\u2019s linger when its session tab leaves the group', async () => {
    const downloads = createFakeDownloads();
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    expect(downloads.live()).toBe(1);

    await runtime.noteTabGroupUpdated(TAB_ID, -1);

    expect(downloads.live()).toBe(0);
  });

  it('does not arm a linger when its tab leaves the session group during the call', async () => {
    const downloads = createFakeDownloads();
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
    });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let parked = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': async () => {
        if (!parked) {
          parked = true;
          reached.resolve();
          await release.promise;
        }

        return {};
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    await reached.promise;
    const revoking = runtime.noteTabGroupUpdated(TAB_ID, -1);
    release.resolve();

    await expect(pending).resolves.toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    await revoking;
    expect(downloads.live()).toBe(0);
  });

  it('keeps the file of an approved repeat that starts inside an earlier call\u2019s linger', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const pending: { id: number | undefined } = { id: undefined };

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // A click is a press and a release; the browser names the download once, while the command is in flight.
        if (pending.id !== undefined) {
          downloads.emit({
            filename: '/home/me/Downloads/report.txt',
            id: pending.id,
            tabId: TAB_ID,
          });
          pending.id = undefined;
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    // A guarded click that starts nothing leaves its listener armed for a late download.
    await click();
    expect(downloads.live()).toBe(1);

    // The next call starts inside that window, and its own guard refuses the download it started.
    pending.id = 72;
    const refused = await click();

    expect(refused).toMatchObject({ afterAction: true, kind: 'needs_permission' });

    // The approved repeat starts inside the earlier call's window too: its file must be nobody's to cancel.
    pending.id = 73;
    const approved = await click([expectStepToken(refused)]);

    expect(approved.kind).toBe('result');
    // Only the refused call's file was cancelled, and no file was deleted: one file remains, the approved one.
    expect([downloads.cancelled, downloads.removed]).toStrictEqual([[72], []]);
  });

  it('reports a download the tab announced after the click’s own command returned', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const announcing: { pending: boolean } = { pending: true };

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (announcing.pending) {
          announcing.pending = false;
          // The tab names the download a moment after the click's own command returned, before the item exists.
          cdp.emit('Browser.downloadWillBegin', {
            guid: 'download-77',
            suggestedFilename: 'report.txt',
            url: `${MAIN_ORIGIN}/report.txt`,
          });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The call reports what it caused even though the item itself is created after it answered.
    expect(outcome).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    expect(downloads.cancelled).toStrictEqual([]);

    downloads.emit({ id: 77, tabId: TAB_ID });

    // The listener it left behind deletes the file that lands, so nothing is kept unapproved.
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([77]);
    });
  });

  it('still deletes a late file that lands after the call, when no later call interrupts', async () => {
    // `cancel` is too late for an item the browser already finished, so only a deleted file proves the guard acted.
    const downloads = createFakeDownloads({ cancelRejects: true });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect([outcome.kind, downloads.live()]).toStrictEqual(['result', 1]);

    downloads.emit({
      filename: '/home/me/Downloads/late.bin',
      id: 75,
      state: 'complete',
      tabId: TAB_ID,
    });

    await fastWaitFor(() => {
      expect(downloads.removed).toStrictEqual([75]);
    });
  });

  it('leaves an earlier call\u2019s linger on duty when a read starts, and reports the download it stops', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    await click();

    const first = await shot();

    // A read arms no guard of its own, and it must not drop the earlier one's duty either: the listener still
    // Runs, so a download the click started that lands late is still deleted.
    expect(first.kind).toBe('result');
    expect(downloads.live()).toBe(1);

    // The download the click started lands after the read answered: the linger cancels it, and the next call on
    // The tab tells the model rather than letting a deleted file vanish silently.
    downloads.emit({ id: 76, tabId: TAB_ID });

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([76]);
    });

    const reported = await shot();

    // The next call reports the download the linger stopped, so the model can approve it with a step token.
    expect(reported).toMatchObject({
      afterAction: true,
      kind: 'needs_permission',
      stepToken: expectStepToken(reported),
    });
  });

  /**
   * Runs one call while the fake clock advances: every window a guard keeps is a
   * timer, so a call that waits on one only settles after the clock moves.
   */
  const runTimed = async (
    call: Promise<BrowserToolRunOutcome>,
    ms = 300
  ): Promise<BrowserToolRunOutcome> => {
    await vi.advanceTimersByTimeAsync(ms);

    return call;
  };

  it('reports a download that lands after the click on the very next call, whatever tool it is', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    // The fixture's attachment response is delayed: the browser creates the item after the click has answered.
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      const clicked = await runTimed(click());

      // The click started nothing it could see: it answers plainly and leaves the linger on duty.
      expect(clicked.kind).toBe('result');

      // 1.5 s later the response arrives and the browser creates the download, inside the linger's window.
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({ filename: '/home/me/Downloads/report.txt', id: 91, tabId: TAB_ID });
      await vi.advanceTimersByTimeAsync(0);
      expect(downloads.cancelled).toStrictEqual([91]);

      // The very next call reports it, whatever tool it is, and does not run: the report is its answer.
      await vi.advanceTimersByTimeAsync(900);
      const before = cdp.commands().length;
      const reported = await runTimed(shot());

      expect(reported).toMatchObject({
        afterAction: true,
        items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
        kind: 'needs_permission',
        result: {
          error:
            "The click on '#pay' started a download of report.txt, which was stopped: downloading a file needs your approval. Repeat that click after the download is approved to receive the file.",
          ok: false,
        },
      });
      // A refusal without a token leaves the human nothing to approve: this throws when it has none.
      expectStepToken(reported);
      // The read never reached the page: an unanswered download is the whole answer.
      expect(cdp.commands()).toHaveLength(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds a late download\u2019s token to the click that started it, not to the call that reported it', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    /** The replayed click's own download, created while its command runs. */
    let inCall: number | null = null;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (inCall !== null) {
          const id = inCall;

          inCall = null;
          downloads.emit({ id, tabId: TAB_ID });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({ id: 92, tabId: TAB_ID });
      await vi.advanceTimersByTimeAsync(900);

      const reported = await runTimed(shot());
      const stepToken = expectStepToken(reported);

      // Repeating the click — the step the report named — runs unguarded: the token is bound to it.
      const approved = await runTimed(click([stepToken]));

      // The guard never denied downloads on the repeat, so the token really bought this one unguarded run.
      expect([approved.kind, cdp.downloadsDenied(), downloads.cancelled]).toStrictEqual([
        'result',
        1,
        [92],
      ]);

      // The token was burned, so the identical click again is guarded: its own download is cancelled.
      inCall = 94;

      const again = await runTimed(click([stepToken]));

      expect(again).toMatchObject({ afterAction: true, kind: 'needs_permission' });
      expect(downloads.cancelled).toStrictEqual([92, 94]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds a late download of a sensitive step to the element its retry will carry', async () => {
    const downloads = createFakeDownloads();
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: () => {},
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    /** Set before the retry, so the click starts the one file the reported approval buys. */
    let replay = false;

    // A submit inside a form that holds a payment field: the gate classifies this click on `#pay`.
    cdp.setProbe({ fields: [], paymentFormSubmit: true });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed' && replay) {
          replay = false;
          hold.handle({ id: 93, referrer: dashboard, url }, () => {});
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    const sensitiveRefusal = await click();

    expect(sensitiveRefusal).toMatchObject({
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.cardFormSubmit }],
      kind: 'needs_permission',
    });

    const stepToken = expectStepToken(sensitiveRefusal);
    const approvedStep = await click([stepToken]);

    expect(approvedStep.kind).toBe('result');

    // The browser creates the file after the approved step answered, so no guard of its own saw it.
    hold.handle({ id: 92, referrer: dashboard, url }, () => {});

    const reported = await shot();
    const downloadToken = expectStepToken(reported);

    // The reported token binds the element the gate classified, so the repeat is the same approval, not a new ask.
    replay = true;

    const approved = await click([downloadToken]);

    if (approved.kind !== 'result') {
      throw new Error(
        `expected the element-bound token to redeem, got ${JSON.stringify(approved)} from ${JSON.stringify(reported)}`
      );
    }

    // The late file was the linger's; the retry's own file is the one the reported approval bought.
    expect(downloads.cancelled).toStrictEqual([92]);
  });

  it('redeems a late download approval on the step it was issued for', async () => {
    const downloads = createFakeDownloads();
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: () => {},
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    /** The pay frame's field is sensitive; every node of the tab's own document is an ordinary one. */
    const passwordProbe = { fields: [{ kind: 'password' }], paymentFormSubmit: false };
    const plainProbe = { fields: [], paymentFormSubmit: false };
    // The pay frame's tree gives node 31 an interactive role, so a snapshot surfaces it as the ref `e31`.
    const payTree = {
      nodes: [
        { childIds: ['2'], nodeId: '1', role: { value: 'RootWebArea' } },
        {
          backendDOMNodeId: 31,
          name: { value: 'Card number' },
          nodeId: '2',
          role: { value: 'textbox' },
        },
      ],
    };
    // One isolated world per frame, so the ownership probe can tell which document holds a node.
    const worlds = new Map<number, string>();
    let nextWorld = 3;
    /** Set before the retry, so that one repeat starts the file its approval buys. */
    let replay = false;

    cdp.setHandlers({
      'Accessibility.getFullAXTree': params => {
        const { frameId } = params ?? {};

        return frameId === 'f1' ? payTree : MAIN_TREE;
      },
      'DOM.resolveNode': params => {
        const requested = params?.['backendNodeId'] ?? params?.['nodeId'];
        const backendNodeId = typeof requested === 'number' ? String(requested) : 'none';
        const contextId = params?.['executionContextId'];
        const world = typeof contextId === 'number' ? (worlds.get(contextId) ?? 'main') : 'main';

        return { object: { objectId: `obj-${backendNodeId}-${world}` } };
      },
      'Input.dispatchMouseEvent': params => {
        // A drag is one press and one release: only the press can start the file, and only the retry's press does.
        if (params?.['type'] === 'mousePressed' && replay) {
          replay = false;
          hold.handle({ id: 94, referrer: dashboard, url }, () => {});
        }

        return {};
      },
      'Page.createIsolatedWorld': params => {
        const frameId = typeof params?.['frameId'] === 'string' ? params['frameId'] : 'main';
        const executionContextId = nextWorld;

        nextWorld += 1;
        worlds.set(executionContextId, frameId);

        return { executionContextId };
      },
      'Runtime.callFunctionOn': params => {
        const declaration = params?.['functionDeclaration'];
        const objectId = typeof params?.['objectId'] === 'string' ? params['objectId'] : '';
        const [backendNodeId = 'none', world = 'main'] = objectId.split('-').slice(1);
        // The gate's ownership probe: node 31 is the pay frame's field, every other node the tab's document.
        const nodeFrame = backendNodeId === '31' ? 'f1' : 'main';

        return {
          result: {
            value:
              typeof declaration === 'string' && declaration.includes('ownerDocument')
                ? nodeFrame === world
                : JSON.stringify(backendNodeId === '31' ? passwordProbe : plainProbe),
          },
        };
      },
    });

    const grants: readonly BrowserGrant[] = [
      readGrant,
      actGrant,
      { class: 'read', origin: FRAME_ORIGIN },
      { class: 'act', origin: FRAME_ORIGIN },
    ];

    const drag = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: grants, sensitive: [...sensitive] },
        arguments: { endTarget: 'e31', startTarget: 'e2' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_drag',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: grants },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    // The refs the drag targets: `e2` in the tab's own document, `e31` in the pay frame.
    const snapshot = await shot();

    expect(snapshot.kind).toBe('result');

    const refusedStep = await drag([]);

    expect(refusedStep).toMatchObject({
      items: [{ class: 'sensitive', origin: FRAME_ORIGIN, reason: SENSITIVE_REASON.password }],
      kind: 'needs_permission',
    });

    // The step's approval runs the drag, and that run starts no file of its own.
    const approvedStep = await drag([expectStepToken(refusedStep)]);

    expect([approvedStep.kind, downloads.cancelled]).toStrictEqual(['result', []]);

    // The file lands after the approved step answered, so the next call is the one that reports it.
    hold.handle({ id: 92, referrer: dashboard, url }, () => {});

    await fastWaitFor(() => {
      expect(hold.tracked(92)?.kind).toBe('blocked');
    });

    const reported = await shot();
    const downloadToken = expectStepToken(reported);

    // The refusal names the origin of the call it answers; the approval it issues binds the origin the gate classified.
    expect(reported).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });

    // The approval the refusal issued redeems on the repeat, which is what its binding buys.
    replay = true;

    const retried = await drag([downloadToken]);

    expect(retried.kind).toBe('result');

    // The late file was the hold's; the retry's own file is the one the reported approval kept.
    expect(downloads.cancelled).toStrictEqual([92]);
    expect(hold.needOf('session-1')).toMatchObject({ itemId: 94, kind: 'spent' });
  });

  it('keeps the file an approved click starts after it answered, and guards the next identical call', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    /** The next click's own download, created while its command runs. */
    let inCall: number | null = null;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (inCall !== null) {
          const id = inCall;

          inCall = null;
          downloads.emit({ id, startTime: new Date(Date.now()).toISOString(), tabId: TAB_ID });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    vi.useFakeTimers();

    try {
      // 1. A guarded click starts a download that only arrives 1.5 s after the call answered.
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({ id: 101, tabId: TAB_ID });
      await vi.advanceTimersByTimeAsync(100);

      // 2. The next call reports it, and its token is bound to the click.
      const reported = await runTimed(click([]));
      const stepToken = expectStepToken(reported);

      expect(reported).toMatchObject({ afterAction: true, kind: 'needs_permission' });

      // 3. The approved repeat keeps the file it starts late: it answers, the file lands in the late window.
      const approved = await runTimed(click([stepToken]));

      expect(approved.kind).toBe('result');

      await vi.advanceTimersByTimeAsync(1400);
      downloads.emit({ id: 102, startTime: new Date(Date.now()).toISOString(), tabId: TAB_ID });
      await vi.advanceTimersByTimeAsync(0);

      // The approved repeat ran unguarded and its late file was never cancelled or deleted: exactly one is kept.
      expect([cdp.downloadsDenied(), downloads.cancelled, downloads.removed]).toStrictEqual([
        1,
        [101],
        [],
      ]);

      // 4. The identical call again, with the burned token, is guarded: its own download is cancelled.
      inCall = 103;

      const reguarded = await runTimed(click([stepToken]));

      expect(reguarded).toMatchObject({ afterAction: true, kind: 'needs_permission' });
      expect(downloads.cancelled).toStrictEqual([101, 103]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards a late download’s approved repeat, keeping its one file and reporting a second', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    const invoice = `${MAIN_ORIGIN}/invoice.pdf`;
    /** How many times the button was really pressed: the reporting call never runs the tool. */
    let presses = 0;
    let events = 0;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // A click is a press and a release; counting presses keeps the mapping independent of that pair.
        const press = events % 2 === 0;

        events += 1;

        if (press) {
          presses += 1;
        }

        // The second real press is the approved repeat: its page starts the file the human approved plus a second.
        // The approved file's url is regenerated with a fresh query, as a page that counts its clicks does.
        if (press && presses === 2) {
          downloads.emit({ id: 102, tabId: TAB_ID, url: `${invoice}?click=2` });
          downloads.emit({ id: 103, tabId: TAB_ID, url: `${MAIN_ORIGIN}/statement.pdf` });
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    vi.useFakeTimers();

    try {
      // 1. A guarded click answers, and its download only arrives 1.5 s later: the linger stops it.
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({ id: 101, tabId: TAB_ID, url: invoice });
      await vi.advanceTimersByTimeAsync(100);
      expect(downloads.cancelled).toStrictEqual([101]);

      // 2. The next call reports it and runs nothing: its token names the file the approval buys.
      const dispatchesBeforeReport = cdp
        .commands()
        .filter(method => method === 'Input.dispatchMouseEvent').length;
      const reported = await runTimed(click());
      const stepToken = expectStepToken(reported);

      expect(reported).toMatchObject({ afterAction: true, kind: 'needs_permission' });
      // The reporting call is not a second click: the button was pressed once so far, and this call pressed it never.
      expect(presses).toBe(1);
      expect(cdp.commands().filter(method => method === 'Input.dispatchMouseEvent')).toHaveLength(
        dispatchesBeforeReport
      );

      // 3. The approved repeat runs guarded and is the call that presses the button: only the second file is
      // Stopped, so exactly one file is kept and the second is reported on this very call.
      const approved = await runTimed(click([stepToken]));

      if (approved.kind !== 'needs_permission') {
        throw new Error(`expected the second file to be reported, got ${JSON.stringify(approved)}`);
      }

      // Two presses, one stop of the approved file (102 is untouched), nothing deleted, and a refusal that says the
      // Earlier call's step is what to repeat.
      expect({
        afterAction: approved.afterAction,
        cancelled: downloads.cancelled,
        presses,
        removed: downloads.removed,
      }).toStrictEqual({
        afterAction: true,
        cancelled: [101, 103],
        presses: 2,
        removed: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues a download at its announcement, so the very next call reports it before the item exists', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    // The click starts nothing it can see; the tab announces the download a second and a half later, and the item
    // Exists only after that.
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    vi.useFakeTimers();

    try {
      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        })
      );

      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'download-late',
        suggestedFilename: 'report.txt',
        url: `${MAIN_ORIGIN}/report.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // A call in between answers without waiting: the announcement alone already names the step and the file, so it
      // Needs no clock. Advancing the default 300 ms here would pass the linger's own 2 s window, and the item below
      // Would land with no guard on duty.
      const reported = await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: {},
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_snapshot',
        }),
        0
      );

      expect(reported).toMatchObject({
        afterAction: true,
        kind: 'needs_permission',
        result: {
          error:
            "The click on '#pay' started a download of report.txt, which was stopped: downloading a file needs your approval. Repeat that click after the download is approved to receive the file.",
          ok: false,
        },
        stepToken: expectStepToken(reported),
      });

      // The item the announcement promised appears later, and the guard stops it: the file is never kept.
      downloads.emit({ id: 121, tabId: TAB_ID, url: `${MAIN_ORIGIN}/report.txt` });
      await vi.advanceTimersByTimeAsync(0);

      expect([downloads.cancelled, downloads.removed]).toStrictEqual([[121], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a late file it could not delete as kept, not as stopped', async () => {
    const downloads = createFakeDownloads({ cancelRejects: true, removeRejects: true });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());

      // The file lands inside the guard's window, but the browser had already written it and will not delete it: the
      // Report must repeat that outcome instead of claiming the file was stopped and deleted.
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({
        filename: '/home/me/Downloads/late.bin',
        id: 81,
        state: 'complete',
        tabId: TAB_ID,
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(900);

      const reported = await runTimed(shot(), 0);

      expect(reported).toMatchObject({
        afterAction: true,
        kind: 'needs_permission',
        result: {
          error:
            "The click on '#pay' started a download of late.bin, which was stopped: downloading a file needs your approval. Repeat that click after the download is approved to receive the file. The browser had already saved late.bin before the download could be stopped.",
          ok: false,
        },
      });
      expectStepToken(reported);
      // Only a delete that never happened leaves the file: the report names it instead of hiding it.
      expect(downloads.removed).toStrictEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves an earlier linger\u2019s announcement to the step that started it, and reports it once', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = (target: string) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click('#pay'));

      // The tab names a download after that call answered, while the guard it left behind is still watching.
      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-1',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // The next guarded call started nothing of its own: it reports the earlier download and names that click, so
      // The repeat it asks for is the one the model already ran and not itself. It answers without advancing the
      // Clock past the guard's window, which is still what stops the file that lands next.
      const reported = await runTimed(click('#other'), 0);

      expect(reported).toMatchObject({ afterAction: true, kind: 'needs_permission' });

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${reported.kind}`);
      }

      expect(reported.result.ok ? '' : reported.result.error).toContain(
        "The click on '#pay' started a download of late.txt"
      );
      expectStepToken(reported);
      // Its own download never happened: the call refused before it ran.
      expect(downloads.cancelled).toStrictEqual([]);

      // The item the announcement promised lands later and is stopped exactly once; the call after is plain, so the
      // File was not named a second time.
      downloads.emit({ id: 131, tabId: TAB_ID, url: `${MAIN_ORIGIN}/late.txt` });
      await vi.advanceTimersByTimeAsync(0);

      expect(downloads.cancelled).toStrictEqual([131]);

      const plain = await runTimed(shot(), 400);

      expect(plain.kind).toBe('result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a searched item on the record it already reported, without naming the file a second time', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      // The tab names a download after that call answered: its record is open, and no file exists yet.
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'already-named',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // The next call reports that announcement: from here the file is the model's, and no later call may name it.
      const reported = await runTimed(click(), 0);

      expect(reported.kind).toBe('needs_permission');

      // The browser creates the item, and only the search finds it: it links to the record that was already reported,
      // Whose settlement must leave that record reported rather than turning it back into a second refusal.
      downloads.record({ id: 141, tabId: TAB_ID, url: `${MAIN_ORIGIN}/late.txt` });

      const plain = await runTimed(shot(), 0);

      expect([plain.kind, downloads.cancelled]).toStrictEqual(['result', [141]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an agent\u2019s late download for its own session when the panel reads the tab', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        })
      );
      runtime.releaseTab({ caller: agent(), tabId: TAB_ID });
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-panel',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // A read from the panel can start nothing, so it must neither end the guard nor take the model's report.
      const panelRead = await runTimed(
        runtime.runTool({
          arguments: {},
          caller: panel(),
          tabId: TAB_ID,
          takeOver: true,
          toolName: 'browser_snapshot',
        }),
        0
      );

      expect(panelRead.kind).toBe('result');
      runtime.releaseTab({ caller: panel(), tabId: TAB_ID });

      // The file the click started lands after the panel read: the guard the panel left alone still stops it.
      downloads.emit({ id: 141, tabId: TAB_ID, url: `${MAIN_ORIGIN}/late.txt` });
      await vi.advanceTimersByTimeAsync(0);

      expect(downloads.cancelled).toStrictEqual([141]);

      // The session's first call after the take-over re-reads the page; the report waits for the call after it.
      await expect(runTimed(shot(), 0)).resolves.toStrictEqual({
        kind: 'result',
        result: { error: TAB_TAKEN_ERROR, ok: false },
      });

      const reported = await runTimed(shot(), 0);

      expect(reported).toMatchObject({
        afterAction: true,
        kind: 'needs_permission',
        result: { ok: false },
      });
      expectStepToken(reported);
    } finally {
      vi.useRealTimers();
    }
  });

  it('says a stopped download needs approval instead of claiming it already had one', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    vi.useFakeTimers();

    try {
      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        })
      );
      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-words',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      const reported = await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: {},
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_snapshot',
        }),
        0
      );

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${reported.kind}`);
      }

      const message = reported.result.ok ? '' : reported.result.error;

      // The stop happened before any approval: the text must say so, because the CLI prints "Approved." only after
      // The human grants, and a contradiction there would tell the model the download was already approved.
      expect(message).toContain('which was stopped: downloading a file needs your approval.');
      expect(message).toContain(
        'Repeat that click after the download is approved to receive the file.'
      );
      expect(message).not.toContain('Approved.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds a late refusal to the click that started the file, not the call carrying it', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    vi.useFakeTimers();

    try {
      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        })
      );
      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-step',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // A read carries the news. The CLI stores a step token under the call it read it from, so the need has to
      // Name the click itself, or the repeated click would be refused for a token it never bound.
      const reported = await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: {},
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_snapshot',
        }),
        0
      );

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${reported.kind}`);
      }

      expect(reported.step).toStrictEqual({
        argumentsHash: hashBrowserToolArguments({ target: '#pay' }),
        tool: 'browser_click',
      });
      // Never the carrying call's own name: a token bound to it approves a step that started nothing.
      expect(reported.step?.argumentsHash).not.toBe(hashBrowserToolArguments({}));
    } finally {
      vi.useRealTimers();
    }
  });

  it('names browser_tabs new as the step, and its approved repeat navigates the tab it opened', async () => {
    const downloads = createFakeDownloads();
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 6;
    let navigating = true;
    // The file the approved repeat keeps, as the browser reports it once it is written.
    downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 72 });

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        // The browser opens the tab, so the call owns it.
        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: `${MAIN_ORIGIN}/report.txt`, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    // The navigate answers with an aborted load, and the guarded one names the download it started.
    cdp.setHandlers({
      'Page.navigate': () => {
        if (navigating) {
          navigating = false;
          downloads.emit({ id: 71, tabId: newTab });
        }

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const openTab = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_tabs',
      });

    const guarded = await openTab([]);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    // The token binds the call the model made, and the tab never opens at the destination.
    expect(guarded.step).toStrictEqual({
      argumentsHash: hashBrowserToolArguments({ action: 'new', url }),
      tool: 'browser_tabs',
    });
    expect([created.length, created[0]?.['url'], downloads.cancelled]).toStrictEqual([
      1,
      'about:blank',
      [71],
    ]);

    const approved = await openTab([expectStepToken(guarded)]);

    // The approved repeat navigates the tab the refused step opened — that tab, at that url — not the caller's.
    // The last navigate is the repeat's: the guarded call's own navigate came first.
    expect(cdp.sent().findLast(command => command.method === 'Page.navigate')).toStrictEqual({
      method: 'Page.navigate',
      params: { url },
      tabId: newTab,
      url,
    });
    // No second tab, and the kept file is the result.
    expect([created.length, downloads.cancelled]).toStrictEqual([1, [71]]);
    expect(
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : ''
    ).toContain('report.txt: The file was downloaded; the page did not change.');
  });

  it('answers an approved repeat with the navigation result of the tab it drove', async () => {
    const downloads = createFakeDownloads();
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 6;
    const landing = 'https://accounts.example.org/login';
    let navigates = 0;
    /**
     * The opened tab's url, as the browser reports it: the step's destination until the repeat's navigation commits,
     * then the url that navigation landed on.
     */
    let tabUrl = `${MAIN_ORIGIN}/report.txt`;

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        // The browser opens the tab, so the call owns it.
        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: tabUrl, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    // The step's navigate answers with an aborted load and names the download it started; the approved repeat's
    // Navigate loads a page, so no file exists for the approval to claim and the result is the page it landed on.
    cdp.setHandlers({
      'Page.navigate': () => {
        navigates += 1;

        if (navigates === 1) {
          downloads.emit({ id: 71, tabId: newTab, url });

          return { errorText: 'net::ERR_ABORTED' };
        }

        return { frameId: 'main' };
      },
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const openTab = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_tabs',
      });

    const guarded = await openTab([]);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    expect([created.length, created[0]?.['url'], downloads.cancelled]).toStrictEqual([
      1,
      'about:blank',
      [71],
    ]);

    // The repeat's navigation commits on the url it loaded, so the frame tree and the tab the browser reports both
    // Show where the repeat settled.
    cdp.setFrameUrl(landing);
    tabUrl = landing;

    // The repeat runs on a later instant than the file the guarded call created: a download search's window is
    // Millisecond-granular, so the two calls only stay apart if the clock does. Only `Date` is faked, so every guard
    // Window still runs on the real timers it waits with.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 1000);

    try {
      const approved = await openTab([expectStepToken(guarded)]);

      expect(approved).toMatchObject({
        from: MAIN_ORIGIN,
        kind: 'origin_changed',
        to: 'https://accounts.example.org',
      });
      // The repeat navigated the tab the refused step opened, not the caller's, and it opened no second tab.
      expect(cdp.sent().findLast(command => command.method === 'Page.navigate')).toStrictEqual({
        method: 'Page.navigate',
        params: { url },
        tabId: newTab,
        url,
      });
      expect([created.length, downloads.cancelled]).toStrictEqual([1, [71]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers an approved repeat on its approved destination with the browser's refusal", async () => {
    const downloads = createFakeDownloads();
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 6;
    // The opened tab's url, as the browser reports it: the step's destination, which the repeat stays on when the
    // Browser refuses its file instead of loading a page.
    const tabUrl = `${MAIN_ORIGIN}/report.txt`;

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        // The browser opens the tab, so the call owns it.
        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: tabUrl, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    // The step's navigate answers with an aborted load and names the download it started; the approved repeat stays on
    // Its approved destination, so no page changed and the browser's own limiter is what refused the file.
    let navigates = 0;

    cdp.setHandlers({
      'Page.navigate': () => {
        navigates += 1;

        if (navigates === 1) {
          downloads.emit({ id: 71, tabId: newTab, url });

          return { errorText: 'net::ERR_ABORTED' };
        }

        return { frameId: 'main' };
      },
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const openTab = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_tabs',
      });

    const guarded = await openTab([]);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    expect([created.length, created[0]?.['url'], downloads.cancelled]).toStrictEqual([
      1,
      'about:blank',
      [71],
    ]);

    const approved = await openTab([expectStepToken(guarded)]);

    // The tab never left the origin the call was approved for, so the answer is the browser's download refusal with
    // The step token a repeat needs, not a navigation result that would hide it.
    expect(approved.kind).toBe('needs_permission');
    expect(approved.kind === 'needs_permission' && !approved.result.ok).toBe(true);
    expect(
      approved.kind === 'needs_permission' && !approved.result.ok ? approved.result.error : ''
    ).toContain(DOWNLOAD_BLOCKED_BY_BROWSER_ERROR);
    expect(approved.kind === 'needs_permission' ? approved.stepToken !== undefined : false).toBe(
      true
    );
    expect([created.length, downloads.cancelled]).toStrictEqual([1, [71]]);
  });

  it('leaves a later download of the same url alone when the record for it is stale', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      // The click leaves an announcement behind, which the next call reports: the record keeps its url.
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'stale',
        suggestedFilename: 'same.bin',
        url: `${MAIN_ORIGIN}/same.bin`,
      });
      await vi.advanceTimersByTimeAsync(0);

      const carried = await runTimed(shot(), 0);

      expect(carried.kind).toBe('needs_permission');

      // Long after that window an approved repeat downloads the same url again and the browser writes a file.
      await vi.advanceTimersByTimeAsync(10_000);
      downloads.record({
        id: 161,
        startTime: new Date(Date.now()).toISOString(),
        tabId: TAB_ID,
        url: `${MAIN_ORIGIN}/same.bin`,
      });

      const after = await runTimed(shot(), 400);

      // The stale record speaks only for its own window: the approved file stays where the human kept it.
      expect(after.kind).toBe('result');
      expect([downloads.cancelled, downloads.removed]).toStrictEqual([[], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the file an approved call started alone, under an older record for the same url', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      // The guarded click leaves an announcement record behind, reported by the very next call.
      await runTimed(click([]));
      await vi.advanceTimersByTimeAsync(1500);
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'approved',
        suggestedFilename: 'same.bin',
        url: `${MAIN_ORIGIN}/same.bin`,
      });
      await vi.advanceTimersByTimeAsync(0);

      const carried = await runTimed(shot(), 0);

      // The approved repeat runs with its downloads approved, and the browser writes the file it was for.
      await runTimed(click([expectStepToken(carried)]));
      downloads.record({
        id: 170,
        startTime: new Date(Date.now()).toISOString(),
        tabId: TAB_ID,
        url: `${MAIN_ORIGIN}/same.bin`,
      });

      const after = await runTimed(shot(), 400);

      // The approval is the file's owner: the older record may not delete it or report it as stopped.
      expect([after.kind, downloads.cancelled, downloads.removed]).toStrictEqual([
        'result',
        [],
        [],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a late download the search finds without a tab, by the page that started it', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      // The click stops nothing and leaves its window open on the tab whose page is the guard's.
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      // The browser reports the file without a tab: only the referrer ties it to this call's page.
      downloads.record({
        id: 91,
        // The guard tab's page, as the tab reported it when the guard armed.
        referrer: `${MAIN_ORIGIN}/dashboard`,
        startTime: new Date(Date.now()).toISOString(),
        url: `${MAIN_ORIGIN}/late.bin`,
      });

      const reported = await runTimed(shot(), 400);

      expect(reported.kind).toBe('needs_permission');
      expect(downloads.cancelled).toStrictEqual([91]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a tab-less download on the tab that owns it when an earlier matching tab does not', async () => {
    const downloads = createFakeDownloads();
    // Both tabs sit on the same page, so the item's referrer matches both and only the second one holds it.
    const secondTab = TAB_ID + 14;
    const tabAt = (id: number) => ({
      id,
      title: 'Example',
      url: `${MAIN_ORIGIN}/report.txt`,
      windowId: 1,
    });
    const tabsApi: BrowserTabsApi = {
      get: async (id: number) => tabAt(id),
      query: async () => [tabAt(TAB_ID), tabAt(secondTab)],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      share: false,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: secondTab });

    let clicks = 0;
    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        clicks += 1;

        if (clicks === 1) {
          // The first tab announces a file the browser never creates, and stops another: a record, and no watch.
          cdp.emit('Browser.downloadWillBegin', {
            guid: 'first',
            suggestedFilename: 'announced.bin',
            url: `${MAIN_ORIGIN}/announced.bin`,
          });
          downloads.emit({ id: 81, tabId: TAB_ID, url: `${MAIN_ORIGIN}/one.bin` });
        }

        return {};
      },
    });

    const click = (tabId: number, target: string) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target },
        caller: agent(),
        tabId,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      // The first tab leaves a record for another url and no watch; the second leaves a watch and no record.
      await runTimed(click(TAB_ID, '#first'));
      await runTimed(click(secondTab, '#second'));

      // The browser reports the file without a tab: the page ties it to both tabs, and only the second owns it.
      downloads.record({
        id: 90,
        referrer: `${MAIN_ORIGIN}/report.txt`,
        startTime: new Date(Date.now()).toISOString(),
        url: `${MAIN_ORIGIN}/late.bin`,
      });

      const reported = await runTimed(shot(), 0);

      // The file is stopped, and the step the report asks to repeat is the second tab's own call.
      expect([
        reported.kind,
        downloads.cancelled.includes(90),
        reported.kind === 'needs_permission' ? reported.step : undefined,
      ]).toStrictEqual([
        'needs_permission',
        true,
        { argumentsHash: hashBrowserToolArguments({ target: '#second' }), tool: 'browser_click' },
      ]);

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${reported.kind}`);
      }

      expect(reported.result.ok ? '' : reported.result.error).toContain('late.bin');
    } finally {
      vi.useRealTimers();
    }
  });

  it('links a tab-less download to the record that named it, though a newer watch sits on another tab', async () => {
    const downloads = createFakeDownloads();
    // Both tabs sit on the same page, so the item's referrer matches both.
    const secondTab = TAB_ID + 14;
    const tabAt = (id: number) => ({
      id,
      title: 'Example',
      url: `${MAIN_ORIGIN}/report.txt`,
      windowId: 1,
    });
    const tabsApi: BrowserTabsApi = {
      get: async (id: number) => tabAt(id),
      query: async () => [tabAt(TAB_ID), tabAt(secondTab)],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      share: false,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID });
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: secondTab });

    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    let parkedPreflights = 0;
    let parking = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => ({}),
      // The second tab's click is held in its preflight, so the first tab's announcement lands before this call's
      // Guard exists: its watch is then genuinely newer than the record that named the file.
      'Page.getFrameTree': async (
        _params: Record<string, unknown> | undefined,
        target?: { readonly tabId: number }
      ) => {
        if (parking && parkedPreflights === 0 && target?.tabId === secondTab) {
          parkedPreflights += 1;
          preflightReached.resolve();
          await preflightGate.promise;
        }

        return {
          frameTree: {
            childFrames: [],
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/report.txt` },
          },
        };
      },
    });

    const click = (tabId: number, target: string) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target },
        caller: agent(),
        tabId,
        toolName: 'browser_click',
      });
    const read = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    vi.useFakeTimers();

    try {
      // The first tab's click answers without a file, and its linger names one a moment later: the record is the step.
      await runTimed(click(TAB_ID, '#first'));
      await vi.advanceTimersByTimeAsync(1500);

      parking = true;

      const second = click(secondTab, '#second');

      await preflightReached.promise;
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'owner-late',
        suggestedFilename: 'late.bin',
        url: `${MAIN_ORIGIN}/late.bin`,
      });
      await vi.advanceTimersByTimeAsync(1);

      // The click now runs its own guard: the announcement above landed before that guard existed, so the watch it
      // Arms is genuinely newer than the record that named the file. This call reports that announcement itself.
      preflightGate.resolve();

      const secondOutcome = await runTimed(second, 300);

      expect([
        secondOutcome.kind,
        secondOutcome.kind === 'needs_permission' && !secondOutcome.result.ok
          ? secondOutcome.result.error.includes(
              "The click on '#first' started a download of late.bin"
            )
          : false,
      ]).toStrictEqual(['needs_permission', true]);

      // The browser reports the file with no tab: the page ties it to both tabs, and only the first tab named it.
      downloads.record({
        id: 151,
        referrer: `${MAIN_ORIGIN}/report.txt`,
        startTime: new Date(Date.now()).toISOString(),
        url: `${MAIN_ORIGIN}/late.bin`,
      });

      const reported = await runTimed(read(), 0);

      // The record that already named the file wins over the newer watch: the item links to it, so the file is
      // Stopped once and no second record is opened — nothing is reported again, and the next call is plain.
      expect([reported.kind, downloads.cancelled]).toStrictEqual(['result', [151]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the requested path, not the whole url, when the kept item has no name yet', async () => {
    const downloads = createFakeDownloads();
    // The browser reports the item while it is still writing, so it has no file name of its own.
    downloads.searched.push({ filename: '/home/me/Downloads/', id: 54 });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }) });

    const navigate = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { url: `${MAIN_ORIGIN}/files/report%20one.pdf?token=1` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    const guarded = await navigate([]);

    vi.useFakeTimers();

    try {
      const pending = navigate([expectStepToken(guarded)]);

      await vi.advanceTimersByTimeAsync(4000);
      const approved = await pending;
      const text =
        approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : '';

      // The path's last segment, decoded and without the query: a name the model can look for.
      expect(text).toContain('report one.pdf');
      expect(text).not.toContain('token=1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds a stop whose outcome is unknown, then names the file it kept', async () => {
    const downloads = createFakeDownloads({ removeRejects: true });
    const held = Promise.withResolvers<readonly BrowserDownloadItem[]>();
    let holding = true;
    const api: BrowserDownloadsApi = {
      ...downloads.api,
      search: query => {
        if (holding && query.id === 71) {
          holding = false;

          return held.promise;
        }

        return downloads.api.search?.(query);
      },
    };
    const { cdp, runtime } = await createHarness({ downloadsApi: api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      // The linger stops the file, and its own read of the item has not answered yet: the outcome is unknown.
      downloads.emit({
        filename: '/home/me/Downloads/kept.bin',
        id: 71,
        state: 'complete',
        tabId: TAB_ID,
      });
      await vi.advanceTimersByTimeAsync(0);

      const early = await runTimed(shot(), 0);

      // Nothing is reported while the stop is unsettled: it may yet keep the file, and the report must say so.
      expect(early.kind).toBe('result');

      held.resolve([
        { filename: '/home/me/Downloads/kept.bin', id: 71, state: 'complete', tabId: TAB_ID },
      ]);
      await vi.advanceTimersByTimeAsync(50);

      const reported = await runTimed(shot(), 0);

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected a refusal, got ${reported.kind}`);
      }

      // The file the browser had already written is named, not reported as deleted.
      expect(reported.result.ok ? '' : reported.result.error).toContain('already saved kept.bin');
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles and names a stop that outlived its window instead of forgetting the record', async () => {
    const downloads = createFakeDownloads({ removeRejects: true });
    const held = Promise.withResolvers<readonly BrowserDownloadItem[]>();
    const snapshotGate = Promise.withResolvers<void>();
    const snapshotReached = Promise.withResolvers<void>();
    let holding = true;
    let parkedSnapshots = 0;
    let parking = false;
    const api: BrowserDownloadsApi = {
      ...downloads.api,
      search: query => {
        if (holding && query.id === 72) {
          holding = false;

          // The stop's own read of the item never answers: the stop stays running past its window.
          return held.promise;
        }

        return downloads.api.search?.(query);
      },
    };
    const { cdp, runtime } = await createHarness({ downloadsApi: api });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => ({}),
      // The read is held inside its frame read, so the record falls behind its window while this call is running.
      'Page.getFrameTree': async () => {
        if (parking && parkedSnapshots === 0) {
          parkedSnapshots += 1;
          snapshotReached.resolve();
          await snapshotGate.promise;
        }

        return {
          frameTree: {
            childFrames: [],
            frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: MAIN_ORIGIN },
          },
        };
      },
    });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const read = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      // The linger stops the file, and its own read does not answer: the stop is still running, and unsettled.
      downloads.emit({
        filename: '/home/me/Downloads/overdue.bin',
        id: 72,
        state: 'complete',
        tabId: TAB_ID,
      });

      // Only this read parks: the click before it has to answer.
      parking = true;

      const slow = read();

      // This read started inside the stop's window and outlives it: its own drain of the records must not forget a
      // Stop it cannot settle yet, or the file the browser kept is never named.
      await snapshotReached.promise;
      await vi.advanceTimersByTimeAsync(3000);

      snapshotGate.resolve();

      const ran = await slow;

      expect(ran.kind).toBe('result');

      // The next call settles the overdue stop with the truth — the browser would not delete the file — and names it.
      const reported = await runTimed(read(), 0);

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected the kept file to be named, got ${reported.kind}`);
      }

      expect(reported.result.ok ? '' : reported.result.error).toContain(
        'already saved overdue.bin'
      );

      // The refusal's own drain reported the record and then pruned it, so this late outcome lands on no record at
      // All: the stop cannot resurrect a file the model was already told about, and nothing new is named.
      held.resolve([
        { filename: '/home/me/Downloads/overdue.bin', id: 72, state: 'complete', tabId: TAB_ID },
      ]);
      await vi.advanceTimersByTimeAsync(50);

      const again = await runTimed(read(), 0);

      expect(again.kind).toBe('result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('never calls an overdue file stopped while the browser cannot search, and names it kept once the attempts are spent', async () => {
    const downloads = createFakeDownloads();
    const held = Promise.withResolvers<readonly BrowserDownloadItem[]>();
    let reading = true;
    const api: BrowserDownloadsApi = {
      ...downloads.api,
      search: query => {
        if (query.id !== 72) {
          return downloads.api.search?.(query);
        }

        if (reading) {
          reading = false;

          // The stop's own read of the item never answers: the stop is still running when its window closes.
          return held.promise;
        }

        // Every later lookup throws: the browser never says whether the file is still there.
        throw new Error('the downloads API is unavailable');
      },
    };
    const { cdp, runtime } = await createHarness({ downloadsApi: api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const read = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({
        filename: '/home/me/Downloads/unknowable.bin',
        id: 72,
        state: 'complete',
        tabId: TAB_ID,
      });
      await vi.advanceTimersByTimeAsync(3000);

      const first = await runTimed(read(), 0);
      const second = await runTimed(read(), 0);
      const third = await runTimed(read(), 0);
      const thirdText =
        third.kind === 'needs_permission' && !third.result.ok ? third.result.error : '';

      // A search that failed is not a missing file: the first two calls report nothing rather than a stop, and the
      // Third spends the bound and names the file the record holds as kept.
      expect([
        first.kind,
        second.kind,
        third.kind,
        thirdText.includes('already saved unknowable.bin'),
      ]).toStrictEqual(['result', 'result', 'needs_permission', true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deletes a file whose item left the history before it calls that file removed', async () => {
    const downloads = createFakeDownloads();
    const held = Promise.withResolvers<readonly BrowserDownloadItem[]>();
    let reading = true;
    const api: BrowserDownloadsApi = {
      ...downloads.api,
      search: query => {
        if (query.id !== 72) {
          return downloads.api.search?.(query);
        }

        if (reading) {
          reading = false;

          // The stop's own read of the item never answers: the stop is still running when its window closes.
          return held.promise;
        }

        // The browser erased the item from its history, which says nothing about the file it wrote.
        return Promise.resolve([]);
      },
    };
    const { cdp, runtime } = await createHarness({ downloadsApi: api });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });
    const read = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    vi.useFakeTimers();

    try {
      await runTimed(click());
      await vi.advanceTimersByTimeAsync(1500);
      downloads.emit({
        filename: '/home/me/Downloads/gone.bin',
        id: 72,
        state: 'complete',
        tabId: TAB_ID,
      });
      await vi.advanceTimersByTimeAsync(3000);

      const reported = await runTimed(read(), 0);

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected the stopped file to be reported, got ${reported.kind}`);
      }

      // The record deleted the file by id before it answered, so the report says stopped and never "already saved".
      expect([
        downloads.removed,
        downloads.erased,
        (reported.result.ok ? '' : reported.result.error).includes('already saved'),
      ]).toStrictEqual([[72], [{ id: 72 }], false]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** A tabs-new harness whose opened tab can be closed, with the download and frame fakes of the group. */
  const tabsNewFixture = async (
    options: {
      /** The opened tab stays `about:blank`, so a navigate it drives never lands and the guard has to search for the file. */
      readonly blankTab?: boolean;
      readonly deferredCreate?: boolean;
      readonly deferredNavigate?: boolean;
      /** A frame read the test answers by hand, so a call can be parked before it opens its tab. */
      readonly deferredPreflight?: boolean;
      /** The guard's url search parks: the test decides when the call's settle runs on. */
      readonly gatedSearch?: boolean;
      readonly granted?: boolean;
      readonly leases?: TabLeaseRegistry;
      /** A navigate that loads a page instead of becoming the download the guard stops. */
      readonly plain?: boolean;
      /** Extra grants for a case about an origin the step may already open or read. */
      readonly extraGrants?: readonly BrowserGrant[];
      /** The url the opened tab reports, when a case's navigation lands somewhere other than the step's destination. */
      readonly tabUrl?: () => string;
      /** The Downloads permission is gone by the time the guard is armed: revoked after the pre-open check. */
      readonly revokeAfterOpen?: boolean;
      /** The opened tab reports an empty url, as Chrome does without the `tabs` permission. */
      readonly unreadableTabUrl?: boolean;
      /** No file is in the browser's download history, so the guard's search cannot claim one. */
      readonly noSeededFile?: boolean;
    } = {}
  ) => {
    const downloads = createFakeDownloads();
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 11;
    let closed = false;
    const removed: number[] = [];
    const createGate = Promise.withResolvers<void>();
    const createReached = Promise.withResolvers<void>();
    /** What happened on the two tabs, in order: the guard's search returning, and the panel driving the tab. */
    const events: string[] = [];
    const preflightGate = Promise.withResolvers<void>();
    const preflightReached = Promise.withResolvers<void>();
    const searchGate = Promise.withResolvers<void>();
    const searchReached = Promise.withResolvers<void>();
    let parkedSearches = 0;

    const tabsApi: BrowserTabsApi & {
      readonly create: (properties: { readonly url?: string }) => Promise<BrowserTabInfo>;
    } = {
      create: async (properties: { readonly url?: string }) => {
        createReached.resolve();
        await (options.deferredCreate === true ? createGate.promise : Promise.resolve());
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) => {
        if (tabId !== newTab) {
          return { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN };
        }

        // A closed step tab is one the browser no longer has: no id is how the runtime reads that.
        if (closed) {
          return { title: '', url: '' };
        }

        // A blank tab is one whose navigate never committed a document: the guard cannot see the page move.
        if (options.blankTab === true) {
          return { id: newTab, title: '', url: 'about:blank' };
        }

        // A tab Chrome will not describe without the `tabs` permission: the url is empty, not `about:blank`.
        if (options.unreadableTabUrl === true) {
          return { id: newTab, title: '', url: '' };
        }

        // A case whose navigation lands elsewhere: the tab reports the url it really committed, once that has happened.
        return {
          id: newTab,
          title: '',
          url: options.tabUrl?.() ?? `${MAIN_ORIGIN}/report.txt`,
        };
      },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: () => {},
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
      remove: async (tabId: number) => {
        removed.push(tabId);
      },
    };
    // The guard looks the file up by the url it navigated to: that search is the one a test can park, and it answers
    // With nothing rather than the seeded history, so the call stays parked instead of finding the kept file at once.
    const stepDownloads: BrowserDownloadsApi = {
      ...downloads.api,
      search: async query => {
        if (options.gatedSearch === true && query.url !== undefined) {
          if (parkedSearches === 0) {
            parkedSearches += 1;
            searchReached.resolve();
            await searchGate.promise;
            events.push('search-returned');
          }

          return [];
        }

        return (await downloads.api.search?.(query)) ?? [];
      },
    };
    const { controller } = createGroups();
    const downloadsDependency =
      options.granted === false ? { downloadsGranted: false } : { downloadsApi: stepDownloads };
    const harness = await createHarness({
      ...(options.revokeAfterOpen === true
        ? { downloadsResolver: () => (created.length === 0 ? stepDownloads : undefined) }
        : downloadsDependency),
      ...(options.leases === undefined ? {} : { leases: options.leases }),
      tabGroups: controller,
      tabsApi,
    });

    // The file the approved repeat keeps, as the browser reports it once it is written. A case about the answer's
    // Text rather than the download leaves the history empty, so the guard's search cannot claim a file.
    if (options.noSeededFile !== true) {
      downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 72 });
    }

    /**
     * A navigate the test answers by hand, so two calls can be interleaved on purpose. One waiter per navigate, in
     * dispatch order: a test that drives the tab twice parks the second navigate without touching the first.
     */
    interface NavigateWait {
      readonly gate: Promise<void>;
      readonly markReached: () => void;
      readonly reached: Promise<void>;
      readonly release: () => void;
    }

    const navigateWaits = new Map<number, NavigateWait>();
    const navigateWaitFor = (index: number): NavigateWait => {
      const existing = navigateWaits.get(index);

      if (existing !== undefined) {
        return existing;
      }

      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const wait: NavigateWait = {
        gate: gate.promise,
        markReached: () => {
          reached.resolve();
        },
        reached: reached.promise,
        release: () => {
          gate.resolve();
        },
      };

      navigateWaits.set(index, wait);

      return wait;
    };
    let navigateCalls = 0;

    harness.cdp.setHandlers({
      ...(options.deferredPreflight === true
        ? {
            'Page.getFrameTree': async (
              _params: Record<string, unknown> | undefined,
              target?: { readonly tabId: number }
            ) => {
              if (target?.tabId === TAB_ID) {
                preflightReached.resolve();
                await preflightGate.promise;
              }

              return {
                frameTree: {
                  childFrames: [],
                  frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: MAIN_ORIGIN },
                },
              };
            },
          }
        : {}),
      'Page.navigate': async () => {
        const index = navigateCalls;

        navigateCalls += 1;

        if (options.deferredNavigate === true) {
          const wait = navigateWaitFor(index);

          wait.markReached();
          await wait.gate;
        }

        if (options.plain === true) {
          return { frameId: 'main' };
        }

        // The destination became a download, which the guard stops and reports as the step to approve.
        downloads.emit({ id: 75, tabId: newTab });

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const run = (caller: BrowserCaller, sensitive: readonly string[] = [], tabId = TAB_ID) =>
      harness.runtime.runTool({
        agent: {
          authorized: [
            readGrant,
            actGrant,
            { class: 'navigate', origin: MAIN_ORIGIN },
            ...(options.extraGrants ?? []),
          ],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller,
        tabId,
        toolName: 'browser_tabs',
      });

    return {
      ...harness,
      closeTab: (next: boolean) => {
        closed = next;
      },
      created,
      downloads,
      events,
      newTab,
      reachedCreate: () => createReached.promise,
      reachedNavigate: (index = 0) => navigateWaitFor(index).reached,
      reachedPreflight: () => preflightReached.promise,
      reachedSearch: () => searchReached.promise,
      releaseCreate: () => {
        createGate.resolve();
      },
      releaseNavigate: (index = 0) => {
        navigateWaitFor(index).release();
      },
      releasePreflight: () => {
        preflightGate.resolve();
      },
      releaseSearch: () => {
        searchGate.resolve();
      },
      removed,
      run,
    };
  };

  it('ends the call on the driven tab when that tab is taken over, after its guard settles', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredNavigate: true });
      const pending = fixture.run(agent());

      await fixture.reachedNavigate();

      // A panel takes the opened tab over while the agent is parked in the navigate.
      const panelCall = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: fixture.newTab,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(1000);

      const outcome = await pending;

      // The take-over ended the agent's call on that tab.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });

      await panelCall;

      // The panel's frame read on that tab comes after the guard put the download behaviour back, so the guard the
      // Finished call left cannot cancel the panel's download.
      const onTab = fixture.cdp
        .sent()
        .filter(command => command.tabId === fixture.newTab)
        .map(command => command.method);
      const restoreAt = onTab.lastIndexOf('Page.setDownloadBehavior');
      const frameReadAt = onTab.indexOf('Accessibility.getFullAXTree');

      expect([restoreAt !== -1, frameReadAt === -1 || restoreAt < frameReadAt]).toStrictEqual([
        true,
        true,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the call running when the caller tab is taken over', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredNavigate: true });
      const pending = fixture.run(agent());

      await fixture.reachedNavigate();

      // The panel takes the caller's tab, which this call is not driving.
      const callerTakeOver = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: TAB_ID,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      fixture.releaseNavigate();
      await vi.advanceTimersByTimeAsync(1000);

      const [panelOutcome, survived] = await Promise.all([callerTakeOver, pending]);

      expect([panelOutcome.kind, survived.kind]).toStrictEqual(['result', 'needs_permission']);

      if (survived.kind === 'needs_take_over') {
        throw new Error('expected a call outcome, got a take-over request');
      }

      expect(survived.result.ok ? '' : survived.result.error).not.toBe(TAB_TAKEN_ERROR);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a repeat while a panel holds the step tab, and the token still redeems', async () => {
    const fixture = await tabsNewFixture();
    const guarded = await fixture.run(agent());
    const token = expectStepToken(guarded);

    // A panel holds an idle lease on the tab the step opened.
    await fixture.leases.acquire(fixture.newTab, panel());

    const busy = await fixture.run(agent(), [token]);

    // The approval is not spent on a call that cannot run.
    expect(busy).toMatchObject({ kind: 'result', result: { error: TAB_BUSY_ERROR } });

    fixture.leases.release(fixture.newTab, panel());

    const approved = await fixture.run(agent(), [token]);

    expect(
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : ''
    ).toContain('The file was downloaded; the page did not change.');
  });

  it('releases only the lease it took, and keeps a lease the session already held', async () => {
    const fixture = await tabsNewFixture();
    const guarded = await fixture.run(agent());

    await fixture.run(agent(), [expectStepToken(guarded)]);

    // A call that took the step tab's lease gives it back when it ends.
    expect(fixture.leases.holder(fixture.newTab)).toBeUndefined();

    const second = await tabsNewFixture();
    const guardedAgain = await second.run(agent());

    // The session already holds that tab: the repeat must not free a lease it never took.
    await second.leases.acquire(second.newTab, agent());
    await second.run(agent(), [expectStepToken(guardedAgain)]);

    expect(second.leases.holder(second.newTab)).toBeDefined();
  });

  it('opens no tab when the caller tab is taken over before the tab is opened', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredPreflight: true });
      const pending = fixture.run(agent());

      await fixture.reachedPreflight();

      // The take-over lands while the call is still reading the caller tab, before any tab exists.
      const takeover = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: TAB_ID,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(100);
      fixture.releasePreflight();

      const outcome = await pending;

      await takeover;

      // The call is over and no tab was opened for it.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });
      expect(fixture.created).toStrictEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the tab it opened when the caller tab is taken over while that tab is being created', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredCreate: true });
      const pending = fixture.run(agent());

      await fixture.reachedCreate();

      // The take-over lands while the new tab exists in the browser but not yet in this call's hands.
      const takeover = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: TAB_ID,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(100);
      fixture.releaseCreate();

      const outcome = await pending;

      await takeover;

      // The call is over and the tab it opened is closed again rather than left for the next call.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });
      expect(fixture.removed).toStrictEqual([fixture.newTab]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the tab it opened when its lease is not granted', async () => {
    const real = createTabLeaseRegistry({});
    const refused: TabLeaseRegistry = {
      ...real,
      acquire: async (tabId, caller, options) =>
        tabId === TAB_ID
          ? real.acquire(tabId, caller, options)
          : { holder: { key: 'panel', tabId }, kind: 'busy' },
    };
    const fixture = await tabsNewFixture({ leases: refused });

    const outcome = await fixture.run(agent());

    // Another holder's tab is refused, and the tab this call opened is not left in the session's group.
    expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_BUSY_ERROR } });
    expect(fixture.removed).toStrictEqual([fixture.newTab]);
  });

  it('ends a call taken over while its tab lease was being acquired, and closes the tab', async () => {
    vi.useFakeTimers();

    try {
      const acquired = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const real = createTabLeaseRegistry({});
      const parked: TabLeaseRegistry = {
        ...real,
        acquire: async (tabId, caller, options) => {
          if (tabId !== TAB_ID) {
            acquired.resolve();
            await gate.promise;
          }

          return real.acquire(tabId, caller, options);
        },
      };
      const fixture = await tabsNewFixture({ leases: parked });
      const pending = fixture.run(agent());

      await acquired.promise;

      const takeover = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: TAB_ID,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(100);
      gate.resolve();

      const outcome = await pending;

      await takeover;

      // The take-over that landed during the acquire is not ignored: the call is over and the tab is closed.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });
      expect(fixture.removed).toStrictEqual([fixture.newTab]);
      // The lease it took while the take-over landed went back with the tab, so nothing is left holding it.
      expect(fixture.leases.holder(fixture.newTab)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the tab and intercepts its document when the permission is revoked before the guard', async () => {
    // The pre-open check and the guard read the same permission, so the call runs with the response interceptor
    // Instead of refusing: the tab it opened is the call's, not a leftover for the next call to inherit.
    const fixture = await tabsNewFixture({ revokeAfterOpen: true });

    await fixture.run(agent());

    expect(fixture.created).toHaveLength(1);
    expect(fixture.cdp.commands()).toContain('Fetch.enable');
    expect(fixture.cdp.commands()).not.toContain('Fetch.disable');
    expect(fixture.removed).toStrictEqual([]);
  });

  it('holds the driven tab until its guard has settled, so the panel download survives', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({
        blankTab: true,
        deferredNavigate: true,
        gatedSearch: true,
        plain: true,
      });
      const marker = 'MARKER_OF_THE_PANEL_CALL';

      // The panel's own call on the driven tab: its marker command is what a guard left listening would react to.
      fixture.cdp.setHandlers({
        'Runtime.evaluate': (params, target) => {
          const carriesMarker =
            target?.tabId === fixture.newTab && JSON.stringify(params ?? {}).includes(marker);

          if (!carriesMarker) {
            return;
          }

          fixture.events.push('panel-cdp');
          fixture.downloads.emit({ id: 90, tabId: fixture.newTab });

          return { result: { value: marker } };
        },
      });

      const pending = fixture.run(agent());

      await fixture.reachedNavigate();

      // The panel takes the tab the agent opened, while the agent is still parked in its navigate.
      const panelCall = fixture.runtime.runTool({
        arguments: { function: `() => "${marker}"` },
        caller: panel(),
        tabId: fixture.newTab,
        takeOver: true,
        toolName: 'browser_evaluate',
      });

      // The tab reports itself still blank, so the guard never sees its page land and searches for the file instead.
      fixture.releaseNavigate();
      await fixture.reachedSearch();
      await vi.advanceTimersByTimeAsync(50);

      // The panel waits outside the tab until this call's guard has settled: it sent nothing yet.
      expect(
        fixture.cdp
          .sent()
          .filter(
            command =>
              command.tabId === fixture.newTab &&
              JSON.stringify(command.params ?? {}).includes(marker)
          )
          .map(command => command.method)
      ).toStrictEqual([]);

      fixture.releaseSearch();
      await vi.advanceTimersByTimeAsync(1000);

      const [outcome, panelOutcome] = await Promise.all([pending, panelCall]);
      const refused =
        outcome.kind === 'result' && !outcome.result.ok ? outcome.result.error : outcome.kind;
      // The guard's search returned before the panel's command went out — and that command really went out — so the
      // Guard the taken call left listening never saw the file the panel's own call started.
      expect([
        refused,
        panelOutcome.kind,
        fixture.events,
        fixture.cdp
          .sent()
          .filter(
            command =>
              command.tabId === fixture.newTab &&
              JSON.stringify(command.params ?? {}).includes(marker)
          )
          .map(command => command.method),
        fixture.downloads.cancelled.includes(90),
      ]).toStrictEqual([
        TAB_TAKEN_ERROR,
        'result',
        ['search-returned', 'panel-cdp'],
        ['Runtime.evaluate'],
        false,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('grants a panel the tab a call is still acquiring, without ending that call', async () => {
    const real = createTabLeaseRegistry({});
    const acquireGate = Promise.withResolvers<void>();
    const acquireReached = Promise.withResolvers<void>();
    let parked = false;
    const parkedLeases: TabLeaseRegistry = {
      ...real,
      acquire: async (tabId, caller, options) => {
        if (parked && tabId !== TAB_ID && caller.kind === 'agent') {
          acquireReached.resolve();
          await acquireGate.promise;
        }

        return real.acquire(tabId, caller, options);
      },
    };
    const fixture = await tabsNewFixture({ leases: parkedLeases });
    // The approval this repeat carries, from the call that stopped the file.
    const token = expectStepToken(await fixture.run(agent()));

    parked = true;

    const pending = fixture.run(agent(), [token]);

    // Parked in the acquire: the precheck passed, the token is spent, and this call holds no lease on that tab yet.
    await acquireReached.promise;

    const panelOutcome = await fixture.runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panel(),
      tabId: fixture.newTab,
      takeOver: true,
      toolName: 'browser_evaluate',
    });

    // The panel's call is granted the tab and fires nothing: no hook of the acquiring call is installed yet.
    expect(panelOutcome.kind).toBe('result');

    real.release(fixture.newTab, panel());
    acquireGate.resolve();

    const outcome = await pending;

    // The call survives the panel's call, and its approval still buys the file the browser kept.
    expect(outcome).toMatchObject({ kind: 'result', result: { ok: true } });
    expect(
      outcome.kind === 'result' && outcome.result.ok ? String(outcome.result.value) : ''
    ).toContain('The file was downloaded; the page did not change.');
  });

  it('ends a call parked in its navigate when a panel takes the driven tab over', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredNavigate: true });
      const guarded = fixture.run(agent());

      await fixture.reachedNavigate();
      fixture.releaseNavigate();

      const token = expectStepToken(await guarded);
      const pending = fixture.run(agent(), [token]);

      // The approved repeat drives the tab the step opened, and is parked in its navigate there.
      await fixture.reachedNavigate(1);

      const takeover = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: fixture.newTab,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(100);

      const outcome = await pending;

      await takeover;

      // The hook this call installed on the tab it leased ends it, even though the caller's tab was never taken.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps its in-flight hook when an earlier call on the driven tab finishes', async () => {
    vi.useFakeTimers();

    try {
      const fixture = await tabsNewFixture({ deferredNavigate: true });
      const guarded = fixture.run(agent());

      await fixture.reachedNavigate();
      fixture.releaseNavigate();
      await vi.advanceTimersByTimeAsync(1000);

      const token = expectStepToken(await guarded);

      // An earlier call on the tab the step opened is still running: the panel is parked inside its snapshot there.
      const snapshotGate = Promise.withResolvers<void>();
      const snapshotReached = Promise.withResolvers<void>();
      let parkedSnapshots = 0;

      fixture.cdp.setHandlers({
        'Accessibility.getFullAXTree': async (
          params: Record<string, unknown> | undefined,
          target?: { readonly tabId: number }
        ): Promise<Record<string, unknown>> => {
          if (parkedSnapshots === 0 && target?.tabId === fixture.newTab) {
            parkedSnapshots += 1;
            snapshotReached.resolve();
            await snapshotGate.promise;

            // The parked read is the main frame's tree, which is the fake's own answer for it.
            return MAIN_TREE;
          }

          const { frameId } = params ?? {};

          return frameId === undefined || frameId === 'main' ? MAIN_TREE : FRAME_TREE;
        },
      });

      const earlier = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: fixture.newTab,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await snapshotReached.promise;

      // Its lease is given back while its body is still running, so the next call may take the tab over.
      fixture.leases.release(fixture.newTab, panel());

      const pending = fixture.run(agent(), [token]);

      await fixture.reachedNavigate(1);

      // The earlier call's cleanup must not remove the hook this call installed on that tab.
      snapshotGate.resolve();
      await earlier;

      const takeover = fixture.runtime.runTool({
        arguments: {},
        caller: panel(),
        tabId: fixture.newTab,
        takeOver: true,
        toolName: 'browser_snapshot',
      });

      await vi.advanceTimersByTimeAsync(100);
      // Nothing would end this call on its own: let the navigate answer so a lost hook shows up as a kept file.
      fixture.releaseNavigate(1);

      const outcome = await pending;

      await takeover;

      // A later take-over of that tab still ends the call, because its hook survived the earlier call's cleanup.
      expect(outcome).toMatchObject({ kind: 'result', result: { error: TAB_TAKEN_ERROR } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs a guarded tabs-new without the downloads permission under the response interceptor', async () => {
    const fixture = await tabsNewFixture({ granted: false });

    await fixture.run(agent());

    // The tab is opened and its document paused rather than the call being refused: a user who declined the
    // Permission keeps the browser, and a page that starts no download answers as it always did.
    expect(fixture.created).toHaveLength(1);
    // The intercept stays armed across calls so delayed and deferred downloads are still stopped.
    expect(fixture.cdp.commands()).toContain('Fetch.enable');
    expect(fixture.cdp.commands()).not.toContain('Fetch.disable');
  });

  it('refuses a repeat whose step tab was closed, without burning its token', async () => {
    const fixture = await tabsNewFixture();
    const guarded = await fixture.run(agent());

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${guarded.kind}`);
    }

    const token = expectStepToken(guarded);

    // The tab is gone: the repeat is the gone refusal, and the same token still buys the approval once it is back.
    fixture.closeTab(true);
    const gone = await fixture.run(agent(), [token]);

    if (gone.kind !== 'result' || gone.result.ok) {
      throw new Error(`expected the gone refusal, got ${JSON.stringify(gone)}`);
    }

    expect(gone.result.error).toBe(DOWNLOAD_STEP_TAB_GONE_ERROR);

    fixture.closeTab(false);
    const approved = await fixture.run(agent(), [token]);

    expect(
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : ''
    ).toContain('The file was downloaded; the page did not change.');
  });

  it('reports the withheld frames after a guarded tabs-new navigation', async () => {
    const fixture = await tabsNewFixture({ plain: true });
    const outcome = await fixture.run(agent());

    // The navigate landed a page, and the frames the agent may not read are named on the tabs-new answer too.
    if (outcome.kind !== 'result') {
      throw new Error(`expected a result, got ${outcome.kind}`);
    }

    expect(outcome.withheldFrames).toStrictEqual([FRAME_ORIGIN]);
  });

  it('answers the opened tab for a tabs-new that settles on its approved destination', async () => {
    const fixture = await tabsNewFixture({ plain: true });
    const outcome = await fixture.run(agent());

    // The tab the step opened is the answer, at the url the step navigated to.
    expect(expectResult(outcome).result.value).toStrictEqual({
      selected: true,
      tabId: fixture.newTab,
      title: '',
      url: `${MAIN_ORIGIN}/report.txt`,
    });
  });

  it('reports origin_changed for a tabs-new that redirects to another origin', async () => {
    const fixture = await tabsNewFixture({ plain: true });

    // The approved destination answered with a redirect: the tab commits on another origin than the one the step was approved for.
    fixture.cdp.setFrameUrl('https://accounts.example.org/login');

    const outcome = await fixture.run(agent());

    expect(outcome).toMatchObject({
      from: MAIN_ORIGIN,
      kind: 'origin_changed',
      to: 'https://accounts.example.org',
    });
    // The step's own answer is the refusal, not a claim that the tab opened where it was asked to.
    expect(originChangedResultOf(outcome)).toMatchObject({ ok: true });
  });

  it('completes a tabs-new redirect that lands on an origin the step may already read', async () => {
    const landing = 'https://accounts.example.org';
    // The tab reports the landing url only once its navigation has committed it, as a browser does.
    let committed = `${MAIN_ORIGIN}/report.txt`;
    const fixture = await tabsNewFixture({
      extraGrants: [{ class: 'read', origin: landing }],
      // The step loads a page, so no file exists for the guard to claim from the browser's history.
      noSeededFile: true,
      plain: true,
      tabUrl: () => committed,
    });

    fixture.cdp.setHandlers({
      'Page.navigate': () => {
        committed = `${landing}/login`;
        fixture.cdp.setFrameUrl(committed);

        return { frameId: 'main' };
      },
    });

    const outcome = await fixture.run(agent());

    // `postAgentNavigate` is the only judge: a landing origin the session may read is the redirect's answer, and the
    // Tab the step opened is what the caller gets back, at the url it really committed.
    expect(outcome.kind).toBe('result');
    expect(expectResult(outcome).result.value).toStrictEqual({
      selected: true,
      tabId: fixture.newTab,
      title: '',
      url: `${landing}/login`,
    });
  });

  it('names the tab a guarded tabs-new opened when the navigation leaves a dialog open on it', async () => {
    const fixture = await tabsNewFixture({ plain: true });

    // The destination page opens a dialog as it loads, and nothing answers it.
    fixture.cdp.setHandlers({
      'Page.navigate': () => {
        // The document commits, then its script opens the dialog: the frame tree reports the origin it committed with.
        fixture.cdp.emitOn(fixture.newTab, 'Page.frameNavigated', {
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/report.txt` },
        });
        fixture.cdp.emitOn(fixture.newTab, 'Page.javascriptDialogOpening', {
          // The frame that opened it is the tab's own document; the harness's frame tree reports its origin.
          frameId: 'main',
          message: 'Saved',
          type: 'alert',
          // `url` is required by the protocol: the page that opened the dialog.
          url: `${MAIN_ORIGIN}/report.txt`,
        });

        return { frameId: 'main' };
      },
    });

    const outcome = await fixture.run(agent());

    if (outcome.kind !== 'result') {
      throw new Error(`expected a result, got ${outcome.kind}`);
    }

    // The dialog is what the caller acts on next, and the tab it acted on stays named: its id and url are how the
    // Caller answers the dialog on that tab.
    expect(outcome.result.ok ? outcome.result.value : '').toBe(
      '### Modal state\n- ["alert" dialog with message "Saved"]: can be handled by browser_handle_dialog\n\n' +
        `The call opened tab ${String(fixture.newTab)} (${MAIN_ORIGIN}/report.txt).`
    );
    // The page cannot report its frames while its dialog is open, so this answer claims nothing about them.
    expect(outcome).not.toHaveProperty('withheldFrames');
  });

  it('falls back to the url the step opened when the tab reports an empty one under its dialog', async () => {
    const fixture = await tabsNewFixture({
      noSeededFile: true,
      plain: true,
      unreadableTabUrl: true,
    });

    fixture.cdp.setHandlers({
      'Page.navigate': () => {
        fixture.cdp.emitOn(fixture.newTab, 'Page.javascriptDialogOpening', {
          message: 'Saved',
          type: 'alert',
          url: `${MAIN_ORIGIN}/report.txt`,
        });

        return { frameId: 'main' };
      },
    });

    const outcome = await fixture.run(agent());

    if (outcome.kind !== 'result') {
      throw new Error(`expected a result, got ${outcome.kind}`);
    }

    const text = outcome.result.ok ? String(outcome.result.value) : '';

    // A tab Chrome reports without a url must not print an empty pair of brackets: the guarded step opens it blank,
    // And that url is what the branch below already falls back to.
    expect(text).toContain(`The call opened tab ${String(fixture.newTab)} (about:blank).`);
    expect(text).not.toContain('()');
  });

  const refusalSchema = z.object({
    code: z.number(),
    data: z.record(z.string(), z.unknown()).optional(),
    message: z.string(),
  });

  /** The bridge's RPC failure for one call: the protocol error the hub would relay to the CLI. */
  const refusalOf = async (call: Promise<unknown>): Promise<z.infer<typeof refusalSchema>> => {
    try {
      await call;
    } catch (error) {
      return refusalSchema.parse(error);
    }

    throw new Error('expected the call to be refused');
  };

  it('binds a bridge-level tabs-new download to the tabs call, and its token drives the tab it opened', async () => {
    const downloads = createFakeDownloads();
    downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 72 });
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 7;
    let navigating = true;

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: `${MAIN_ORIGIN}/report.txt`, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    // No tab at first: the call opens the session's own, exactly as the hub's first call does.
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      share: false,
      tabGroups: controller,
      tabsApi,
    });

    cdp.setHandlers({
      'Page.navigate': () => {
        if (navigating) {
          navigating = false;
          downloads.emit({ id: 71, tabId: newTab });
        }

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const bridge = createRuntimeBrowserBridge({ runtime: () => runtime });

    await bridge.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    const url = `${MAIN_ORIGIN}/report.txt`;
    const params = {
      arguments: { action: 'new', url },
      authorized: [readGrant, actGrant, { class: 'navigate' as const, origin: MAIN_ORIGIN }],
      name: 'browser_tabs',
      sessionHandle: 'session-1',
    };

    const guarded = await refusalOf(bridge.callTool('controller-1', params));

    // The CLI keys its token by the call it sent, so the step must name that call, not the navigate it ran as.
    expect([guarded.code, guarded.data?.['step']]).toStrictEqual([
      LOCAL_AGENT_ERROR_CODES.needsPermission,
      { argumentsHash: hashBrowserToolArguments({ action: 'new', url }), tool: 'browser_tabs' },
    ]);

    const token = String(guarded.data?.['stepToken']);

    expect([token === '', created.length, created[0]?.['url'], downloads.cancelled]).toStrictEqual([
      false,
      1,
      'about:blank',
      [71],
    ]);

    const approved = await bridge.callTool('controller-1', { ...params, sensitive: [token] });

    // The repeat redeems the token on the tab the step opened: one tab, and the kept file is the answer.
    expect([created.length, downloads.cancelled]).toStrictEqual([1, [71]]);
    expect(JSON.stringify(approved)).toContain(
      'report.txt: The file was downloaded; the page did not change.'
    );
  });

  it('guards a tabs-new download on a session that already has a tab, so the file is never kept', async () => {
    const downloads = createFakeDownloads();
    // The file the approved repeat keeps, as the browser reports it once it is written.
    downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 74 });
    const created: Record<string, unknown>[] = [];
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const newTab = TAB_ID + 8;

    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url: `${MAIN_ORIGIN}/report.txt`, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
      ],
    };
    // The session already has its tab: only the guard's own window can stop the new tab's file.
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    let navigating = true;

    cdp.setHandlers({
      'Page.navigate': () => {
        if (navigating) {
          navigating = false;
          downloads.emit({ id: 73, tabId: newTab });
        }

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const bridge = createRuntimeBrowserBridge({ runtime: () => runtime });
    const url = `${MAIN_ORIGIN}/report.txt`;

    const guarded = await refusalOf(
      bridge.callTool('controller-1', {
        arguments: { action: 'new', url },
        authorized: [readGrant, actGrant, { class: 'navigate' as const, origin: MAIN_ORIGIN }],
        name: 'browser_tabs',
        sessionHandle: 'session-1',
      })
    );

    // The tab opens blank and the navigate runs under the guard: nothing is created at the destination.
    expect([guarded.code, created.length, created[0]?.['url']]).toStrictEqual([
      LOCAL_AGENT_ERROR_CODES.needsPermission,
      1,
      'about:blank',
    ]);
    // The file is cancelled before it is written, so the folder keeps nothing and nothing is named as saved.
    expect([
      downloads.cancelled,
      downloads.removed,
      guarded.message.includes('already saved'),
    ]).toStrictEqual([[73], [], false]);

    // The repeat carries the token even though the session now holds the opened tab: it keeps the file there.
    const approved = await bridge.callTool('controller-1', {
      arguments: { action: 'new', url },
      authorized: [readGrant, actGrant, { class: 'navigate' as const, origin: MAIN_ORIGIN }],
      name: 'browser_tabs',
      sensitive: [String(guarded.data?.['stepToken'])],
      sessionHandle: 'session-1',
    });

    expect([created.length, downloads.cancelled]).toStrictEqual([1, [73]]);
    expect(JSON.stringify(approved)).toContain(
      'report.txt: The file was downloaded; the page did not change.'
    );
  });

  it('matches an announcement to its own item, never by order', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let announced = true;

    // The click's own command announces a download the browser has not created yet.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (announced) {
          announced = false;
          cdp.emit('Browser.downloadWillBegin', {
            guid: 'late-one',
            suggestedFilename: 'one.txt',
            url: `${MAIN_ORIGIN}/one.txt`,
          });
        }

        return {};
      },
    });

    const shot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_take_screenshot',
      });

    vi.useFakeTimers();

    try {
      const clicked = await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        }),
        500
      );

      // The call reports the announcement itself; the item it promised lands later.
      expect(clicked).toMatchObject({ afterAction: true, kind: 'needs_permission' });

      // A second file nothing announced lands first: it must not consume the announcement's report.
      downloads.emit({ id: 151, tabId: TAB_ID, url: `${MAIN_ORIGIN}/two.txt` });
      downloads.emit({ id: 150, tabId: TAB_ID, url: `${MAIN_ORIGIN}/one.txt` });
      await vi.advanceTimersByTimeAsync(0);

      const reported = await runTimed(shot(), 400);

      if (reported.kind !== 'needs_permission') {
        throw new Error(`expected the unannounced file to be reported, got ${reported.kind}`);
      }

      const message = reported.result.ok ? '' : reported.result.error;

      // The unannounced file is named; the announced one was reported by its own call and is not named twice.
      expect(message).toContain('two.txt');
      expect(message).not.toContain('one.txt');
      // Both files were stopped, each once.
      expect(downloads.cancelled).toStrictEqual([151, 150]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles a closed session\u2019s late download instead of reporting it to the next session', async () => {
    const { controller } = createGroups();
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({
      downloadsApi: downloads.api,
      share: false,
      tabGroups: controller,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    vi.useFakeTimers();

    try {
      await runtime.openSession({
        controllerId: 'controller-1',
        sessionHandle: 'session-1',
        title: 'Work',
      });
      await runtime.shareActiveTab({ sessionHandle: 'session-1' });

      await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: { target: '#pay' },
          caller: agent(),
          tabId: TAB_ID,
          toolName: 'browser_click',
        })
      );
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-closed',
        suggestedFilename: 'late.txt',
        url: `${MAIN_ORIGIN}/late.txt`,
      });
      await vi.advanceTimersByTimeAsync(0);

      // The session ends with a download still owed: there is no model left to tell, and its token died with it.
      runtime.disposeCaller(agent());
      await runtime.closeSession({ sessionHandle: 'session-1' });

      // The next session takes the tab: nothing the closed one stopped is its to answer for.
      await runtime.openSession({
        controllerId: 'controller-2',
        sessionHandle: 'session-2',
        title: 'Next',
      });
      await runtime.shareActiveTab({ sessionHandle: 'session-2' });

      const next = await runTimed(
        runtime.runTool({
          agent: { authorized: [readGrant, actGrant] },
          arguments: {},
          caller: agent('session-2'),
          tabId: TAB_ID,
          toolName: 'browser_snapshot',
        }),
        0
      );

      expect(next).toMatchObject({ kind: 'result', result: { ok: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('pays the announce grace, not the whole poll bound, for a download the browser does not name', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        // The tab announces a download the browser never names: the guard waits the short grace for the item.
        cdp.emit('Browser.downloadWillBegin', {
          guid: 'download-81',
          suggestedFilename: 'slow.bin',
          url: `${MAIN_ORIGIN}/slow.bin`,
        });

        return {};
      },
    });

    vi.useFakeTimers();

    try {
      const call = runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

      // The announce grace is 250 ms; the whole bound is 1.2 s. The call settles inside the grace — with the
      // Grace unreachable this await never resolves under fake timers, and the test fails on its own timeout.
      await vi.advanceTimersByTimeAsync(400);

      await expect(call).resolves.toMatchObject({ afterAction: true, kind: 'needs_permission' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('disarms the guard when the tool fails', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        throw new Error('browser refused the click');
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The dispatch refused the command and the call reported it; the guard still comes off, and the linger
    // (armed because the call started no download) releases its listener on its own.
    expect(outcome).toMatchObject({ kind: 'result', result: { ok: false } });
    await fastWaitFor(
      () => {
        expect(downloads.live()).toBe(0);
      },
      { timeout: 4000 }
    );
  });

  it('reads the downloads permission on every call, so a grant after construction counts', async () => {
    const downloads = createFakeDownloads();
    const holder: { api?: BrowserDownloadsApi } = {};

    const { cdp, runtime } = await createHarness({ downloadsResolver: () => holder.api });
    let emitting = true;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        if (emitting) {
          emitting = false;
          downloads.emit({ id: 45, tabId: TAB_ID });
        }

        return {};
      },
    });

    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    // Before the grant the guard is the response interception: the download stream saw nothing.
    await click();
    expect(downloads.cancelled).toStrictEqual([]);

    // The user grants the optional permission while the worker keeps running: the next call uses it.
    holder.api = downloads.api;
    emitting = true;
    await click();
    expect(downloads.cancelled).toStrictEqual([45]);
  });

  it('reports an approved navigate that kept its file as a success, not an aborted page load', async () => {
    const downloads = createFakeDownloads();
    downloads.searched.push({ filename: '/home/me/Downloads/report.txt', id: 51 });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({
      // The browser answers a download navigation with an aborted page load and the tab never moves.
      'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }),
    });

    const navigate = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { url: `${MAIN_ORIGIN}/invoice.pdf` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    const guarded = await navigate([]);

    expect(guarded).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    // The step is the model's own call, never a tab the runtime opened for it.
    expect(guarded).toMatchObject({
      step: {
        argumentsHash: hashBrowserToolArguments({ url: `${MAIN_ORIGIN}/invoice.pdf` }),
        tool: 'browser_navigate',
      },
    });

    // The approved repeat keeps the file: the model must read that as a success that changed no page.
    const approved = await navigate([expectStepToken(guarded)]);

    expect(approved).toMatchObject({ kind: 'result', result: { ok: true } });
    const approvedText =
      approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : '';

    // The success names the file the browser wrote and says the page did not change.
    expect(approvedText).toContain('report.txt');
    expect(approvedText).toContain('The file was downloaded; the page did not change.');
  });

  it('names the requested file when the kept item has no file name yet', async () => {
    const downloads = createFakeDownloads();
    // A download the browser is still writing reports its target directory, which has no last segment to name.
    downloads.searched.push({ filename: '/home/me/Downloads/', id: 53 });
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });

    cdp.setHandlers({ 'Page.navigate': () => ({ errorText: 'net::ERR_ABORTED' }) });

    const navigate = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { url: `${MAIN_ORIGIN}/invoice.pdf` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    const guarded = await navigate([]);

    expect(guarded).toMatchObject({ afterAction: true, kind: 'needs_permission' });

    vi.useFakeTimers();

    try {
      const pending = navigate([expectStepToken(guarded)]);

      // The browser never finishes naming the item inside the window, so the request itself names the file.
      await vi.advanceTimersByTimeAsync(4000);
      const approved = await pending;

      expect(approved).toMatchObject({ kind: 'result', result: { ok: true } });

      const approvedText =
        approved.kind === 'result' && approved.result.ok ? String(approved.result.value) : '';

      // Never a blank name: the model can still find the file the navigate kept.
      expect(approvedText).toContain('invoice.pdf');
      expect(approvedText).toContain('The file was downloaded; the page did not change.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the aborted page-load error for an approved navigate that downloaded nothing', async () => {
    const downloads = createFakeDownloads();
    const { cdp, runtime } = await createHarness({ downloadsApi: downloads.api });
    let announcing = true;

    cdp.setHandlers({
      'Page.navigate': () => {
        // The first navigate starts a download, so it earns a token; the approved repeat starts none.
        if (announcing) {
          announcing = false;
          downloads.emit({ id: 52, tabId: TAB_ID });
        }

        return { errorText: 'net::ERR_ABORTED' };
      },
    });

    const navigate = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { url: `${MAIN_ORIGIN}/invoice.pdf` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    const guarded = await navigate([]);
    const approved = await navigate([expectStepToken(guarded)]);

    // The token was consumed: the approved repeat runs unguarded, so no second guard was armed to hide a broken approval.
    expect(cdp.downloadsDenied()).toBe(1);
    // No download was found, so the browser's own failure stands: an aborted load for another reason is not a success.
    expect(approved).toMatchObject({ kind: 'result', result: { ok: false } });
    expect(
      approved.kind === 'result' && !approved.result.ok ? approved.result.error : ''
    ).toContain('ERR_ABORTED');
  });

  it('does not let one session\u2019s download token approve another session\u2019s call', async () => {
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({ share: false, tabGroups: controller });
    // Chrome names every download with its own guid, so each click's announcement is a new download.
    let announced = 0;

    for (const sessionHandle of ['session-1', 'session-2']) {
      // eslint-disable-next-line no-await-in-loop -- one session per open, in order
      await runtime.openSession({ controllerId: 'controller-1', sessionHandle, title: 'Work' });
    }

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        announced += 1;
        cdp.emit('Browser.downloadWillBegin', {
          guid: `download-7-${String(announced)}`,
          suggestedFilename: 'invoice.pdf',
          url: `${MAIN_ORIGIN}/invoice.pdf`,
        });

        return {};
      },
    });

    const click = async (sessionHandle: string, sensitive: readonly string[] = []) => {
      const caller = { controllerId: 'controller-1', kind: 'agent' as const, sessionHandle };

      // A tab sits in one session's group at a time: the calling session shares it into its own group first.
      await runtime.shareActiveTab({ sessionHandle, tabId: TAB_ID });

      try {
        return await runtime.runTool({
          agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
          arguments: { target: '#pay' },
          caller,
          tabId: TAB_ID,
          toolName: 'browser_click',
        });
      } finally {
        // The bridge releases at call end; without it the next session would wait for this lease.
        runtime.releaseCaller(caller);
      }
    };

    const token = expectStepToken(await click('session-1'));

    // The other session presents the token: it does not match, so the call is guarded again.
    await expect(click('session-2', [token])).resolves.toMatchObject({
      afterAction: true,
      kind: 'needs_permission',
    });
    expect(cdp.downloadsDenied()).toBe(2);

    // A mismatch burns the token by design (a replay must not probe a valid binding), so even its owner is guarded again.
    const ownerRetry = await click('session-1', [token]);

    expect(ownerRetry).toMatchObject({ afterAction: true, kind: 'needs_permission' });

    // A fresh approval for that session still buys exactly one unguarded run; the guard denied every refused call.
    await expect(click('session-1', [expectStepToken(ownerRetry)])).resolves.toMatchObject({
      kind: 'result',
    });
    expect(cdp.downloadsDenied()).toBe(3);
  });

  it('does not refuse an act call for a download an earlier call started', async () => {
    const { cdp, runtime } = await createHarness();

    cdp.setHandlers({
      // A read tool starts no download, so its stale event must not be charged to the next call.
      'Accessibility.getFullAXTree': () => {
        cdp.emit('Browser.downloadWillBegin', {
          guid: 'download-8',
          suggestedFilename: 'old.pdf',
          url: `${MAIN_ORIGIN}/old.pdf`,
        });

        return MAIN_TREE;
      },
    });

    const snapshot = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(snapshot.kind).toBe('result');

    // The snapshot left a download event behind; this call started none of its own.
    const click = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(click.kind).toBe('result');
  });

  it('refuses an agent call before any session opened a group', async () => {
    const { runtime } = await createHarness({ share: false });

    // There is nothing to compare against only when no session exists; that is no exemption (D9).
    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });

    // Another session's group is not this session's reach either.
    await runtime.openSession({
      controllerId: 'controller-2',
      sessionHandle: 'session-2',
      title: 'Other',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-2', tabId: TAB_ID });
    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });
  });

  it('opens a session tab inactive in the last focused window and groups it', async () => {
    const created: Record<string, unknown>[] = [];
    const updates: { readonly groupId: number; readonly props: Record<string, unknown> }[] = [];
    const controller = createBrowserTabGroupController({
      api: {
        group: async () => 42,
        tabQuery: async () => [{ active: true, id: TAB_ID, windowId: 1 }],
        update: async (groupId, props) => {
          updates.push({ groupId, props });
        },
      },
    });
    const runtime = createBrowserRuntime({
      debuggerApi: createFakeCdp().api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async properties => {
          created.push({ ...properties });

          return { id: 88, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
        },
        get: async tabId => {
          if (tabId !== 88) {
            return { id: TAB_ID, title: 'Example', url: MAIN_ORIGIN };
          }

          const url = z.string().safeParse(created[0]?.['url']);

          return { id: 88, title: '', url: url.success ? url.data : '', windowId: 1 };
        },
        query: async () => [
          { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
        ],
      },
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    // The tab opens blank: the call navigates it, so the download guard is armed before any request leaves.
    await expect(runtime.openSessionTab({ sessionHandle: 'session-1' })).resolves.toStrictEqual({
      groupId: 42,
      tabId: 88,
      title: '',
      url: 'about:blank',
    });

    // Inactive, in the window the user is looking at: the agent never takes the foreground tab.
    expect(created).toStrictEqual([{ active: false, url: 'about:blank', windowId: 1 }]);
    expect(controller.tabsForSession('session-1')).toStrictEqual([88]);
    expect(controller.listSessions()[0]?.groupId).toBe(42);
    expect(updates).toContainEqual({
      groupId: 42,
      props: { color: 'grey', title: 'Kilo · Work' },
    });
  });

  it('reaches the blank tab a session opened, which no host permission covers', async () => {
    const cdp = createFakeCdp();
    const controller = createBrowserTabGroupController({
      api: {
        group: async () => 42,
        tabQuery: async () => [{ active: true, id: TAB_ID, windowId: 1 }],
        update: async () => {},
      },
    });
    // A tab no host permission covers reports no url at all, which is every `about:blank` tab an agent opens.
    const blank: BrowserTabInfo = { id: 88, title: '' };
    const runtime = createBrowserRuntime({
      debuggerApi: cdp.api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async () => blank,
        get: async () => blank,
        query: async () => [{ active: true, id: TAB_ID, windowId: 1 }],
      },
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await expect(runtime.openSessionTab({ sessionHandle: 'session-1' })).resolves.toMatchObject({
      tabId: 88,
    });

    // The tab's document really is blank, which is the evidence the voucher is judged by.
    cdp.setFrameUrl('about:blank');

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: 88,
      toolName: 'browser_snapshot',
    });

    // The precheck would refuse a tab with no readable url as browser-internal; the attach runs instead.
    expect(cdp.commands().length).toBeGreaterThan(0);
    expect(JSON.stringify(outcome)).not.toContain('not inspectable');
  });

  it('applies the inspectability precheck once the session tab has a page', async () => {
    const cdp = createFakeCdp();
    const { controller } = createGroups();
    const urls = new Map<number, string>([[88, '']]);

    const runtime = createBrowserRuntime({
      debuggerApi: cdp.api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async () => ({ id: 88, title: '' }),
        get: async tabId => ({ id: tabId, title: '', url: urls.get(tabId) ?? '' }),
        query: async () => [
          { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
        ],
      },
    });
    const snapshot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: 88,
        toolName: 'browser_snapshot',
      });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.openSessionTab({ sessionHandle: 'session-1' });
    // The tab is the blank document it opened with, which is what keeps the voucher alive.
    cdp.setFrameUrl('about:blank');

    expect(JSON.stringify(await snapshot())).not.toContain('not inspectable');

    // The tab settled on a browser-internal page: it is an ordinary tab now, so the precheck judges it like one.
    urls.set(88, 'chrome://settings');
    cdp.setFrameUrl('chrome://settings');

    expect(JSON.stringify(await snapshot())).toContain('not inspectable');
  });

  it('drops the blank-tab exemption when the session tab closes', async () => {
    const cdp = createFakeCdp();
    const { controller } = createGroups();
    let alive = true;

    const runtime = createBrowserRuntime({
      debuggerApi: cdp.api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async () => ({ id: 88, title: '' }),
        get: async tabId => {
          if (!alive) {
            throw new Error(`No tab with id: ${String(tabId)}.`);
          }

          return { id: tabId, title: '', url: '' };
        },
        query: async () => [
          { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
        ],
      },
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.openSessionTab({ sessionHandle: 'session-1' });
    alive = false;

    const refused = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: 88,
      toolName: 'browser_snapshot',
    });

    // A closed tab is not a blank one: the precheck answers instead of an attach against a dead target.
    expect(JSON.stringify(refused)).toContain('not inspectable');
  });

  it('stops vouching for a tab once the session that opened it ends', async () => {
    const cdp = createFakeCdp();
    const { controller } = createGroups();

    const runtime = createBrowserRuntime({
      debuggerApi: cdp.api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async () => ({ id: 88, title: '' }),
        get: async tabId => ({ id: tabId, title: '', url: '' }),
        query: async () => [
          { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
        ],
      },
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.openSessionTab({ sessionHandle: 'session-1' });
    await runtime.closeSession({ sessionHandle: 'session-1' });

    // The tab's own document is still blank and the browser withholds its url, so only the ended session can end
    // The voucher. A panel caller is in no group, which keeps the ended session itself what this call reads.
    cdp.setFrameUrl('about:blank');

    const refused = await runtime.runTool({
      arguments: {},
      caller: { conversationId: 'conversation-a', kind: 'panel', panelId: 'panel-1' },
      tabId: 88,
      toolName: 'browser_snapshot',
    });

    expect(JSON.stringify(refused)).toContain('not inspectable');
  });

  it('stops vouching for a session tab whose document committed a page the browser will not name', async () => {
    const cdp = createFakeCdp();
    const { controller } = createGroups();

    const runtime = createBrowserRuntime({
      debuggerApi: cdp.api,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabGroups: controller,
      tabsApi: {
        create: async () => ({ id: 88, title: '' }),
        // Without the `tabs` permission Chrome reports no url for a `chrome://` page.
        get: async tabId => ({ id: tabId, title: '', url: '' }),
        query: async () => [
          { active: true, id: TAB_ID, title: 'Example', url: MAIN_ORIGIN, windowId: 1 },
        ],
      },
    });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.openSessionTab({ sessionHandle: 'session-1' });
    // The tab committed a page the extension may not read: the debugger's frame URL is the evidence `tabs.Tab` withholds.
    cdp.setFrameUrl('chrome://settings');

    const refused = await runtime.runTool({
      arguments: {},
      caller: { conversationId: 'conversation-a', kind: 'panel', panelId: 'panel-1' },
      tabId: 88,
      takeOver: true,
      toolName: 'browser_snapshot',
    });

    expect(JSON.stringify(refused)).toContain('not inspectable');
  });

  it('reports no session tab when the browser cannot create tabs', async () => {
    const { runtime } = await createHarness({ share: false });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    await expect(runtime.openSessionTab({ sessionHandle: 'session-1' })).resolves.toBeUndefined();
  });

  it('keeps a session to its own tab group', async () => {
    const { controller } = createGroups();
    const { runtime } = await createHarness({ share: false, tabGroups: controller });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });

    // Nothing shared yet: the agent's tab id is outside its group.
    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toMatchObject({ kind: 'result', result: { ok: false } });

    await expect(runtime.shareActiveTab({ sessionHandle: 'session-1' })).resolves.toStrictEqual({
      groupId: 42,
      kind: 'shared',
      tabId: TAB_ID,
    });

    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
  });

  it('adds a tab opened from a session tab to that session', async () => {
    const { controller } = createGroups();
    const { runtime } = await createHarness({ share: false, tabGroups: controller });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1' });

    await runtime.noteTabCreated(8, TAB_ID);
    await runtime.noteTabCreated(9, 999);

    expect(controller.tabsForSession('session-1')).toStrictEqual([TAB_ID, 8]);
  });

  it('creates the session group with a tab opened before any tab was shared', async () => {
    const updates: { readonly groupId: number; readonly props: Record<string, unknown> }[] = [];
    const groupCalls: { readonly groupId?: number; readonly tabIds: readonly number[] }[] = [];
    const controller = createBrowserTabGroupController({
      api: {
        group: failFirstGroupCall(groupCalls),
        tabQuery: async () => [{ active: true, id: TAB_ID }],
        update: async (groupId, props) => {
          updates.push({ groupId, props });
        },
      },
    });
    const { runtime } = await createHarness({ share: false, tabGroups: controller });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1' });

    expect(controller.listSessions()[0]?.groupId).toBeUndefined();

    await runtime.noteTabCreated(8, TAB_ID);

    // The group was created from the session's own tab plus the opened one.
    expect(groupCalls).toStrictEqual([{ tabIds: [TAB_ID] }, { groupId: 42, tabIds: [8] }]);
    expect(controller.tabsForSession('session-1')).toStrictEqual([TAB_ID, 8]);
    expect(controller.listSessions()[0]?.groupId).toBe(42);
    expect(updates).toContainEqual({ groupId: 42, props: { color: 'grey', title: 'Kilo · Work' } });
  });

  it('ends the group as `Kilo · ended` and stops targeting its tabs', async () => {
    const { controller, updates } = createGroups();
    const { runtime } = await createHarness({ share: false, tabGroups: controller });

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-1' });

    await runtime.closeSession({ sessionHandle: 'session-1' });

    expect(updates.at(-1)).toStrictEqual({
      groupId: 42,
      props: { collapsed: true, color: 'grey', title: 'Kilo · ended' },
    });
    expect(runtime.listSessions()).toStrictEqual([
      { ended: true, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ]);

    // An ended session's tabs stay in the grey group but are no longer targetable.
    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      })
    ).resolves.toMatchObject({ kind: 'result', result: { ok: false } });
  });

  it('serves a session from a restarted worker on the tab its group had', async () => {
    // `storage.session` as both workers share it.
    const store: { sessions?: PersistedTabGroupSession[] } = {};
    const persistence: BrowserTabGroupPersistence = {
      read: async () => store.sessions,
      write: async sessions => {
        store.sessions = [...sessions];
      },
    };
    const groupsOfWorker = () =>
      createBrowserTabGroupController({
        api: { tabQuery: async () => [{ active: true, id: TAB_ID }] },
        persistence,
      });
    const before = await createHarness({ share: false, tabGroups: groupsOfWorker() });
    const first = createRuntimeBrowserBridge({ runtime: () => before.runtime });

    await first.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-1',
      title: 'Work',
    });
    await first.shareActiveTab({ controllerId: 'controller-1', sessionHandle: 'session-1' });
    await fastWaitFor(() => {
      expect(store.sessions?.[0]?.tabs).toStrictEqual([TAB_ID]);
    });

    // The worker stops: nothing in memory survives, storage.session does.
    const after = await createHarness({ share: false, tabGroups: groupsOfWorker() });
    const second = createRuntimeBrowserBridge({ runtime: () => after.runtime });
    const snapshot = await second.callTool('controller-1', {
      arguments: {},
      authorized: [readGrant],
      name: 'browser_snapshot',
      sessionHandle: 'session-1',
    });

    expect(snapshot).toMatchObject({ content: [{ type: 'text' }] });
    expect(after.runtime.listSessions()).toStrictEqual([
      { ended: false, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ]);
  });

  it('asks a panel to confirm the take-over of a tab only the stored groups name', async () => {
    const stored: PersistedTabGroupSession[] = [
      { ended: false, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ];
    const { cdp, runtime } = await createHarness({
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: { read: async () => stored, write: async () => {} },
      }),
    });

    // The restarted worker's first call is the panel's: nothing has read the stored sessions yet.
    await expect(
      runtime.runTool({
        arguments: { target: '#pay' },
        caller: panel(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      })
    ).resolves.toStrictEqual({
      kind: 'needs_take_over',
      owner: { sessionHandle: 'session-1', title: 'Work' },
    });
    expect(cdp.commands()).not.toContain('Input.dispatchMouseEvent');
  });

  it('hands a workflow run a stored session’s tab only from the panel that took it over', async () => {
    const stored: PersistedTabGroupSession[] = [
      { ended: false, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ];
    const { leases, runtime } = await createHarness({
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: { read: async () => stored, write: async () => {} },
      }),
    });
    const run: BrowserCaller = { kind: 'workflow', runId: 'run-1' };

    // The restarted worker's first message is the run's: nothing has read the stored sessions yet.
    await expect(
      runtime.evalInTab({
        caller: run,
        code: 'return 1;',
        expectedOrigin: MAIN_ORIGIN,
        tabId: TAB_ID,
      })
    ).resolves.toStrictEqual({ error: TAB_BUSY_ERROR, ok: false });
    await expect(runtime.claimTab({ caller: run, tabId: TAB_ID })).resolves.toBe(false);
    await expect(runtime.claimTab({ caller: run, from: panel(), tabId: TAB_ID })).resolves.toBe(
      false
    );

    await leases.acquire(TAB_ID, panel(), {
      owner: { sessionHandle: 'session-1' },
      takeOver: true,
    });
    await expect(runtime.claimTab({ caller: run, from: panel(), tabId: TAB_ID })).resolves.toBe(
      true
    );
  });

  it('restores a session without the tab that closed while no worker ran', async () => {
    const stored: PersistedTabGroupSession[] = [
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID, 99], title: 'Work' },
    ];
    const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };
    const { runtime } = await createHarness({
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: { read: async () => stored, write: async () => {} },
      }),
      tabsApi: {
        get: async tabId => {
          if (tabId !== TAB_ID) {
            throw new Error(`No tab with id: ${tabId}.`);
          }

          return tab;
        },
        query: async () => [tab],
      },
    });

    await runtime.restoreSessions();

    expect(runtime.listSessions()).toStrictEqual([
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ]);
  });

  it('reads the stored sessions again after a failed read', async () => {
    const stored: PersistedTabGroupSession[] = [
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ];
    let readable = false;
    const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };
    const { runtime } = await createHarness({
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: {
          read: () =>
            readable ? Promise.resolve(stored) : Promise.reject(new Error('storage busy')),
          write: async () => {},
        },
      }),
      tabsApi: { get: async () => tab, query: async () => [tab] },
    });

    await runtime.restoreSessions();
    expect(runtime.listSessions()).toStrictEqual([]);

    readable = true;
    await runtime.restoreSessions();
    expect(runtime.listSessions()).toStrictEqual([
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [TAB_ID], title: 'Work' },
    ]);
  });

  it('revokes a live session tab, canceling its in-flight call and detaching the debugger', async () => {
    const { controller } = createGroups();
    const { cdp, leases, runtime } = await createHarness({ tabGroups: controller });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Accessibility.getFullAXTree': async () => {
        reached.resolve();
        await release.promise;

        return { nodes: MAIN_TREE.nodes };
      },
    });

    const pending = runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    await reached.promise;
    expect(leases.holder(TAB_ID)?.caller.kind).toBe('agent');

    await runtime.noteTabGroupUpdated(TAB_ID, -1);
    expect(controller.listSessions()[0]?.tabs).toStrictEqual([]);
    expect(leases.holder(TAB_ID)).toBeUndefined();

    release.resolve();
    const outcome = await pending;

    expect(outcome).toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    expect(cdp.detachedTabs()).toContain(TAB_ID);
  });

  it('keeps the debugger attached to a revoked session tab while a panel holds it', async () => {
    const { controller } = createGroups();
    const { cdp, leases, runtime } = await createHarness({ tabGroups: controller });

    await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });
    await leases.acquire(TAB_ID, panel(), { takeOver: true });
    expect(leases.holder(TAB_ID)?.caller.kind).toBe('panel');

    await runtime.noteTabGroupUpdated(TAB_ID, 99);

    expect(controller.listSessions()[0]?.tabs).toStrictEqual([]);
    expect(cdp.detachedTabs()).not.toContain(TAB_ID);
  });

  it('restores a session without the tab that left its group while no worker ran', async () => {
    const stored: PersistedTabGroupSession[] = [
      {
        ended: false,
        groupId: 42,
        sessionHandle: 'session-1',
        tabs: [TAB_ID, 99],
        title: 'Work',
      },
    ];
    const tabs = new Map<number, BrowserTabInfo>([
      [TAB_ID, { groupId: -1, id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` }],
      [99, { groupId: 42, id: 99, title: 'Other', url: `${MAIN_ORIGIN}/other` }],
    ]);
    const { runtime } = await createHarness({
      share: false,
      tabGroups: createBrowserTabGroupController({
        api: {},
        persistence: { read: async () => stored, write: async () => {} },
      }),
      tabsApi: {
        get: async tabId => {
          const tab = tabs.get(tabId);

          if (tab === undefined) {
            throw new Error(`No tab with id: ${tabId}.`);
          }

          return tab;
        },
        query: async () => [...tabs.values()],
      },
    });

    await runtime.restoreSessions();

    expect(runtime.listSessions()).toStrictEqual([
      { ended: false, groupId: 42, sessionHandle: 'session-1', tabs: [99], title: 'Work' },
    ]);
  });

  it('rejects a call queued behind another when its tab leaves the session group', async () => {
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({ tabGroups: controller });
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const snapshot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    cdp.setHandlers({
      'Accessibility.getFullAXTree': async () => {
        reached.resolve();
        await release.promise;

        return { nodes: MAIN_TREE.nodes };
      },
    });

    const first = snapshot();

    await reached.promise;
    const second = snapshot();

    await Promise.resolve();
    await Promise.resolve();
    await runtime.noteTabGroupUpdated(TAB_ID, -1);
    release.resolve();

    await expect(first).resolves.toMatchObject({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    await expect(second).resolves.toStrictEqual({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });
  });

  it('rejects a queued call whose tab a panel took and already released', async () => {
    const { cdp, leases, runtime } = await createHarness();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const snapshot = () =>
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    cdp.setHandlers({
      'Accessibility.getFullAXTree': async () => {
        reached.resolve();
        await release.promise;

        return { nodes: MAIN_TREE.nodes };
      },
    });

    const first = snapshot();

    await reached.promise;
    const second = snapshot();

    await Promise.resolve();
    await Promise.resolve();
    await leases.acquire(TAB_ID, panel(), { takeOver: true });
    leases.release(TAB_ID, panel());
    release.resolve();
    await first;

    await expect(second).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
  });

  it('rejects a call waiting for a lease when its session loses the tab', async () => {
    const { controller } = createGroups();
    const { cdp, leases, runtime } = await createHarness({ tabGroups: controller });

    await leases.acquire(TAB_ID, panel(), { takeOver: true });
    const pending = runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    await Promise.resolve();
    await runtime.noteTabGroupUpdated(TAB_ID, -1);

    await expect(pending).resolves.toStrictEqual({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });
    expect(cdp.commands()).not.toContain('Accessibility.getFullAXTree');
  });

  it('does not restore an interceptor for a tab that left while hydration was pending', async () => {
    const { persistence, store } = createInterceptPersistence();
    store.set(RESPONSE_INTERCEPT_STATE_KEY, {
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
      late: {},
    });
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    let parked = false;
    const tab: BrowserTabInfo = {
      id: TAB_ID,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    };
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        if (tabId === TAB_ID && !parked) {
          parked = true;
          reached.resolve();
          await gate.promise;
        }

        return tab;
      },
      query: async () => [tab],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      tabGroups: controller,
      tabsApi,
    });

    await reached.promise;
    await runtime.noteTabGroupUpdated(TAB_ID, -1);
    gate.resolve();
    await runtime.suspend();

    expect(cdp.commands()).not.toContain('Fetch.enable');
  });

  it('drops console entries whose source is a withheld frame origin', async () => {
    const { cdp, runtime } = await createHarness();

    // The tab's session subscribes to the debugger events on its first call.
    await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    cdp.emit('Log.entryAdded', {
      entry: {
        level: 'error',
        text: 'frame secret',
        timestamp: Date.now(),
        url: `${FRAME_ORIGIN}/widget.js`,
      },
    });
    cdp.emit('Log.entryAdded', {
      entry: {
        level: 'error',
        text: 'page error',
        timestamp: Date.now(),
        url: `${MAIN_ORIGIN}/app.js`,
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: { all: true, level: 'info' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_console_messages',
    });

    const { result } = expectResult(outcome, `expected console output: ${JSON.stringify(outcome)}`);
    const text = String(result.value);

    expect(text).toContain('page error');
    expect(text).not.toContain('frame secret');
  });

  it('runs browser_evaluate through the tab debugger, never an extension-privileged context', async () => {
    const { cdp, runtime } = await createHarness();

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { function: '() => document.title' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_evaluate',
    });

    expect(outcome.kind).toBe('result');
    expect(cdp.commands()).toContain('Runtime.evaluate');
  });

  it('offers no cookie or storage tool to an agent', async () => {
    const { BROWSER_TOOL_CONTRACT } = await import('./browser-tool-contract');
    const names = BROWSER_TOOL_CONTRACT.map(entry => entry.name);

    expect(
      names.filter(name => /cookie|storage|localStorage|sessionStorage/u.test(name))
    ).toStrictEqual([]);
  });

  it('keeps the panel caller unfiltered: its snapshot includes the iframe content', async () => {
    const { runtime } = await createHarness({ share: false });

    const outcome = await runtime.runTool({
      arguments: {},
      caller: { conversationId: 'conversation-a', kind: 'panel', panelId: 'panel-1' },
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    const { result, withheldFrames } = expectResult(outcome, 'expected a snapshot result');

    expect(String(result.value)).toContain('leaked frame text');
    expect(withheldFrames).toBeUndefined();
    expect(ORIGIN_CHANGED_ERROR).toBeTruthy();
  });
});

/** Page commands the renderer cannot answer while a JavaScript dialog is open, as measured on Chromium. */
const RENDERER_COMMANDS = [
  'Accessibility.getFullAXTree',
  'DOM.describeNode',
  'DOM.getBoxModel',
  'DOM.getDocument',
  'DOM.querySelectorAll',
  'DOM.resolveNode',
  'DOM.scrollIntoViewIfNeeded',
  'Emulation.setFocusEmulationEnabled',
  'Page.captureScreenshot',
  'Page.getFrameTree',
  'Page.getLayoutMetrics',
  'Runtime.callFunctionOn',
  'Runtime.evaluate',
  'Target.setAutoAttach',
] as const;

/**
 * Chrome around a JavaScript dialog: the page opens it from a click's handler
 * (or, with `opener`, from another command), and from then on neither that
 * command nor any renderer command answers until `Page.handleJavaScriptDialog`
 * closes the dialog.
 */
const pageDialog = (
  cdp: FakeCdp,
  dialog: {
    /** `null` emits no frame id, the case where the browser named no frame. */
    readonly frameId?: string | null;
    readonly message: string;
    readonly type: string;
    readonly url?: string;
  },
  opener = 'Input.dispatchMouseEvent'
) => {
  // The dialog the page holds open, closed by its answer.
  const page: { open?: PromiseWithResolvers<void> } = {};
  const answers: Record<string, unknown>[] = [];
  const handlers: Record<string, CdpHandler> = {};
  // Declines to answer itself, so the fake's own answer follows once the dialog is closed.
  const blocked: CdpHandler = async () => {
    await page.open?.promise;
  };

  for (const method of RENDERER_COMMANDS) {
    handlers[method] = blocked;
  }

  handlers[opener] = async params => {
    await page.open?.promise;

    // A click's handler runs on the release; any other opener opens the dialog on its own.
    if (opener === 'Input.dispatchMouseEvent' && params?.['type'] !== 'mouseReleased') {
      return;
    }

    const opened = Promise.withResolvers<void>();

    page.open = opened;
    // Chrome reports the frame that opened the dialog; its origin comes from the frame tree the browser computed.
    const { frameId = 'main', ...rest } = dialog;

    cdp.emit('Page.javascriptDialogOpening', {
      ...(frameId === null ? {} : { frameId }),
      url: `${MAIN_ORIGIN}/dashboard`,
      ...rest,
    });
    await opened.promise;
  };
  handlers['Page.handleJavaScriptDialog'] = params => {
    answers.push(params ?? {});
    cdp.emit('Page.javascriptDialogClosed', { result: params?.['accept'] === true });
    page.open?.resolve();
    delete page.open;

    return {};
  };
  cdp.setHandlers(handlers);

  return { answers, blocked };
};

const ALERT_STATE =
  '### Modal state\n- ["alert" dialog with message "Saved"]: can be handled by browser_handle_dialog';

describe('agent browser calls on a page with a JavaScript dialog', () => {
  const call = (runtime: BrowserRuntime, toolName: string, args: Record<string, unknown> = {}) =>
    runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: args,
      caller: agent(),
      tabId: TAB_ID,
      toolName,
    });

  it('answers a click that opens a dialog with the modal state instead of waiting for the click', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, { message: 'Saved', type: 'alert' });

    await expect(call(runtime, 'browser_click', { target: '#save' })).resolves.toStrictEqual({
      kind: 'result',
      result: { ok: true, value: ALERT_STATE },
    });
  });

  it('refuses every other tool on the tab until the dialog is answered, without touching the page', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, { message: 'Saved', type: 'alert' });
    await call(runtime, 'browser_click', { target: '#save' });
    const sentBefore = cdp.commands().length;

    await expect(call(runtime, 'browser_snapshot')).resolves.toStrictEqual({
      kind: 'result',
      result: {
        error: `Tool "browser_snapshot" does not handle the modal state.\n\n${ALERT_STATE}`,
        ok: false,
      },
    });
    await expect(
      call(runtime, 'browser_navigate', { url: `${MAIN_ORIGIN}/next` })
    ).resolves.toMatchObject({ result: { ok: false } });
    expect(cdp.commands()).toHaveLength(sentBefore);
  });

  it('accepts a prompt with the text given, and the tab takes other tools again', async () => {
    const { cdp, runtime } = await createHarness();
    const dialog = pageDialog(cdp, { message: 'Your name?', type: 'prompt' });

    await call(runtime, 'browser_click', { target: '#ask' });

    await expect(
      call(runtime, 'browser_handle_dialog', { accept: true, promptText: 'Ada' })
    ).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true, value: { accepted: true, type: 'prompt' } },
    });
    expect(dialog.answers).toStrictEqual([{ accept: true, promptText: 'Ada' }]);
    expect(String(expectResult(await call(runtime, 'browser_snapshot')).result.value)).toContain(
      'Pay now'
    );
  });

  it('dismisses a confirm', async () => {
    const { cdp, runtime } = await createHarness();
    const dialog = pageDialog(cdp, { message: 'Delete it?', type: 'confirm' });

    await call(runtime, 'browser_click', { target: '#delete' });

    await expect(call(runtime, 'browser_handle_dialog', { accept: false })).resolves.toMatchObject({
      result: { ok: true, value: { accepted: false, type: 'confirm' } },
    });
    expect(dialog.answers).toStrictEqual([{ accept: false }]);
  });

  it('answers any call during which the page opens a dialog, not only a click', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, { message: 'Saved', type: 'alert' }, 'Accessibility.getFullAXTree');

    await expect(call(runtime, 'browser_snapshot')).resolves.toStrictEqual({
      kind: 'result',
      result: { ok: true, value: ALERT_STATE },
    });
  });

  it('withholds the message of a dialog from a frame the agent may not read', async () => {
    const { cdp, runtime } = await createHarness();

    // The widget frame (f1) is cross-origin and the agent holds no read grant for it.
    pageDialog(cdp, {
      frameId: 'f1',
      message: 'Card declined',
      type: 'alert',
      url: `${FRAME_ORIGIN}/widget`,
    });

    await expect(call(runtime, 'browser_click', { target: '#save' })).resolves.toStrictEqual({
      kind: 'result',
      result: {
        ok: true,
        value:
          '### Modal state\n- ["alert" dialog (message withheld: no read permission for the frame that opened it)]: can be handled by browser_handle_dialog',
      },
    });
  });

  it('withholds the message of an about:blank dialog whose creating frame is cross-origin', async () => {
    const { cdp, runtime } = await createHarness();
    const payOrigin = 'https://pay.example.com';

    pageDialog(
      cdp,
      { frameId: 'blank', message: 'Pay now?', type: 'confirm', url: 'about:blank' },
      'Runtime.evaluate'
    );
    // The browser reports the blank frame's origin as the pay frame's, which is what decides both the reading and the answer.
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'pay', securityOrigin: payOrigin, url: `${payOrigin}/checkout` } },
            { frame: { id: 'blank', securityOrigin: payOrigin, url: 'about:blank' } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });

    await expect(call(runtime, 'browser_click', { target: '#pay' })).resolves.toStrictEqual({
      kind: 'result',
      result: {
        ok: true,
        value:
          '### Modal state\n- ["confirm" dialog (message withheld: no read permission for the frame that opened it)]: can be handled by browser_handle_dialog',
      },
    });
  });

  it('shows an about:blank dialog’s message when its creating frame is an origin the agent may read', async () => {
    const { cdp, runtime } = await createHarness();

    // The blank frame the top page created carries the tab's origin, which the harness's read grant covers.
    pageDialog(
      cdp,
      { frameId: 'blank', message: 'Saved', type: 'alert', url: 'about:blank' },
      'Runtime.evaluate'
    );
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'blank', securityOrigin: MAIN_ORIGIN, url: 'about:blank' } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });

    const shown = await call(runtime, 'browser_click', { target: '#save' });

    expect(shown.kind === 'result' && shown.result.ok ? String(shown.result.value) : '').toContain(
      'dialog with message "Saved"'
    );
  });

  it('judges a dialog answer by the origin of the frame that opened it, not the tab’s document', async () => {
    const { cdp, runtime } = await createHarness();
    const payOrigin = 'https://pay.example.com';

    // A confirm opened by a cross-origin frame: its handler resumes in that frame when answered.
    pageDialog(
      cdp,
      { frameId: 'pay', message: 'Pay now?', type: 'confirm', url: `${payOrigin}/checkout` },
      'Runtime.evaluate'
    );
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'pay', securityOrigin: payOrigin, url: `${payOrigin}/checkout` } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });
    await call(runtime, 'browser_click', { target: '#pay' });

    // The tab's own act grant covers nothing here: the answer acts in the frame's origin.
    await expect(call(runtime, 'browser_handle_dialog', { accept: true })).resolves.toStrictEqual({
      items: [{ class: 'act', origin: payOrigin }],
      kind: 'needs_permission',
      result: {
        error: NEEDS_PERMISSION_ERROR,
        ok: false,
      },
      step: {
        argumentsHash: hashBrowserToolArguments({ accept: true }),
        tool: 'browser_handle_dialog',
      },
    });
  });

  it('answers an about:blank dialog from a frame the top page created with the tab’s own grant', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(
      cdp,
      { frameId: 'blank', message: 'Saved', type: 'alert', url: 'about:blank' },
      'Runtime.evaluate'
    );
    // A blank frame the top document created inherits the tab's origin; the browser says so in its frame tree.
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'blank', securityOrigin: MAIN_ORIGIN, url: 'about:blank' } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });
    await call(runtime, 'browser_click', { target: '#save' });

    await expect(call(runtime, 'browser_handle_dialog', { accept: true })).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true, value: { accepted: true, type: 'alert' } },
    });
  });

  it('requires the cross-origin creator’s grant for an about:blank dialog it opened, not the tab’s', async () => {
    const { cdp, runtime } = await createHarness();
    const payOrigin = 'https://pay.example.com';

    pageDialog(
      cdp,
      { frameId: 'blank', message: 'Pay now?', type: 'confirm', url: 'about:blank' },
      'Runtime.evaluate'
    );
    // The pay frame created the blank frame, so the browser reports the blank frame's origin as the pay one.
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'pay', securityOrigin: payOrigin, url: `${payOrigin}/checkout` } },
            { frame: { id: 'blank', securityOrigin: payOrigin, url: 'about:blank' } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });
    await call(runtime, 'browser_click', { target: '#pay' });

    // The tab's act grant covers nothing here: the answer resumes a handler in the pay origin.
    await expect(call(runtime, 'browser_handle_dialog', { accept: true })).resolves.toStrictEqual({
      items: [{ class: 'act', origin: payOrigin }],
      kind: 'needs_permission',
      result: { error: NEEDS_PERMISSION_ERROR, ok: false },
      step: {
        argumentsHash: hashBrowserToolArguments({ accept: true }),
        tool: 'browser_handle_dialog',
      },
    });

    // Granted on the creator's origin, the same answer goes through.
    await expect(
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant, { class: 'act', origin: payOrigin }] },
        arguments: { accept: true },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_handle_dialog',
      })
    ).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true, value: { accepted: true, type: 'confirm' } },
    });
  });

  it('refuses a dialog whose frame the browser never named, rather than guessing from its url', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(
      cdp,
      // A blank url alone would look like the tab's own origin; without the frame it is unknowable.
      { frameId: null, message: 'Saved', type: 'alert', url: 'about:blank' },
      'Runtime.evaluate'
    );
    await call(runtime, 'browser_click', { target: '#save' });

    await expect(call(runtime, 'browser_handle_dialog', { accept: true })).resolves.toMatchObject({
      items: [{ class: 'act', origin: 'opaque:null' }],
      kind: 'needs_permission',
    });
  });

  it('still refuses a dialog from a genuinely opaque frame, which inherits nothing', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, {
      frameId: null,
      message: 'Saved',
      type: 'alert',
      url: 'data:text/html,<p>hi</p>',
    });
    await call(runtime, 'browser_click', { target: '#save' });

    await expect(call(runtime, 'browser_handle_dialog', { accept: true })).resolves.toStrictEqual({
      items: [{ class: 'act', origin: 'opaque:null' }],
      kind: 'needs_permission',
      result: { error: NEEDS_PERMISSION_ERROR, ok: false },
      step: {
        argumentsHash: hashBrowserToolArguments({ accept: true }),
        tool: 'browser_handle_dialog',
      },
    });
  });

  it('answers a dialog a granted frame opened once that frame’s origin is granted', async () => {
    const { cdp, runtime } = await createHarness();
    const payOrigin = 'https://pay.example.com';

    pageDialog(
      cdp,
      { frameId: 'pay', message: 'Pay now?', type: 'confirm', url: `${payOrigin}/checkout` },
      'Runtime.evaluate'
    );
    cdp.setHandlers({
      'Page.getFrameTree': () => ({
        frameTree: {
          childFrames: [
            { frame: { id: 'pay', securityOrigin: payOrigin, url: `${payOrigin}/checkout` } },
          ],
          frame: { id: 'main', securityOrigin: MAIN_ORIGIN, url: `${MAIN_ORIGIN}/dashboard` },
        },
      }),
    });
    await call(runtime, 'browser_click', { target: '#pay' });

    const answered = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'act', origin: payOrigin }] },
      arguments: { accept: true },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_handle_dialog',
    });

    expect(answered).toMatchObject({
      kind: 'result',
      result: { ok: true, value: { accepted: true, type: 'confirm' } },
    });
  });

  it('tells a safe-mode panel the dialog is the user’s to answer, naming no tool it cannot call', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, { message: 'Saved', type: 'alert' });

    await expect(
      runtime.runTool({
        arguments: { target: '#save' },
        caller: panel(),
        safeMode: true,
        tabId: TAB_ID,
        // The agent session holds this tab, so the panel's call is a take-over first.
        takeOver: true,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({
      kind: 'result',
      result: {
        ok: true,
        value:
          '### Modal state\n- ["alert" dialog with message "Saved"]: answer it on the page; this mode cannot answer dialogs',
      },
    });
  });

  it('names the panel’s own answering tool to the panel', async () => {
    const { cdp, runtime } = await createHarness();

    pageDialog(cdp, { message: 'Saved', type: 'alert' });

    await expect(
      runtime.runTool({
        arguments: { target: '#save' },
        caller: panel(),
        tabId: TAB_ID,
        // The agent session holds this tab, so the panel's call is a take-over first.
        takeOver: true,
        toolName: 'kilo_browser_click',
      })
    ).resolves.toStrictEqual({
      kind: 'result',
      result: {
        ok: true,
        value:
          '### Modal state\n- ["alert" dialog with message "Saved"]: can be handled by kilo_browser_handle_dialog',
      },
    });
  });

  it('refuses, rather than asks about, a call whose page checks a dialog interrupted', async () => {
    const { cdp, runtime } = await createHarness();

    // The page opens the dialog while the call's own checks read it, before the click runs.
    pageDialog(cdp, { message: 'Saved', type: 'alert' }, 'Runtime.callFunctionOn');

    await expect(call(runtime, 'browser_click', { target: '#save' })).resolves.toStrictEqual({
      kind: 'result',
      result: {
        error: `Tool "browser_click" does not handle the modal state.\n\n${ALERT_STATE}`,
        ok: false,
      },
    });
  });

  it('keeps the approval of a sensitive step that an open dialog refused', async () => {
    const { cdp, runtime } = await createHarness();
    const type = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#cc', text: 'hunter2' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_type',
      });

    cdp.setProbe({ fields: [{ kind: 'password' }], paymentFormSubmit: false });
    const stepToken = expectStepToken(await type([]));

    cdp.emit('Page.javascriptDialogOpening', {
      frameId: 'main',
      message: 'Saved',
      type: 'alert',
      url: `${MAIN_ORIGIN}/dashboard`,
    });
    await expect(type([stepToken])).resolves.toMatchObject({ result: { ok: false } });
    await call(runtime, 'browser_handle_dialog', { accept: true });

    // The refusal ran no check, so the approval is still there for the step it was given for.
    await expect(type([stepToken])).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
  });

  it('turns frame auto-attach back on for a tab shared with a new session after the earlier one left the group', async () => {
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({ tabGroups: controller });
    const snapshot = (sessionHandle: string) =>
      runtime.runTool({
        agent: { authorized: [readGrant] },
        arguments: {},
        caller: agent(sessionHandle),
        tabId: TAB_ID,
        toolName: 'browser_snapshot',
      });

    await expect(snapshot('session-1')).resolves.toMatchObject({ kind: 'result' });
    expect(cdp.commands().filter(method => method === 'Target.setAutoAttach')).toHaveLength(1);

    await runtime.noteTabGroupUpdated(TAB_ID, -1);
    await runtime.openSession({
      controllerId: 'controller-2',
      sessionHandle: 'session-2',
      title: 'Next',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-2', tabId: TAB_ID });

    await expect(snapshot('session-2')).resolves.toMatchObject({ kind: 'result' });
    expect(cdp.commands().filter(method => method === 'Target.setAutoAttach')).toHaveLength(2);
  });

  it('turns frame auto-attach on after a dialog that was open at the session’s first call is answered', async () => {
    const { cdp, runtime } = await createHarness();

    // The panel's snapshot meets the dialog, so the agent's first call finds it open.
    const dialog = pageDialog(
      cdp,
      { message: 'Saved', type: 'alert' },
      'Accessibility.getFullAXTree'
    );
    await runtime.runTool({
      arguments: {},
      caller: panel(),
      tabId: TAB_ID,
      toolName: 'kilo_browser_snapshot',
    });
    runtime.releaseCaller(panel());
    await call(runtime, 'browser_handle_dialog', { accept: true });
    cdp.setHandlers({ 'Accessibility.getFullAXTree': dialog.blocked });
    await call(runtime, 'browser_snapshot');

    expect(cdp.commands().filter(method => method === 'Target.setAutoAttach')).toHaveLength(1);
  });
});

describe('the download hold on a real call', () => {
  /** A hold over the fake downloads, with the reports it queued in order. */
  const holdOver = (downloads: FakeDownloads) => {
    const reports: DownloadHoldReport[] = [];
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: report => reports.push(report),
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });

    return { hold, reports };
  };

  it('names browser_tabs new for a file the step’s own tab started, not the earlier navigate on the caller’s', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const created: Record<string, unknown>[] = [];
    const newTab = TAB_ID + 6;
    const url = `${MAIN_ORIGIN}/report.txt`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const tabsApi = {
      create: async (properties: { readonly url?: string } = {}) => {
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank', windowId: 1 };
      },
      get: async (tabId: number) =>
        tabId === newTab
          ? { id: newTab, title: '', url, windowId: 1 }
          : { id: TAB_ID, title: 'Example', url: dashboard, windowId: 1 },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: () => {},
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: dashboard, windowId: 1 },
      ],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });
    const authorized = [readGrant, actGrant, { class: 'navigate' as const, origin: MAIN_ORIGIN }];

    // A navigation downloads with no referrer and no announcement: the item's url, and the call's own
    // Expectation, are the only ties the hold has to the tab that asked for the file.
    cdp.setHandlers({
      'Page.navigate': (_params, target) => {
        if (target?.tabId === newTab) {
          hold.handle({ id: 71, url }, () => {});
        }

        return { frameId: 'main' };
      },
    });

    // The caller's tab navigated a moment ago, so its expectation is still live while the tabs call runs.
    const navigated = await runtime.runTool({
      agent: { authorized },
      arguments: { url: dashboard },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(navigated.kind).toBe('result');

    const guarded = await runtime.runTool({
      agent: { authorized },
      arguments: { action: 'new', url },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_tabs',
    });

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    // The file belongs to the tab the step opened, so the step the model repeats is the call it made.
    expect(guarded.step).toStrictEqual({
      argumentsHash: hashBrowserToolArguments({ action: 'new', url }),
      tool: 'browser_tabs',
    });
    expect(downloads.cancelled).toStrictEqual([71]);
    // The tab opens blank, and the url loads through the guarded navigate on it.
    expect([created.length, created[0]?.['url']]).toStrictEqual([1, 'about:blank']);
  });

  it('reports a download the hold decided during a read as the earlier call’s step', async () => {
    const downloads = createFakeDownloads();
    const { hold: real } = holdOver(downloads);
    const step = {
      argumentHash: hashStepTokenArguments({ target: '#pay' }),
      description: "click on '#pay'",
      noun: 'click',
      origin: MAIN_ORIGIN,
      session: 'session-1',
      tabId: TAB_ID,
      toolName: 'browser_click',
      wireArgumentHash: hashBrowserToolArguments({ target: '#pay' }),
    } satisfies NonNullable<DownloadHoldReport['step']>;
    let readInFlight = false;
    const hold: DownloadHold = {
      ...real,
      drain: session => {
        const reports = real.drain(session);

        if (!readInFlight) {
          return reports;
        }

        readInFlight = false;

        return [
          ...reports,
          {
            filename: 'report.txt',
            kept: false,
            since: Date.now() + 1,
            step,
            tabId: TAB_ID,
            url: `${MAIN_ORIGIN}/report.txt`,
          },
        ];
      },
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const clicked = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(clicked.kind).toBe('result');

    readInFlight = true;

    const reported = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(reported).toMatchObject({ afterAction: true, kind: 'needs_permission' });
    expect(
      reported.kind === 'needs_permission' && !reported.result.ok ? reported.result.error : ''
    ).toContain("The click on '#pay' started a download of report.txt");
    expectStepToken(reported);
  });

  it('arms the approval before the tool runs, so its file lands and the second file is refused and reported', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const first = { filename: 'report.txt', id: 71, url: `${MAIN_ORIGIN}/report.txt` };
    const second = { filename: 'second.txt', id: 72, url: `${MAIN_ORIGIN}/second.txt` };
    const suggested: number[] = [];

    // One click starts two files: the approved target, then the one the approval does not cover. The press is the
    // Event that starts them, and the release that follows starts nothing.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          for (const file of [first, second]) {
            hold.handle({ id: file.id, referrer: dashboard, url: file.url }, () => {
              suggested.push(file.id);
            });
          }
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const guarded = await click();

    expect(guarded.kind).toBe('needs_permission');
    expect(suggested).toStrictEqual([71, 72]);
    // Both files were stopped, and both are named: the approval is for one of them.
    expect(
      guarded.kind === 'needs_permission' && !guarded.result.ok ? guarded.result.error : ''
    ).toContain('second.txt');

    const token = expectStepToken(guarded);

    suggested.length = 0;

    const approved = await click([token]);

    if (approved.kind !== 'result') {
      throw new Error(`expected the approved file to land, got ${JSON.stringify(approved)}`);
    }

    // The approved file was let through before the tool ran, and the second was stopped in the same gesture.
    expect(hold.needOf('session-1')?.kind).toBe('spent');
    expect(suggested).toStrictEqual([71, 72]);
    expect(String(approved.result.ok ? approved.result.value : '')).toContain('second.txt');
    expect(downloads.cancelled).toStrictEqual([71, 72, 72]);
  });

  it('names the step’s own file when the browser stops a second one first', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const own = { filename: 'report.txt', id: 61, url: `${MAIN_ORIGIN}/download` };
    const extra = { filename: 'second.txt', id: 62, url: `${MAIN_ORIGIN}/download-second` };
    const suggested: number[] = [];
    let repeat = false;

    // The click navigates the tab to the link's own attachment; the page script starts a second, different file.
    // Measured on real Chrome, that second file is refused 8 ms before the link's, so the stop order says nothing.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          const files = repeat
            ? [
                { filename: 'second.txt', id: 64, url: extra.url },
                { filename: 'report.txt', id: 63, url: own.url },
              ]
            : [extra, own];

          cdp.emit('Network.requestWillBeSent', {
            request: { method: 'GET', url: own.url },
            requestId: repeat ? 'repeat-document' : 'click-document',
            type: 'Document',
          });

          for (const file of files) {
            hold.handle(
              { filename: file.filename, id: file.id, referrer: dashboard, url: file.url },
              () => {
                suggested.push(file.id);
              }
            );
          }
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const guarded = await click();
    const refused =
      guarded.kind === 'needs_permission' && !guarded.result.ok ? guarded.result.error : '';

    // The one approval is for the link's own file — the document this call asked for — and the second file is named
    // Beside it, so the human is never asked for a file the model did not ask for.
    expect(refused).toContain('The download of report.txt was stopped');
    expect(refused).toContain('second.txt');

    const token = expectStepToken(guarded);

    suggested.length = 0;
    repeat = true;

    const approved = await click([token]);

    if (approved.kind !== 'result') {
      throw new Error(`expected the approved file to land, got ${JSON.stringify(approved)}`);
    }

    // The same gesture again: the approval keeps the link's file and stops the script's, which is reported on this
    // Very call, and the approval is spent on exactly the file it bought.
    expect(hold.needOf('session-1')?.kind).toBe('spent');
    expect(downloads.cancelled).toStrictEqual([62, 61, 64]);
    expect(String(approved.result.ok ? approved.result.value : '')).toContain('second.txt');
  });

  it('names the step’s own file when both files are documents and the sibling arrives first', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const own = { filename: 'report.txt', id: 81, url: `${MAIN_ORIGIN}/assets/report.txt?click=1` };
    const extra = {
      filename: 'second.txt',
      id: 82,
      url: `${MAIN_ORIGIN}/assets/second.txt?click=1`,
    };
    const suggested: number[] = [];
    let repeat = false;

    // Both files of the measured gesture are `Document` requests, so the set of this call's documents names neither:
    // Only their order does. The click's own link is requested first, and the page script's file follows. Here the
    // Browser stops the script's file first, which is what the failing trace showed.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          for (const url of [own.url, extra.url]) {
            cdp.emit('Network.requestWillBeSent', {
              request: { method: 'GET', url },
              requestId: `${repeat ? 'repeat' : 'click'}-document-${url}`,
              type: 'Document',
            });
          }

          const items = repeat
            ? [
                { file: extra, id: 84 },
                { file: own, id: 83 },
              ]
            : [
                { file: extra, id: 82 },
                { file: own, id: 81 },
              ];

          for (const { file, id } of items) {
            hold.handle({ filename: file.filename, id, referrer: dashboard, url: file.url }, () => {
              suggested.push(id);
            });
          }
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const guarded = await click();
    const refused =
      guarded.kind === 'needs_permission' && !guarded.result.ok ? guarded.result.error : '';

    // The approval buys the step's own file — the one this call requested first — and the sibling is named beside it.
    expect(refused).toContain('The download of report.txt was stopped');
    expect(refused).toContain('second.txt');

    const token = expectStepToken(guarded);

    suggested.length = 0;
    repeat = true;

    const approved = await click([token]);

    if (approved.kind !== 'result') {
      throw new Error(`expected the approved file to land, got ${JSON.stringify(approved)}`);
    }

    // The approval is spent on the file it named, whichever order the browser stopped the two in.
    expect(hold.needOf('session-1')).toMatchObject({
      filename: 'report.txt',
      kind: 'spent',
      target: { kind: 'url', url: own.url },
    });
    // The sibling was stopped on both gestures; the step's own file was cancelled only on the guarded one.
    expect([...downloads.cancelled].toSorted((left, right) => left - right)).toStrictEqual([
      81, 82, 84,
    ]);
    // The approved file was let through, never stopped, and the sibling was stopped again and reported.
    expect(suggested).toStrictEqual([83, 84]);
    expect(String(approved.result.ok ? approved.result.value : '')).toContain('second.txt');
  });

  it('answers an approved call the browser named no item for, and keeps the approval unspent', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    let repeat = false;

    // The guarded click starts the file and the hold stops it. The approved repeat's own file never reaches the
    // Hold at all: Chrome's multiple-downloads limiter refuses it, so no item is ever named for it.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed' && !repeat) {
          hold.handle({ filename: 'report.txt', id: 51, referrer: dashboard, url }, () => {});
          hold.handle(
            {
              filename: 'second.txt',
              id: 52,
              referrer: dashboard,
              url: `${MAIN_ORIGIN}/second.txt`,
            },
            () => {}
          );
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    // The guarded click starts the file and the hold stops it, so the refusal asks for the one file an approval buys.
    const guarded = await click();
    const token = expectStepToken(guarded);

    repeat = true;

    // The approved call waits the hold's own bound for the item its approval bought; the browser creates none, and
    // The call answers with what that means.
    const approved = await click([token]);

    // The one approval bought a file the browser never created: the model is told the browser refused it, and the
    // Approval is still unspent, so the repeat needs no second decision once the site is allowed.
    expect(approved).toMatchObject({
      afterAction: true,
      kind: 'needs_permission',
      result: { error: DOWNLOAD_BLOCKED_BY_BROWSER_ERROR, ok: false },
    });
    const armed = hold.needOf('session-1');

    expect(armed?.kind).toBe('armed');
    expect(downloads.cancelled).toStrictEqual([51, 52]);

    // No request named the step's own file among the two, so the approval is for the one url the human was shown.
    // The re-issued approval still buys exactly that, not any file of the page.
    expect(armed?.target).toStrictEqual({ kind: 'exact', url });
    await click([expectStepToken(approved)]);
    expect(hold.needOf('session-1')?.target).toStrictEqual({ kind: 'exact', url });
  });

  /**
   * The hold's own map of announcements is filled by the start-of-call drains, which are empty for the call that
   * actually starts the file. A page that hides its referrer leaves the item naming no tab at all, so the
   * announcement the tab makes while the tool runs is the only thing that can attribute it.
   */
  it('claims a no-referrer file the tab announces during the call, instead of letting it go as foreign', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const url = `${MAIN_ORIGIN}/report.txt`;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        // One press per click: the release that follows starts nothing.
        if (params?.['type'] === 'mousePressed') {
          cdp.emit('Browser.downloadWillBegin', {
            guid: 'no-referrer-1',
            suggestedFilename: 'report.txt',
            url,
          });
          // The item carries no referrer at all, which is what a `no-referrer` page produces.
          hold.handle({ id: 61, url }, () => {});
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The file belongs to this tab, so it is cancelled and reported as the agent's rather than saved as the user's.
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([61]);
    });
    expect(outcome.kind).toBe('needs_permission');
    expect(
      outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : ''
    ).toContain('report.txt');
  });

  it('does not blame the browser for an approved repeat whose own tool call failed', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    let repeat = false;

    // The guarded click starts the file and the hold stops it. The repeat then fails in the tool itself — the page
    // Is gone when the press is dispatched — which starts no download and says nothing about what the browser allowed.
    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          if (repeat) {
            throw new Error('The page was closed before the click could be dispatched.');
          }

          hold.handle({ filename: 'report.txt', id: 52, referrer: dashboard, url }, () => {});
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const guarded = await click([]);
    const token = expectStepToken(guarded);

    repeat = true;

    const failed = await click([token]);
    const error =
      failed.kind === 'result' && !failed.result.ok
        ? failed.result.error
        : `expected the tool's own failure, got ${JSON.stringify(failed)}`;

    // The model is told what actually failed, and the approval it already received is still unspent.
    expect(error).toContain('The page was closed before the click could be dispatched.');
    expect(error).not.toContain(DOWNLOAD_BLOCKED_BY_BROWSER_ERROR);
    expect(hold.needOf('session-1')?.kind).toBe('armed');
    expect(downloads.cancelled).toStrictEqual([52]);
  });

  /**
   * Chrome names a download up to 25 ms after the tool's own command answered, which is the whole reason the hold's
   * no-referrer wait and the settle's sign grace exist. A watch that stopped with the tool would drop that
   * announcement: the hold's map stays empty, its attribution wait expires, and a no-referrer file is saved.
   */
  it('hears an announcement that lands after the tool answered but inside the settle', async () => {
    const downloads = createFakeDownloads();
    const { hold: real } = holdOver(downloads);
    /** Resolves the first time the runtime opens a settle, so the announcement lands squarely inside it. */
    const { promise: settling, resolve: settleOpened } = Promise.withResolvers<void>();
    const hold: DownloadHold = {
      ...real,
      settle: async (session, window) => {
        settleOpened();

        return real.settle(session, window);
      },
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const url = `${MAIN_ORIGIN}/report.txt`;

    // The tool answers without naming a file: on real Chrome the announcement follows the command it caused.
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const call = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // Once the call is in its settle, the browser names the file — the late case a watch stopped with the tool drops.
    await settling;

    try {
      cdp.emit('Browser.downloadWillBegin', {
        guid: 'late-announcement',
        suggestedFilename: 'report.txt',
        url,
      });

      // The item carries no referrer, so the announcement just emitted is the only attribution it has.
      hold.handle({ filename: 'report.txt', id: 71, url }, () => {});

      const outcome = await call;

      // The hold claimed the late announcement, so the file was stopped and named rather than saved as the user's.
      expect(downloads.cancelled).toStrictEqual([71]);
      expect(outcome.kind).toBe('needs_permission');
      expect(
        outcome.kind === 'needs_permission' && !outcome.result.ok ? outcome.result.error : ''
      ).toContain('report.txt');
    } finally {
      await call;
    }
  });

  it('registers a popup tab with the hold when it is created from a session tab', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdOver(downloads);
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const { promise: popupInfo, resolve: resolvePopupInfo } =
      Promise.withResolvers<BrowserTabInfo>();
    const tabsApi: BrowserTabsApi = {
      get: tabId =>
        tabId === popupId ? popupInfo : { id: TAB_ID, title: 'Example', url: dashboard },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The popup opens after the opener's step: its registration and inherited step land before noteTabCreated awaits.
    const created = runtime.noteTabCreated(popupId, TAB_ID);

    // The page lookup answers asynchronously; its url lands on the registration made for this tab.
    resolvePopupInfo({ id: popupId, title: 'Popup', url: popupPage });
    await created;

    hold.handle(
      {
        id: 81,
        referrer: popupPage,
        url: `${MAIN_ORIGIN}/popup-report.txt`,
      },
      () => {}
    );

    // The popup's file is reported against the step that opened it, not dropped as a foreign download.
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([81]);
      expect(reports.find(report => report.tabId === popupId)?.step?.toolName).toBe(
        'browser_click'
      );
    });
  });

  it.each(['disposeTab', 'disposeCaller', 'closeSession'] as const)(
    'ignores a pending popup page lookup after %s',
    async teardown => {
      const downloads = createFakeDownloads();
      const base = createDownloadHold({
        cancel: async itemId => downloads.api.cancel?.(itemId),
        search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
        timings: whenRealTimers(SHORT_HOLD_TIMINGS),
      });
      const registrations: {
        readonly page: string;
        readonly session: string;
        readonly tabId: number;
      }[] = [];
      const hold: DownloadHold = {
        ...base,
        tab: input => {
          if ('tabId' in input) {
            registrations.push({
              page: input.page,
              session: input.session,
              tabId: input.tabId,
            });
          }

          base.tab(input);
        },
      };
      const popupId = 88;
      const popupPage = `${MAIN_ORIGIN}/popup`;
      const dashboard = `${MAIN_ORIGIN}/dashboard`;
      const { promise: popupInfo, resolve: resolvePopupInfo } =
        Promise.withResolvers<BrowserTabInfo>();
      const tabsApi: BrowserTabsApi = {
        get: tabId =>
          tabId === popupId ? popupInfo : { id: TAB_ID, title: 'Example', url: dashboard },
        query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
      };
      const { controller } = createGroups();
      const { runtime } = await createHarness({
        downloadHold: hold,
        downloadsApi: downloads.api,
        tabGroups: controller,
        tabsApi,
      });

      const created = runtime.noteTabCreated(popupId, TAB_ID);

      // The tab or its session ends while the page url lookup is still pending.
      if (teardown === 'disposeTab') {
        await runtime.disposeTab(popupId);
      } else if (teardown === 'disposeCaller') {
        runtime.disposeCaller(agent());
      } else {
        await runtime.closeSession({ sessionHandle: 'session-1' });
      }

      // The stale lookup must not restore the tab in the hold after teardown.
      resolvePopupInfo({ id: popupId, title: 'Popup', url: popupPage });
      await created;

      expect(registrations).toStrictEqual([{ page: '', session: 'session-1', tabId: popupId }]);
    }
  );

  it('keeps a newer popup page when an earlier lookup resolves late', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdOver(downloads);
    const popupId = 88;
    const stalePage = `${MAIN_ORIGIN}/stale-popup`;
    const freshPage = `${MAIN_ORIGIN}/fresh-popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const { promise: staleInfo, resolve: resolveStaleInfo } =
      Promise.withResolvers<BrowserTabInfo>();
    let popupLookups = 0;
    type UpdatedListener = Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0];
    const updatedListeners: UpdatedListener[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== popupId) {
          return { id: TAB_ID, title: 'Example', url: dashboard };
        }

        popupLookups += 1;

        return popupLookups === 1 ? { id: popupId, title: 'Popup', url: 'about:blank' } : staleInfo;
      },
      onUpdated: {
        addListener: listener => {
          updatedListeners.push(listener);
        },
        removeListener: () => {
          updatedListeners.length = 0;
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    await runtime.noteTabCreated(popupId, TAB_ID);

    // A completion event starts a lookup that will answer with the stale page.
    for (const listener of updatedListeners) {
      listener(popupId, { status: 'complete' }, {});
    }

    expect(popupLookups).toBe(2);

    // The document then reports its newer url before that lookup answers.
    for (const listener of updatedListeners) {
      listener(popupId, { url: freshPage }, { url: freshPage });
    }

    resolveStaleInfo({ id: popupId, title: 'Popup', url: stalePage });
    await Promise.resolve();
    await Promise.resolve();

    hold.handle(
      {
        id: 87,
        referrer: freshPage,
        url: `${MAIN_ORIGIN}/fresh-report.txt`,
      },
      () => {}
    );

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([87]);
      expect(reports.find(report => report.tabId === popupId)?.step?.toolName).toBe(
        'browser_click'
      );
    });
  });

  it('keeps a pending popup page lookup across an update with no page url', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdOver(downloads);
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const { promise: pendingInfo, resolve: resolvePendingInfo } =
      Promise.withResolvers<BrowserTabInfo>();
    let popupLookups = 0;
    type UpdatedListener = Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0];
    const updatedListeners: UpdatedListener[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== popupId) {
          return { id: TAB_ID, title: 'Example', url: dashboard };
        }

        popupLookups += 1;

        return popupLookups === 1
          ? { id: popupId, title: 'Popup', url: 'about:blank' }
          : pendingInfo;
      },
      onUpdated: {
        addListener: listener => {
          updatedListeners.push(listener);
        },
        removeListener: () => {
          updatedListeners.length = 0;
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    await runtime.noteTabCreated(popupId, TAB_ID);

    for (const listener of updatedListeners) {
      listener(popupId, { status: 'complete' }, {});
    }

    expect(popupLookups).toBe(2);

    // A loading update carries no page url: it must not discard the lookup already in flight.
    for (const listener of updatedListeners) {
      listener(popupId, { status: 'loading' }, {});
    }

    expect(popupLookups).toBe(2);

    resolvePendingInfo({ id: popupId, title: 'Popup', url: popupPage });
    await Promise.resolve();
    await Promise.resolve();

    hold.handle(
      {
        id: 90,
        referrer: popupPage,
        url: `${MAIN_ORIGIN}/popup-report.txt`,
      },
      () => {}
    );

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([90]);
      expect(reports.find(report => report.tabId === popupId)?.step?.toolName).toBe(
        'browser_click'
      );
    });
  });

  it('accepts a thenable popup page lookup', async () => {
    const downloads = createFakeDownloads();
    const { hold: baseHold } = holdOver(downloads);
    const registrations: { readonly page: string; readonly tabId: number }[] = [];
    const hold: DownloadHold = {
      ...baseHold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push({ page: input.page, tabId: input.tabId });
        }

        baseHold.tab(input);
      },
    };
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const popupTab = { id: popupId, title: 'Popup', url: popupPage };
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== popupId) {
          return { id: TAB_ID, title: 'Example', url: dashboard };
        }

        /* eslint-disable unicorn/no-thenable, typescript/no-unsafe-type-assertion -- exercises a promise-like tabs.get answer that is not an instanceof Promise */
        const thenableTab = {
          then: (resolve: (value: BrowserTabInfo) => void) => {
            resolve(popupTab);
          },
        } as unknown as Promise<BrowserTabInfo>;
        /* eslint-enable unicorn/no-thenable, typescript/no-unsafe-type-assertion */

        return thenableTab;
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    await runtime.noteTabCreated(popupId, TAB_ID);
    await fastWaitFor(() => {
      expect(registrations).toContainEqual({ page: popupPage, tabId: popupId });
    });

    hold.handle(
      {
        id: 89,
        referrer: popupPage,
        url: `${MAIN_ORIGIN}/popup-report.txt`,
      },
      () => {}
    );

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([89]);
    });
  });

  it('keeps a browser_tabs new refusal redeemable when the file lands on a popup it opened', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const created: Record<string, unknown>[] = [];
    const newTab = TAB_ID + 6;
    const popupId = 88;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    let repeat = false;
    const tabsApi = {
      create: (
        properties: {
          readonly active?: boolean;
          readonly url?: string;
          readonly windowId?: number;
        } = {}
      ) => {
        created.push({ ...properties });

        for (const listener of openedListeners) {
          listener({ id: newTab, openerTabId: TAB_ID });
        }

        return { id: newTab, title: '', url: properties.url ?? 'about:blank' };
      },
      get: (tabId: number) => {
        if (tabId === newTab) {
          return { id: newTab, title: '', url };
        }

        if (tabId === popupId) {
          return { id: popupId, title: 'Popup', url: popupPage };
        }

        return { id: TAB_ID, title: 'Example', url: dashboard };
      },
      onCreated: {
        addListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          openedListeners.push(listener);
        },
        removeListener: (
          listener: (tab: { readonly id?: number; readonly openerTabId?: number }) => void
        ) => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    cdp.setHandlers({
      'Page.navigate': (_params, target) => {
        if (target?.tabId === newTab) {
          if (repeat) {
            hold.handle({ id: 72, referrer: popupPage, url }, () => {});
          } else {
            for (const listener of openedListeners) {
              listener({ id: popupId, openerTabId: newTab });
            }

            hold.handle({ id: 71, referrer: popupPage, url }, () => {});
          }
        }

        return { frameId: 'main' };
      },
    });

    const openTab = (sensitive: readonly string[]) =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
          sensitive: [...sensitive],
        },
        arguments: { action: 'new', url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_tabs',
      });

    const guarded = await openTab([]);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    expect(downloads.cancelled).toStrictEqual([71]);
    const token = expectStepToken(guarded);

    repeat = true;

    const approved = await openTab([token]);

    // The approval was redeemed on the tab the step opened, not spent on a second tab.
    expect(created).toHaveLength(1);
    expect(approved.kind).toBe('result');
    expect(cdp.sent().findLast(command => command.method === 'Page.navigate')?.tabId).toBe(newTab);
  });

  it('releases a popup attachment when its session ends while attach is still in flight', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const popupId = 88;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const attachStarted = Promise.withResolvers<void>();
    const finishAttach = Promise.withResolvers<void>();
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({
        id: tabId,
        title: tabId === popupId ? 'Popup' : 'Example',
        url: tabId === popupId ? `${MAIN_ORIGIN}/popup` : dashboard,
      }),
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabsApi,
      wrapDebuggerApi: api => ({
        ...api,
        attach: async (target, version) => {
          if (target.tabId === popupId) {
            attachStarted.resolve();
            await finishAttach.promise;
          }

          await api.attach(target, version);
        },
      }),
    });

    const created = runtime.noteTabCreated(popupId, TAB_ID);

    await attachStarted.promise;
    await runtime.closeSession({ sessionHandle: 'session-1' });
    finishAttach.resolve();
    await created;

    await fastWaitFor(() => {
      expect(cdp.attachedTabs()).not.toContain(popupId);
    });
    expect(cdp.detachedTabs()).toContain(popupId);
  });

  it('tracks popup tabs opened during a held call without claiming unrelated user tabs', async () => {
    const downloads = createFakeDownloads();
    const base = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const registeredTabs: number[] = [];
    const hold: DownloadHold = {
      ...base,
      tab: input => {
        if ('tabId' in input) {
          registeredTabs.push(input.tabId);
        }

        base.tab(input);
      },
    };
    const popupId = 88;
    const userTabId = 91;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({
        id: tabId,
        title: 'Example',
        url: tabId === popupId ? `${MAIN_ORIGIN}/popup` : dashboard,
      }),
      onCreated: {
        addListener: listener => {
          openedListeners.push(listener);
        },
        removeListener: listener => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        for (const listener of openedListeners) {
          listener({ id: popupId, openerTabId: TAB_ID });
          listener({ id: userTabId, openerTabId: 999 });
        }

        return {};
      },
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The held call watches tabs.onCreated itself, registering its own popup and ignoring the user's tab.
    expect(registeredTabs).toContain(popupId);
    expect(registeredTabs).not.toContain(userTabId);

    // A delayed no-referrer file on the popup is still claimed by the announcement forwarded for that tab.
    const url = `${MAIN_ORIGIN}/popup-report.txt`;

    await fastWaitFor(() => {
      expect(cdp.attachedTabs()).toContain(popupId);
    });
    cdp.emitOn(popupId, 'Browser.downloadWillBegin', {
      guid: 'popup-late',
      suggestedFilename: 'popup-report.txt',
      url,
    });
    hold.handle({ id: 82, url }, () => {});

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([82]);
    });
  });

  it('keeps the popup page lookup when both session and call listeners report the popup', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdOver(downloads);
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const { promise: popupInfo, resolve: resolvePopupInfo } =
      Promise.withResolvers<BrowserTabInfo>();
    let popupLookups = 0;
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== popupId) {
          return { id: TAB_ID, title: 'Example', url: dashboard };
        }

        popupLookups += 1;

        // Only the first lookup is the pending one: a replacement watch would get a blank page and miss the file.
        return popupLookups === 1 ? popupInfo : { id: popupId, title: 'Popup', url: 'about:blank' };
      },
      onCreated: {
        addListener: listener => {
          openedListeners.push(listener);
        },
        removeListener: listener => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    // The background registers the session listener before any call, so it reports the popup first.
    tabsApi.onCreated?.addListener(tab => {
      if (tab.id !== undefined) {
        void runtime.noteTabCreated(tab.id, tab.openerTabId);
      }
    });
    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => {
        for (const listener of openedListeners) {
          listener({ id: popupId, openerTabId: TAB_ID });
        }

        return {};
      },
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    // The lookup started before the call's own listener repeated the registration for the same tab, and the repeat
    // Must keep that lookup rather than start a second one.
    expect(popupLookups).toBe(1);
    resolvePopupInfo({ id: popupId, title: 'Popup', url: popupPage });
    await fastWaitFor(() => {
      expect(cdp.attachedTabs()).toContain(popupId);
    });

    hold.handle(
      {
        id: 85,
        referrer: popupPage,
        url: `${MAIN_ORIGIN}/popup-report.txt`,
      },
      () => {}
    );

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([85]);
      expect(reports.find(report => report.tabId === popupId)?.step?.toolName).toBe(
        'browser_click'
      );
    });
  });

  it('waits for a popup document to commit before recording its page', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdOver(downloads);
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    let popupUrl = 'about:blank';
    type UpdatedListener = Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0];
    const updatedListeners: UpdatedListener[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId =>
        tabId === popupId
          ? { id: popupId, title: 'Popup', url: popupUrl }
          : { id: TAB_ID, title: 'Example', url: dashboard },
      onUpdated: {
        addListener: listener => {
          updatedListeners.push(listener);
        },
        removeListener: () => {
          updatedListeners.length = 0;
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    await runtime.noteTabCreated(popupId, TAB_ID);

    // Chrome created the tab on about:blank; the requested document commits later and reports through tabs.onUpdated.
    popupUrl = popupPage;

    for (const listener of updatedListeners) {
      listener(popupId, { status: 'complete' }, { url: popupPage });
    }

    hold.handle(
      {
        id: 86,
        referrer: popupPage,
        url: `${MAIN_ORIGIN}/popup-report.txt`,
      },
      () => {}
    );

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([86]);
      expect(reports.find(report => report.tabId === popupId)?.step?.toolName).toBe(
        'browser_click'
      );
    });
  });

  it('does not register or watch a popup reported while its session is closing', async () => {
    const downloads = createFakeDownloads();
    const base = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });
    const registeredTabs: number[] = [];
    const hold: DownloadHold = {
      ...base,
      tab: input => {
        if ('tabId' in input) {
          registeredTabs.push(input.tabId);
        }

        base.tab(input);
      },
    };
    const popupId = 88;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({
        id: tabId,
        title: 'Example',
        url: tabId === popupId ? `${MAIN_ORIGIN}/popup` : dashboard,
      }),
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    const closing = runtime.closeSession({ sessionHandle: 'session-1' });
    const created = runtime.noteTabCreated(popupId, TAB_ID);

    await closing;
    await created;

    expect(registeredTabs).not.toContain(popupId);
    expect(cdp.attachedTabs()).not.toContain(popupId);
  });

  it('binds a refused popup download to the popup so its approved repeat can redeem the token', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const popupId = 88;
    const popupPage = `${MAIN_ORIGIN}/popup`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/popup-report.txt`;
    const openedListeners: ((tab: {
      readonly id?: number;
      readonly openerTabId?: number;
    }) => void)[] = [];
    const tabsApi: BrowserTabsApi = {
      get: tabId => ({
        id: tabId,
        title: 'Example',
        url: tabId === popupId ? popupPage : dashboard,
      }),
      onCreated: {
        addListener: listener => {
          openedListeners.push(listener);
        },
        removeListener: listener => {
          const index = openedListeners.indexOf(listener);

          if (index !== -1) {
            openedListeners.splice(index, 1);
          }
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { controller } = createGroups();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabGroups: controller,
      tabsApi,
    });

    tabsApi.onCreated?.addListener(tab => {
      if (tab.id !== undefined) {
        void runtime.noteTabCreated(tab.id, tab.openerTabId);
      }
    });

    let repeat = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] !== 'mousePressed') {
          return {};
        }

        if (repeat) {
          hold.handle({ id: 82, referrer: popupPage, url }, () => {});
        } else {
          for (const listener of openedListeners) {
            listener({ id: popupId, openerTabId: TAB_ID });
          }

          hold.handle({ id: 81, referrer: popupPage, url }, () => {});
        }

        return {};
      },
    });

    const clickOn = (tabId: number, sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId,
        toolName: 'browser_click',
      });

    const guarded = await clickOn(TAB_ID);

    expect(guarded.kind).toBe('needs_permission');
    expect(downloads.cancelled).toStrictEqual([81]);
    const token = expectStepToken(guarded);

    repeat = true;

    const approved = await clickOn(popupId, [token]);

    expect(approved.kind).toBe('result');
    expect(downloads.cancelled).toStrictEqual([81]);
    expect(hold.needOf('session-1')?.kind).toBe('spent');
  });

  it('forwards a delayed announcement after the call settled to claim a no-referrer file', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const url = `${MAIN_ORIGIN}/post-settle.txt`;

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome.kind).toBe('result');

    // The call has fully settled; the browser names the file only now, with no referrer at all.
    cdp.emit('Browser.downloadWillBegin', {
      guid: 'post-settle',
      suggestedFilename: 'post-settle.txt',
      url,
    });
    hold.handle({ id: 83, url }, () => {});

    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([83]);
    });
  });

  it('waits for the file when the click’s attachment response finishes before the browser announces it', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          cdp.emit('Network.requestWillBeSent', {
            request: { method: 'GET', url },
            requestId: 'click-attachment',
            type: 'Document',
          });
          cdp.emit('Network.responseReceived', {
            requestId: 'click-attachment',
            response: {
              headers: { 'Content-Disposition': 'attachment; filename="report.txt"' },
              status: 200,
              url,
            },
            type: 'Document',
          });
          // The download navigation aborts before its item exists: the response is the only sign the call has.
          cdp.emit('Network.loadingFailed', {
            errorText: 'net::ERR_ABORTED',
            requestId: 'click-attachment',
          });
          setTimeout(() => {
            hold.handle({ id: 84, referrer: dashboard, url }, () => {});
          }, DELAYED_DOWNLOAD_MS);
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(downloads.cancelled).toStrictEqual([84]);
  });

  it('does not treat an attachment header on a non-document fetch as a download of the click', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const apiUrl = `${MAIN_ORIGIN}/api/report`;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          cdp.emit('Network.requestWillBeSent', {
            request: { method: 'GET', url: apiUrl },
            requestId: 'click-xhr-attachment',
            type: 'XHR',
          });
          cdp.emit('Network.responseReceived', {
            requestId: 'click-xhr-attachment',
            response: {
              headers: { 'Content-Disposition': 'attachment; filename="report.txt"' },
              status: 200,
              url: apiUrl,
            },
            type: 'XHR',
          });
          cdp.emit('Network.loadingFinished', { requestId: 'click-xhr-attachment' });
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(outcome).toMatchObject({ kind: 'result', result: { ok: true } });
    expect(downloads.cancelled).toStrictEqual([]);
  });

  it('waits the full approved window for a delayed item instead of reporting the browser as blocking it', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    let repeat = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': params => {
        if (params?.['type'] === 'mousePressed') {
          if (repeat) {
            setTimeout(() => {
              hold.handle({ id: 86, referrer: dashboard, url }, () => {});
            }, DELAYED_DOWNLOAD_MS);
          } else {
            hold.handle({ id: 85, referrer: dashboard, url }, () => {});
          }
        }

        return {};
      },
    });

    const click = (sensitive: readonly string[] = []) =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    const refused = await click();

    repeat = true;

    const approved = await click([expectStepToken(refused)]);

    expect(approved).toMatchObject({ kind: 'result' });
    expect(downloads.cancelled).toStrictEqual([85]);
    expect(hold.needOf('session-1')?.kind).toBe('spent');
  });

  it('waits for the renderer to finish the gesture before the guard reads what the click started', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const url = `${MAIN_ORIGIN}/report.txt`;
    let yielded = false;

    cdp.setHandlers({
      'Input.dispatchMouseEvent': () => ({}),
      'Runtime.evaluate': params => {
        if (
          typeof params?.['expression'] === 'string' &&
          params['expression'].includes('MessageChannel')
        ) {
          yielded = true;
          // The renderer's click navigation was still in flight when the input command answered: by the time
          // This round trip finishes, the attachment response exists and its item is on its way.
          cdp.emit('Network.requestWillBeSent', {
            request: { method: 'GET', url },
            requestId: 'late-click-document',
            type: 'Document',
          });
          cdp.emit('Network.responseReceived', {
            requestId: 'late-click-document',
            response: {
              headers: { 'Content-Disposition': 'attachment; filename="report.txt"' },
              status: 200,
              url,
            },
            type: 'Document',
          });
          cdp.emit('Network.loadingFailed', {
            errorText: 'net::ERR_ABORTED',
            requestId: 'late-click-document',
          });
          setTimeout(() => {
            hold.handle({ id: 87, referrer: dashboard, url }, () => {});
          }, DELAYED_DOWNLOAD_MS);
        }

        return { result: { value: 1 } };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(yielded).toBe(true);
    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    expect(downloads.cancelled).toStrictEqual([87]);
  });
});

/**
 * A call that took longer than the window its own download was given. The tool is held open while the wall clock
 * moves past the span, so a bound counted from the call's start would already be spent by the time the settle runs.
 */
describe('a download call slower than its settle window', () => {
  /** A hold that only records what the runtime tells it: the window is the runtime's own decision. */
  const recordingHold = () => {
    /** What this stub was asked to remember: an approval it was armed with, and one item it was handed. */
    const needs = new Map<string, ApprovalNeed>();
    const items = new Map<number, TrackedDownload>();
    const settled: SettleWindow[] = [];
    const navigations: DownloadHoldNavigation[] = [];
    const at: number[] = [];
    const hold: DownloadHold = {
      announce: () => {},
      arm: need => {
        needs.set(need.session, need);
      },
      closeSession: session => {
        needs.delete(session);
      },
      drain: () => [],
      handle: () => false,
      navigate: navigation => {
        navigations.push(navigation);
        at.push(Date.now());
      },
      needOf: session => needs.get(session),
      settle: async (_session, window) => {
        settled.push(window);

        return 'no_sign';
      },
      tab: () => {},
      tracked: itemId => items.get(itemId),
    };

    return { at, hold, navigations, settled };
  };

  it('re-dates the navigation expectation when the tool answers, so a slow navigation still claims its file', async () => {
    const { at, hold, navigations, settled } = recordingHold();
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: createFakeDownloads().api,
    });
    const { promise: gated, resolve: answered } = Promise.withResolvers<void>();
    const url = `${MAIN_ORIGIN}/reports/q4.pdf`;

    cdp.setHandlers({
      'Page.navigate': async () => {
        await gated;

        return { frameId: 'main' };
      },
    });

    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      const call = runtime.runTool({
        agent: { authorized: [readGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
        arguments: { url },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

      // Let the call reach its own navigation: the expectation is registered before the tool runs.
      await vi.advanceTimersByTimeAsync(0);

      // The navigation is still running three seconds later: the expectation registered before it has run out.
      vi.setSystemTime(Date.now() + 3000);
      answered();

      await call;

      // Two registrations of one navigation: the one sent with the call, and the one its settle entry re-dates.
      expect(navigations).toHaveLength(2);
      expect(settled).toHaveLength(1);

      const [sent, extended] = navigations;
      const [sentAt, extendedAt] = at;

      // It is the same navigation: the file is claimed against the call that sent it, not a new one.
      expect(extended?.url).toBe(url);
      expect(extended?.attempt).toBe(sent?.attempt);

      // The tool's own three seconds are what the second registration buys back: it ends a span later than the first.
      expect((extended?.until ?? 0) - (sent?.until ?? 0)).toBeGreaterThanOrEqual(3000);
      expect((extendedAt ?? 0) - (sentAt ?? 0)).toBeGreaterThanOrEqual(3000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a download the dialog answer starts', () => {
  /** A hold over the fake downloads, with the reports it queued in order. */
  const holdOver = (downloads: FakeDownloads) => {
    const reports: DownloadHoldReport[] = [];
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: report => reports.push(report),
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });

    return { hold, reports };
  };

  // Chrome always names the frame that opened the dialog, and the answer is judged against that frame's origin.
  const dialogOpened = (cdp: FakeCdp): void => {
    cdp.emit('Page.javascriptDialogOpening', {
      frameId: 'main',
      message: 'Leave this page?',
      type: 'confirm',
      url: `${MAIN_ORIGIN}/dashboard`,
    });
  };

  /** The tab's session records a dialog only once it exists, and a read is what creates it. */
  const warmSession = (runtime: BrowserRuntime) =>
    runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

  const answerDialog = (runtime: BrowserRuntime, sensitive: readonly string[] = []) =>
    runtime.runTool({
      agent: { authorized: [readGrant, actGrant], sensitive: [...sensitive] },
      arguments: { accept: true },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_handle_dialog',
    });

  it('refuses the file it starts, and names the answer as the step to repeat', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const url = `${MAIN_ORIGIN}/report.txt`;

    // The click that opened the dialog answered already; its handler resumes inside the answer.
    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        hold.handle({ id: 81, referrer: `${MAIN_ORIGIN}/dashboard`, url }, () => {});
        return {};
      },
    });
    // The tab records a dialog only once its session exists, and the first call is what creates it.
    await warmSession(runtime);
    dialogOpened(cdp);

    const guarded = await answerDialog(runtime);

    if (guarded.kind !== 'needs_permission') {
      throw new Error(`expected a refusal, got ${JSON.stringify(guarded)}`);
    }

    expect(guarded.step).toStrictEqual({
      argumentsHash: hashBrowserToolArguments({ accept: true }),
      tool: 'browser_handle_dialog',
    });
    expect(downloads.cancelled).toStrictEqual([81]);
    expect(expectStepToken(guarded)).toStrictEqual(expect.any(String));
  });

  it('fails the attachment response when the response interceptor is the guard', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        cdp.emit('Fetch.requestPaused', {
          requestId: 'dialog-1',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="report.txt"' },
            { name: 'Content-Type', value: 'text/plain' },
          ],
          responseStatusCode: 200,
        });

        return {};
      },
    });
    // The tab records a dialog only once its session exists, and the first call is what creates it.
    await warmSession(runtime);
    dialogOpened(cdp);

    const outcome = await answerDialog(runtime);
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    expect(answers).toStrictEqual([['Fetch.failRequest', 'dialog-1']]);
    expect(outcome).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
  });

  it('keeps exactly its file when the repeat carries the token, and refuses the next one', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const first = { id: 81, url: `${MAIN_ORIGIN}/report.txt` };
    const second = { id: 82, url: `${MAIN_ORIGIN}/second.txt` };
    const suggested: number[] = [];

    const answerStarts = (file: { readonly id: number; readonly url: string }) => {
      hold.handle({ ...file, referrer: dashboard }, () => {
        suggested.push(file.id);
      });
    };

    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        answerStarts(first);
        return {};
      },
    });

    // The tab records a dialog only once its session exists, and the first call is what creates it.
    await warmSession(runtime);
    dialogOpened(cdp);

    const guarded = await answerDialog(runtime);

    expect(guarded.kind).toBe('needs_permission');

    const token = expectStepToken(guarded);

    // A second click reopens the dialog, and the answer that carries the token is the approved one.
    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        answerStarts(first);
        answerStarts(second);
        return {};
      },
    });
    dialogOpened(cdp);

    const approved = await answerDialog(runtime, [token]);

    if (approved.kind !== 'result') {
      throw new Error(`expected the approved file to land, got ${JSON.stringify(approved)}`);
    }

    // The approval bought one file: the other the same answer started is refused and reported.
    expect(hold.needOf('session-1')?.kind).toBe('spent');
    expect(downloads.cancelled).toStrictEqual([81, 82]);
    expect(String(approved.result.ok ? approved.result.value : '')).toContain('second.txt');
    expect(suggested).toStrictEqual([81, 81, 82]);
  });

  it('holds a file the resumed click handler starts after the click already returned with the modal state', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
    });

    // The click returns as soon as the dialog opens; its handler resumes only when the answer lands.
    pageDialog(cdp, { message: 'Download the report?', type: 'confirm' });
    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        hold.handle(
          { id: 91, referrer: `${MAIN_ORIGIN}/dashboard`, url: `${MAIN_ORIGIN}/report.txt` },
          () => {}
        );

        return {};
      },
    });

    const clicked = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#report' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    expect(clicked).toMatchObject({ kind: 'result', result: { ok: true } });

    // Two calls later the answer resumes the handler, and the file it starts is held without an approval.
    const refused = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { accept: true },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_handle_dialog',
    });

    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
    // Held before Chrome named a file: the guard cancelled the item.
    expect(downloads.cancelled).toStrictEqual([91]);
  });

  it('holds a file an answered dialog loads as an attachment when the response interceptor is the guard', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });

    // The click returns with the modal state; the answer is what resumes the handler that loads the file.
    pageDialog(cdp, { message: 'Download the report?', type: 'confirm' });
    cdp.setHandlers({
      'Page.handleJavaScriptDialog': () => {
        cdp.emit('Fetch.requestPaused', {
          requestId: 'dialog-2',
          responseHeaders: [
            { name: 'Content-Disposition', value: 'attachment; filename="report.txt"' },
            { name: 'Content-Type', value: 'text/plain' },
          ],
          responseStatusCode: 200,
        });

        return {};
      },
    });

    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#report' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    const refused = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { accept: true },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_handle_dialog',
    });
    const answers = cdp
      .sent()
      .filter(
        command =>
          command.method === 'Fetch.failRequest' || command.method === 'Fetch.continueResponse'
      )
      .map(command => [command.method, command.params?.['requestId']]);

    // The interceptor armed with the dialog open, so the answer's own attachment is failed rather than kept.
    expect(answers).toStrictEqual([['Fetch.failRequest', 'dialog-2']]);
    expect(refused).toMatchObject({
      afterAction: true,
      items: [{ class: 'sensitive', origin: MAIN_ORIGIN, reason: SENSITIVE_REASON.download }],
      kind: 'needs_permission',
    });
  });

  it('answers a dialog that starts no download without waiting for the hold’s timeout', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdOver(downloads);
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      useProductionTimings: true,
    });

    cdp.setHandlers({ 'Page.handleJavaScriptDialog': () => ({}) });

    // The tab records a dialog only once its session exists, and the first call is what creates it.
    await warmSession(runtime);
    dialogOpened(cdp);

    const startedAt = performance.now();
    const answered = await answerDialog(runtime);

    expect(answered.kind).toBe('result');
    // Nothing was refused, and the call did not sit on the 2 s a download gets: only the start grace passed.
    expect(downloads.cancelled).toStrictEqual([]);
    expect(performance.now() - startedAt).toBeLessThan(1500);
  });

  it('binds debugger interaction to preflight target and blocks if the node becomes sensitive before dispatch', async () => {
    const { cdp, runtime } = await createHarness();
    let queryCalls = 0;
    let classifyCalls = 0;

    cdp.setHandlers({
      'DOM.querySelectorAll': () => {
        queryCalls += 1;

        return { nodeIds: [queryCalls === 1 ? 5 : 99] };
      },
      'Runtime.callFunctionOn': params => {
        const declaration = params?.['functionDeclaration'];

        if (typeof declaration === 'string' && declaration.includes("status: 'ready'")) {
          return { result: { value: { status: 'ready' } } };
        }

        classifyCalls += 1;

        // First call (preflight) sees a plain input; second call (pre-dispatch re-check) sees it mutated to password.
        return {
          result: {
            value: JSON.stringify(
              classifyCalls === 1
                ? { fields: [], paymentFormSubmit: false }
                : { fields: [{ kind: 'password' }], paymentFormSubmit: false }
            ),
          },
        };
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#field', text: 'hunter2' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_type',
    });

    expect(outcome).toMatchObject({ kind: 'result', result: { ok: false } });
    // Target was resolved once during preflight and never re-queried for dispatch.
    expect(queryCalls).toBe(1);
    expect(cdp.commands()).not.toContain('Input.insertText');
  });
});

describe('guard-optimization', () => {
  const holdFor = (downloads: FakeDownloads) => {
    const reports: DownloadHoldReport[] = [];
    const hold = createDownloadHold({
      cancel: async itemId => downloads.api.cancel?.(itemId),
      onReport: report => reports.push(report),
      search: async itemId => (await downloads.api.search?.({ id: itemId })) ?? [],
      timings: whenRealTimers(SHORT_HOLD_TIMINGS),
    });

    return { hold, reports };
  };

  const flushMicrotasks = async (): Promise<void> => {
    for (let turn = 0; turn < 30; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- let coalesced persistence writes settle without timers
      await Promise.resolve();
    }
  };

  it('reuses an armed response interceptor without duplicate enable or snapshot writes, and rearms after detach', async () => {
    const writes: unknown[] = [];
    const persistence: ResponseInterceptPersistence = {
      read: async () => ({ armed: [], late: {} }),
      write: async state => {
        writes.push(structuredClone(state));
      },
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
    });
    const navigate = () =>
      runtime.runTool({
        agent: {
          authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }],
        },
        arguments: { url: `${MAIN_ORIGIN}/dashboard` },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_navigate',
      });

    await expect(navigate()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await flushMicrotasks();
    const writesAfterFirst = writes.length;
    const enableCount = () => cdp.commands().filter(method => method === 'Fetch.enable').length;

    expect(enableCount()).toBe(1);
    expect(writesAfterFirst).toBeGreaterThan(0);
    expect(writes.at(-1)).toMatchObject({
      armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
    });

    await expect(navigate()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await flushMicrotasks();
    expect(enableCount()).toBe(1);
    expect(writes).toHaveLength(writesAfterFirst);

    // A browser detach clears the attachment; another call reattaches before the next guarded call.
    cdp.emitDetach(TAB_ID);
    const snapshot = await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });

    expect(snapshot.kind).toBe('result');
    expect(cdp.attachedTabs()).toContain(TAB_ID);

    await expect(navigate()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(enableCount()).toBe(2);
  });

  it('restores independent persisted interceptors concurrently', async () => {
    const firstTab = TAB_ID;
    const secondTab = TAB_ID + 1;
    const readGate =
      Promise.withResolvers<Awaited<ReturnType<ResponseInterceptPersistence['read']>>>();
    let writes = 0;
    const persistence: ResponseInterceptPersistence = {
      read: () => readGate.promise,
      write: async () => {
        writes += 1;
      },
    };
    const tabs = [firstTab, secondTab].map(id => ({
      id,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    }));
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        const tab = tabs.find(entry => entry.id === tabId);

        if (tab === undefined) {
          throw new Error(`No tab with id: ${String(tabId)}.`);
        }

        return tab;
      },
      query: async () => tabs,
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });
    const firstStarted = Promise.withResolvers<void>();
    const secondStarted = Promise.withResolvers<boolean>();
    const releaseFirst = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.enable': async (_params, target) => {
        if (target?.tabId === firstTab) {
          firstStarted.resolve();
          await releaseFirst.promise;
        } else if (target?.tabId === secondTab) {
          secondStarted.resolve(true);
        }

        return {};
      },
    });
    readGate.resolve({
      armed: [
        { ownerSession: 'session-1', tabId: firstTab },
        { ownerSession: 'session-1', tabId: secondTab },
      ],
      late: {},
    });

    let concurrent = false;
    const timeout = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => {
      timeout.resolve(false);
    }, 100);

    try {
      await firstStarted.promise;
      concurrent = await Promise.race([secondStarted.promise, timeout.promise]);
    } finally {
      clearTimeout(timer);
      releaseFirst.resolve();
      await runtime.suspend();
    }

    expect(concurrent).toBe(true);
    expect(writes).toBeGreaterThan(0);
    expect(
      cdp
        .sent()
        .filter(command => command.method === 'Fetch.enable')
        .map(command => command.tabId)
    ).toStrictEqual(expect.arrayContaining([firstTab, secondTab]));
  });

  it('waits for an in-flight restore before recording a failed hydration as partial', async () => {
    const failingTab = TAB_ID;
    const parkedTab = TAB_ID + 1;
    const failing = { ownerSession: 'session-1', tabId: failingTab };

    Object.defineProperty(failing, 'ownerSession', {
      enumerable: true,
      get() {
        throw new Error('corrupt persisted record');
      },
    });

    let writes = 0;
    const readGate =
      Promise.withResolvers<Awaited<ReturnType<ResponseInterceptPersistence['read']>>>();
    const persistence: ResponseInterceptPersistence = {
      read: () => readGate.promise,
      write: async () => {
        writes += 1;
      },
    };
    const tabs = [failingTab, parkedTab].map(id => ({
      id,
      title: 'Example',
      url: `${MAIN_ORIGIN}/dashboard`,
    }));
    const tabsApi: BrowserTabsApi = {
      get: async tabId => {
        const tab = tabs.find(entry => entry.id === tabId);

        if (tab === undefined) {
          throw new Error(`No tab with id: ${String(tabId)}.`);
        }

        return tab;
      },
      query: async () => tabs,
    };
    const { cdp, runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
      tabsApi,
    });
    const parkedStarted = Promise.withResolvers<void>();
    const releaseParked = Promise.withResolvers<void>();

    cdp.setHandlers({
      'Fetch.enable': async () => {
        parkedStarted.resolve();
        await releaseParked.promise;

        return {};
      },
    });
    readGate.resolve({
      armed: [failing, { ownerSession: 'session-1', tabId: parkedTab }],
      late: {},
    });

    try {
      await parkedStarted.promise;
      let suspended = false;
      const suspending = (async (): Promise<void> => {
        await runtime.suspend();
        suspended = true;
      })();

      await flushMicrotasks();
      expect(suspended).toBe(false);
      expect(writes).toBe(0);
      releaseParked.resolve();
      await suspending;
      expect(suspended).toBe(true);
      expect(writes).toBe(0);
    } finally {
      releaseParked.resolve();
    }
  });

  it('reuses the fresh tab snapshot and keeps one page listener across guarded calls', async () => {
    const downloads = createFakeDownloads();
    const { hold, reports } = holdFor(downloads);
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const tab: BrowserTabInfo = { id: TAB_ID, title: 'Example', url: dashboard };
    let tabGets = 0;
    let adds = 0;
    let removes = 0;
    const listeners = new Set<
      Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0]
    >();
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId === TAB_ID) {
          tabGets += 1;
        }

        return { id: tabId, title: 'Example', url: dashboard };
      },
      onUpdated: {
        addListener: listener => {
          adds += 1;
          listeners.add(listener);
        },
        removeListener: () => {
          removes += 1;
          listeners.clear();
        },
      },
      query: async () => [tab],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: hold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    const click = () =>
      runtime.runTool({
        agent: { authorized: [readGrant, actGrant] },
        arguments: { target: '#pay' },
        caller: agent(),
        tabId: TAB_ID,
        toolName: 'browser_click',
      });

    await expect(click()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    const getsAfterFirst = tabGets;

    expect(adds).toBe(1);
    expect(removes).toBe(0);
    expect(listeners.size).toBe(1);

    await expect(click()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });

    // One reachability read plus the fresh guard snapshot; the watcher reuses it instead of reading again.
    expect(tabGets - getsAfterFirst).toBe(2);
    expect(adds).toBe(1);
    expect(removes).toBe(0);
    expect(listeners.size).toBe(1);

    hold.handle(
      {
        id: 121,
        referrer: dashboard,
        url: `${MAIN_ORIGIN}/report.txt`,
      },
      () => {}
    );
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([121]);
      expect(reports.find(report => report.tabId === TAB_ID)?.step?.toolName).toBe('browser_click');
    });

    await runtime.closeSession({ sessionHandle: 'session-1' });
    expect(listeners.size).toBe(0);
    expect(removes).toBe(1);
  });

  it('observes a page update during the guard snapshot and does not let the stale lookup overwrite it', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdFor(downloads);
    const oldPage = `${MAIN_ORIGIN}/old`;
    const freshPage = `${MAIN_ORIGIN}/fresh`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const snapshot = Promise.withResolvers<BrowserTabInfo>();
    const registrations: string[] = [];
    const baseHold = hold;
    const wrappedHold: DownloadHold = {
      ...baseHold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push(input.page);
        }

        baseHold.tab(input);
      },
    };
    let holdTabLookup = false;
    let lookupsAfterWarm = 0;
    const listeners = new Set<
      Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0]
    >();
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== TAB_ID) {
          return { id: tabId, title: '', url: '' };
        }

        if (holdTabLookup) {
          lookupsAfterWarm += 1;

          if (lookupsAfterWarm === 2) {
            return snapshot.promise;
          }
        }

        return { id: TAB_ID, title: 'Example', url: dashboard };
      },
      onUpdated: {
        addListener: listener => {
          listeners.add(listener);
        },
        removeListener: () => {
          listeners.clear();
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: wrappedHold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    // Warm the tab's debugger session so its attach lookup is not the deferred snapshot.
    await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    holdTabLookup = true;
    const clicked = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    await fastWaitFor(() => {
      expect(listeners.size).toBe(1);
    });
    for (const listener of listeners) {
      listener(TAB_ID, { url: freshPage }, { url: freshPage });
    }

    snapshot.resolve({ id: TAB_ID, title: 'Example', url: oldPage });
    await expect(clicked).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(registrations.at(-1)).toBe(freshPage);
    // The stale snapshot's page never reached the hold after the observed update.
    expect(registrations).not.toContain(oldPage);

    hold.handle(
      {
        id: 122,
        referrer: freshPage,
        url: `${MAIN_ORIGIN}/fresh-report.txt`,
      },
      () => {}
    );
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([122]);
    });
  });

  it('awaits a fresh page lookup instead of returning a stale cached page during the guard snapshot', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdFor(downloads);
    const oldPage = `${MAIN_ORIGIN}/old`;
    const freshPage = `${MAIN_ORIGIN}/fresh`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const snapshot = Promise.withResolvers<BrowserTabInfo>();
    const freshLookup = Promise.withResolvers<BrowserTabInfo>();
    const snapshotRequested = Promise.withResolvers<void>();
    const registrations: string[] = [];
    const wrappedHold: DownloadHold = {
      ...hold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push(input.page);
        }

        hold.tab(input);
      },
    };
    let holdTabLookup = false;
    let lookupsAfterWarm = 0;
    const listeners = new Set<
      Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0]
    >();
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== TAB_ID) {
          return { id: tabId, title: '', url: '' };
        }

        if (holdTabLookup) {
          lookupsAfterWarm += 1;

          if (lookupsAfterWarm === 2) {
            snapshotRequested.resolve();

            return snapshot.promise;
          }

          if (lookupsAfterWarm >= 3) {
            return freshLookup.promise;
          }
        }

        return { id: TAB_ID, title: 'Example', url: dashboard };
      },
      onUpdated: {
        addListener: listener => {
          listeners.add(listener);
        },
        removeListener: () => {
          listeners.clear();
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: wrappedHold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    await runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    holdTabLookup = true;
    const clicked = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    await snapshotRequested.promise;
    for (const listener of listeners) {
      listener(TAB_ID, { status: 'complete' }, { url: 'about:blank' });
    }

    snapshot.resolve({ id: TAB_ID, title: 'Example', url: oldPage });
    await flushMicrotasks();
    freshLookup.resolve({ id: TAB_ID, title: 'Example', url: freshPage });
    await expect(clicked).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(registrations.at(-1)).toBe(freshPage);
    expect(registrations).not.toContain(oldPage);
  });

  it('retries the page read when the guard snapshot lookup fails', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdFor(downloads);
    const freshPage = `${MAIN_ORIGIN}/fresh`;
    const snapshotRequested = Promise.withResolvers<void>();
    const registrations: string[] = [];
    const wrappedHold: DownloadHold = {
      ...hold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push(input.page);
        }

        hold.tab(input);
      },
    };
    let lookups = 0;
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== TAB_ID) {
          return { id: tabId, title: '', url: '' };
        }

        lookups += 1;

        if (lookups === 2) {
          snapshotRequested.resolve();

          return Promise.reject(new Error('tab lookup failed'));
        }

        return {
          id: TAB_ID,
          title: 'Example',
          url: lookups >= 3 ? freshPage : `${MAIN_ORIGIN}/dashboard`,
        };
      },
      onUpdated: {
        addListener: () => {},
        removeListener: () => {},
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: freshPage }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: wrappedHold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    const clicked = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    await snapshotRequested.promise;
    await expect(clicked).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await fastWaitFor(() => {
      expect(registrations.at(-1)).toBe(freshPage);
    });
  });

  it('retries the page read when an update-triggered lookup fails during the guard snapshot', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdFor(downloads);
    const oldPage = `${MAIN_ORIGIN}/old`;
    const freshPage = `${MAIN_ORIGIN}/fresh`;
    const dashboard = `${MAIN_ORIGIN}/dashboard`;
    const snapshot = Promise.withResolvers<BrowserTabInfo>();
    const snapshotRequested = Promise.withResolvers<void>();
    const registrations: string[] = [];
    const wrappedHold: DownloadHold = {
      ...hold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push(input.page);
        }

        hold.tab(input);
      },
    };
    let holdTabLookup = false;
    let lookups = 0;
    const listeners = new Set<
      Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0]
    >();
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== TAB_ID) {
          return { id: tabId, title: '', url: '' };
        }

        if (holdTabLookup) {
          lookups += 1;

          if (lookups === 2) {
            snapshotRequested.resolve();

            return snapshot.promise;
          }

          if (lookups === 3) {
            return Promise.reject(new Error('update lookup failed'));
          }

          if (lookups >= 4) {
            return { id: TAB_ID, title: 'Example', url: freshPage };
          }
        }

        return { id: TAB_ID, title: 'Example', url: dashboard };
      },
      onUpdated: {
        addListener: listener => {
          listeners.add(listener);
        },
        removeListener: () => {
          listeners.clear();
        },
      },
      query: async () => [{ active: true, id: TAB_ID, title: 'Example', url: dashboard }],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: wrappedHold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    // Warm the tab's debugger session so its attach lookup is not the deferred snapshot.
    await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });
    holdTabLookup = true;
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    const clicked = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });

    await snapshotRequested.promise;
    for (const listener of listeners) {
      listener(TAB_ID, { status: 'complete' }, { url: 'about:blank' });
    }
    await flushMicrotasks();
    snapshot.resolve({ id: TAB_ID, title: 'Example', url: oldPage });
    await expect(clicked).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await fastWaitFor(() => {
      expect(registrations.at(-1)).toBe(freshPage);
    });

    hold.handle(
      {
        id: 123,
        referrer: freshPage,
        url: `${MAIN_ORIGIN}/fresh-report.txt`,
      },
      () => {}
    );
    await fastWaitFor(() => {
      expect(downloads.cancelled).toStrictEqual([123]);
    });
  });

  it('does not resurrect the page watch or hold registration for a tab disposed during the snapshot', async () => {
    const downloads = createFakeDownloads();
    const { hold } = holdFor(downloads);
    const snapshot = Promise.withResolvers<BrowserTabInfo>();
    const snapshotRequested = Promise.withResolvers<void>();
    const registrations: string[] = [];
    const wrappedHold: DownloadHold = {
      ...hold,
      tab: input => {
        if ('tabId' in input) {
          registrations.push(input.page);
        }

        hold.tab(input);
      },
    };
    const listeners = new Set<
      Parameters<NonNullable<BrowserTabsApi['onUpdated']>['addListener']>[0]
    >();
    let lookups = 0;
    let deferLookup = false;
    const tabsApi: BrowserTabsApi = {
      get: tabId => {
        if (tabId !== TAB_ID) {
          return { id: tabId, title: '', url: '' };
        }

        if (deferLookup) {
          lookups += 1;

          if (lookups === 2) {
            snapshotRequested.resolve();

            return snapshot.promise;
          }
        }

        return { id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` };
      },
      onUpdated: {
        addListener: listener => {
          listeners.add(listener);
        },
        removeListener: () => {
          listeners.clear();
        },
      },
      query: async () => [
        { active: true, id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` },
      ],
    };
    const { cdp, runtime } = await createHarness({
      downloadHold: wrappedHold,
      downloadsApi: downloads.api,
      tabsApi,
    });

    // Warm the tab's debugger session so its attach lookup is not the deferred snapshot.
    await runtime.runTool({
      agent: { authorized: [readGrant] },
      arguments: {},
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_snapshot',
    });
    lookups = 0;
    deferLookup = true;
    cdp.setHandlers({ 'Input.dispatchMouseEvent': () => ({}) });
    const clicked = runtime.runTool({
      agent: { authorized: [readGrant, actGrant] },
      arguments: { target: '#pay' },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_click',
    });
    const settled = (async (): Promise<void> => {
      try {
        await clicked;
      } catch {
        // The disposed call may reject after its tab is gone.
      }
    })();

    await snapshotRequested.promise;
    await runtime.disposeTab(TAB_ID);
    const registrationsAfterDispose = registrations.length;
    snapshot.resolve({ id: TAB_ID, title: 'Example', url: `${MAIN_ORIGIN}/dashboard` });
    await settled;

    expect(listeners.size).toBe(0);
    expect(registrations).toHaveLength(registrationsAfterDispose);
  });

  it('retries Fetch.enable when the debugger detaches while the command is in flight', async () => {
    const { cdp, runtime } = await createHarness({ downloadsGranted: false });
    let enables = 0;

    cdp.setHandlers({
      'Fetch.enable': async () => {
        enables += 1;

        if (enables === 1) {
          cdp.emitDetach(TAB_ID);

          throw new Error('debugger detached');
        }

        return {};
      },
    });

    const outcome = await runtime.runTool({
      agent: { authorized: [readGrant, actGrant, { class: 'navigate', origin: MAIN_ORIGIN }] },
      arguments: { url: `${MAIN_ORIGIN}/dashboard` },
      caller: agent(),
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    expect(outcome).toMatchObject({ kind: 'result', result: { ok: true } });
    expect(enables).toBe(2);
    expect(cdp.commands()).not.toContain('Fetch.disable');
  });

  it('retries the persisted interceptor record after a failed write during teardown', async () => {
    let writes = 0;
    const written: unknown[] = [];
    const persistence: ResponseInterceptPersistence = {
      read: async () => ({ armed: [{ ownerSession: 'session-1', tabId: TAB_ID }], late: {} }),
      write: async state => {
        writes += 1;

        if (writes === 1) {
          throw new Error('storage write failed');
        }

        written.push(structuredClone(state));
      },
    };
    const { runtime } = await createHarness({
      downloadsGranted: false,
      responseInterceptPersistence: persistence,
      share: false,
    });

    await runtime.suspend();

    expect(writes).toBe(2);
    expect(written).toStrictEqual([
      {
        armed: [{ ownerSession: 'session-1', tabId: TAB_ID }],
        late: {},
      },
    ]);
  });
});
