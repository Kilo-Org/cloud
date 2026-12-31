/* eslint-disable max-lines -- One module owns the page and lifecycle browser tools; the shared CDP helpers keep their shapes consistent. */
import { z } from 'zod';
import { createWebMcpToolCall } from './agent-conversation';
import {
  AGENT_TAB_OUTSIDE_GROUP_ERROR,
  RUN_CODE_UNSUPPORTED_ERROR,
  ambiguousSelectorError,
  originPatternMatches,
  toBrowserOrigin,
  webMcpCallArgumentError,
  webMcpCallArgumentsSchema,
} from './browser-agent-checks';
import type { AgentReadScope } from './browser-agent-frames';
import { KILO_BROWSER_TOOL_PREFIX } from './browser-tool-contract';
import { BROWSER_TOOL_DIALOG_OPEN_ERROR } from './browser-tool-dialog';
import type {
  BrowserToolDialog,
  BrowserToolPageLoadEvent,
  BrowserToolResolvedTarget,
  BrowserToolUniqueTarget,
  BrowserToolViewportState,
} from './browser-tool-session';
import { isRetryableWebMcpToolError, listInspectableTabsWithTabsApi } from './tab-debugger';
import type { BrowserTabInfo, BrowserTabsApi, EvalTabResult, InspectableTab } from './tab-debugger';
import type { WebMcpToolCallEvent } from './agent-conversation';
import {
  readableWebMcpTools,
  resolveWebMcpToolRoute,
  webMcpToolGrantRefusalError,
  webMcpToolResolutionError,
} from './web-mcp-tools';
import type { WebMcpDiscoveryLookup, WebMcpDiscoveryLookupOptions } from './web-mcp-tools';

/**
 * The eleven upstream Playwright MCP page and lifecycle tools the debugger
 * backend implements. Names are upstream names (no `kilo_` prefix); the
 * executor maps a model-facing `kilo_browser_*` call onto one of these.
 * `browser_webmcp_list` lives only here, so its discovery hook and origin
 * scoping apply to every caller.
 */
export const PAGE_BROWSER_TOOL_NAMES = [
  'browser_close',
  'browser_evaluate',
  'browser_file_upload',
  'browser_handle_dialog',
  'browser_navigate',
  'browser_navigate_back',
  'browser_resize',
  'browser_run_code_unsafe',
  'browser_tabs',
  'browser_webmcp_call',
  'browser_webmcp_list',
] as const;

export type PageBrowserToolName = (typeof PAGE_BROWSER_TOOL_NAMES)[number];

const PAGE_BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(PAGE_BROWSER_TOOL_NAMES);

const toUpstreamToolName = (name: string): string =>
  name.startsWith(KILO_BROWSER_TOOL_PREFIX) ? name.slice(KILO_BROWSER_TOOL_PREFIX.length) : name;

/** Accepts either the upstream name (`browser_navigate`) or the model-facing `kilo_` name. */
export const isPageBrowserToolName = (name: string): boolean =>
  PAGE_BROWSER_TOOL_NAME_SET.has(toUpstreamToolName(name));

/** The agent has no target tab (closed, or never selected). Reported, never thrown. */
export const BROWSER_TOOL_NO_SELECTED_TAB_ERROR =
  'No selected tab. The agent has no tab to act on; open or select one with browser_tabs.';
/** Upstream's `browser_handle_dialog` error when the session buffered no dialog. */
export const BROWSER_TOOL_NO_DIALOG_ERROR = 'No dialog is currently open.';
/**
 * Upstream cancels a pending file chooser here. The Kilo extension never
 * enables `Page.setInterceptFileChooserEnabled`, so no chooser is ever
 * intercepted and this tool has none to answer. The message names that
 * platform limit so the model does not retry after clicking an upload control.
 */
export const BROWSER_TOOL_NO_FILE_CHOOSER_ERROR =
  'browser_file_upload is not available: the Kilo extension does not intercept the page file chooser, so there is no chooser to set files on. This tool cannot be backed by the extension in Chrome or Firefox.';
/** The old eval string guard, carried over so browser_evaluate matches the eval tool. */
export const MAX_BROWSER_EVALUATE_STRING_LENGTH = 8000;
const DEFAULT_PAGE_LOAD_TIMEOUT_MS = 15_000;
const PAGE_LOAD_POLL_INTERVAL_MS = 100;

/**
 * The slice of `BrowserToolSession` the page and lifecycle tools need: the CDP
 * command channel, the snapshot ref registry, and the buffered dialog. A full
 * `BrowserToolSession` satisfies it structurally.
 */
export interface BrowserToolPageActionSession {
  readonly dispose?: () => Promise<void>;
  readonly resolveTarget: (target: string) => Promise<BrowserToolResolvedTarget | undefined>;
  readonly send: (
    method: string,
    params?: Record<string, unknown>
  ) => Promise<Record<string, unknown> | undefined>;
  readonly takeDialog: () => BrowserToolDialog | undefined;
  /**
   * Calls `listener` when the page opens a dialog. A navigation waits against
   * it so a dialog that blocks the load ends the wait at once.
   */
  readonly watchDialogs?:
    | ((listener: (dialog: BrowserToolDialog) => void) => () => void)
    | undefined;
  /**
   * Calls `listener` for top-level CDP `Page` load lifecycle events. A session
   * without it (a minimal fake) falls back to polling `document.readyState`.
   */
  readonly watchPageLoad?:
    | ((listener: (event: BrowserToolPageLoadEvent) => void) => () => void)
    | undefined;
  /**
   * The tab's viewport identity. Every caller view of a tab shares the tab
   * session's object, so a resize override belongs to the tab. A session
   * without it (a fake) is its own viewport.
   */
  readonly viewportState?: BrowserToolViewportState | undefined;
}

/** `chrome.tabs` plus the create/remove calls the browser_tabs actions need. */
export interface BrowserToolPageTabsApi extends BrowserTabsApi {
  readonly create?:
    | ((properties: {
        readonly active?: boolean;
        readonly url?: string;
      }) => Promise<BrowserTabInfo> | BrowserTabInfo)
    | undefined;
  readonly remove?: ((tabId: number) => Promise<void> | void) | undefined;
}

/** What an agent caller may do with tabs: its grants and its session's group. */
export interface BrowserAgentAccess {
  readonly actOrigins: readonly string[];
  readonly groupTabs?: readonly number[] | undefined;
  readonly navigateOrigins: readonly string[];
  readonly readableOrigins: readonly string[];
}

export interface BrowserToolPageActionOptions {
  /** Present only for a CLI agent caller: the tab actions enforce the D9 boundary, and the WebMCP list shows only what it may read. */
  readonly agentScope?: AgentReadScope | undefined;
  /** Present only for a CLI agent caller: the tab actions enforce the D9 boundary and per-origin grants. */
  readonly agentAccess?: BrowserAgentAccess | undefined;
  /** Records a tab the call opened, with the tab that opened it, so the session may use it later. */
  readonly noteTabCreated?: ((tabId: number, openerTabId: number | undefined) => void) | undefined;
  /** WebMCP discovery in the tab's top-level document; wired to the existing WebMCP runtime. */
  readonly webMcpDiscover?: (
    tabId: number,
    options?: WebMcpDiscoveryLookupOptions
  ) => Promise<WebMcpDiscoveryLookup | undefined>;
  /** WebMCP execution by tool name; wired to the existing WebMCP runtime. */
  readonly webMcpExecute?: (event: WebMcpToolCallEvent) => Promise<EvalTabResult>;
  /** The agent's target tab, for the tabs list marker and the close action. */
  readonly tabId?: number;
  readonly tabsApi?: BrowserToolPageTabsApi;
  readonly now?: () => number;
}

const stringSchema = z.string();
const numberSchema = z.coerce.number();
const booleanSchema = z.boolean();
const integerSchema = z.coerce.number().int();

const cdpRemoteObjectSchema = z.object({
  description: z.string().optional(),
  value: z.unknown().optional(),
});
const cdpEvaluateResponseSchema = z.object({
  exceptionDetails: z.unknown().optional(),
  result: cdpRemoteObjectSchema.optional(),
});
const cdpExceptionSchema = z.object({ text: z.string() });
const cdpResolveNodeResponseSchema = z.object({
  object: z.object({ objectId: z.string().optional() }).optional(),
});
/** `Page.navigate` sets `errorText` when the navigation could not start or resolve. */
const cdpNavigateResponseSchema = z.object({
  errorText: z.string().optional(),
  frameId: z.string().optional(),
  loaderId: z.string().optional(),
});
const cdpFrameTreeSchema = z.object({
  frameTree: z.object({ frame: z.object({ id: z.string() }) }),
});
const navigationHistorySchema = z.object({
  currentIndex: z.number(),
  entries: z.array(
    z.object({ id: z.number(), title: z.string().optional(), url: z.string().optional() })
  ),
});
const pageIdentitySchema = z.object({
  title: z.string().optional(),
  url: z.string().optional(),
});

const fail = (error: string): EvalTabResult => ({ error, ok: false });
const done = (value: unknown): EvalTabResult => ({ ok: true, value });

const getStringArgument = (args: Record<string, unknown>, name: string): string | undefined => {
  const parsed = stringSchema.safeParse(args[name]);

  return parsed.success ? parsed.data : undefined;
};

const getBooleanArgument = (args: Record<string, unknown>, name: string): boolean | undefined => {
  const parsed = booleanSchema.safeParse(args[name]);

  return parsed.success ? parsed.data : undefined;
};

const getPositiveNumberArgument = (
  args: Record<string, unknown>,
  name: string
): number | undefined => {
  if (args[name] === undefined || args[name] === null) {
    return undefined;
  }

  const parsed = numberSchema.safeParse(args[name]);

  return parsed.success && Number.isFinite(parsed.data) && parsed.data > 0
    ? parsed.data
    : undefined;
};

const getIndexArgument = (args: Record<string, unknown>, name: string): number | undefined => {
  if (args[name] === undefined || args[name] === null) {
    return undefined;
  }

  const parsed = integerSchema.safeParse(args[name]);

  return parsed.success && parsed.data >= 0 ? parsed.data : undefined;
};

const getExceptionMessage = (exceptionDetails: unknown): string => {
  const parsed = cdpExceptionSchema.safeParse(exceptionDetails);

  return parsed.success && parsed.data.text.trim() !== ''
    ? `Page evaluation failed: ${parsed.data.text}`
    : 'Page evaluation failed.';
};

/**
 * Carries over the old eval guard: a value that cannot survive JSON is an
 * error, and a string longer than the guard is returned truncated with its
 * original length so the model can see how much it did not receive.
 */
export const serializeBrowserEvaluateResult = (value: unknown): EvalTabResult => {
  const stringValue = stringSchema.safeParse(value);

  if (stringValue.success) {
    if (stringValue.data.length > MAX_BROWSER_EVALUATE_STRING_LENGTH) {
      return done({
        originalLength: stringValue.data.length,
        truncated: true,
        type: 'string',
        value: stringValue.data.slice(0, MAX_BROWSER_EVALUATE_STRING_LENGTH),
      });
    }

    return done(stringValue.data);
  }

  if (value === undefined) {
    return { ok: true };
  }

  try {
    JSON.stringify(value);
  } catch {
    return fail('Eval result was not JSON-serializable.');
  }

  return done(value);
};

const readEvaluateResponse = (response: Record<string, unknown> | undefined): EvalTabResult => {
  const parsed = cdpEvaluateResponseSchema.safeParse(response);

  if (!parsed.success) {
    return fail('Debugger returned an invalid evaluate response.');
  }

  const { exceptionDetails, result } = parsed.data;

  if (exceptionDetails !== undefined) {
    return fail(getExceptionMessage(exceptionDetails));
  }

  if (result === undefined) {
    return fail('Debugger returned an invalid evaluate result.');
  }

  return Object.hasOwn(result, 'value')
    ? serializeBrowserEvaluateResult(result.value)
    : { ok: true };
};

const sleep = (ms: number): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- a poll interval has no other primitive
  new Promise(resolve => {
    setTimeout(resolve, ms);
  });

const runPageExpression = async (
  session: BrowserToolPageActionSession,
  expression: string
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- CDP returns an arbitrary JSON value; every caller parses it at its own boundary.
): Promise<unknown> => {
  const response = await session.send('Runtime.evaluate', {
    awaitPromise: true,
    expression,
    returnByValue: true,
  });
  const parsed = cdpEvaluateResponseSchema.safeParse(response);

  if (!parsed.success) {
    throw new Error('Debugger returned an invalid evaluate response.');
  }

  if (parsed.data.exceptionDetails !== undefined) {
    throw new Error(getExceptionMessage(parsed.data.exceptionDetails));
  }

  return parsed.data.result?.value;
};

const waitForPageLoad = async (
  session: BrowserToolPageActionSession,
  now: () => number,
  timeoutMs = DEFAULT_PAGE_LOAD_TIMEOUT_MS
): Promise<void> => {
  const start = now();

  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- polling a page condition is inherently sequential
      if ((await runPageExpression(session, 'document.readyState')) === 'complete') {
        return;
      }
    } catch {
      // A destroyed execution context mid-navigation is expected; poll again until the deadline.
    }

    if (now() - start >= timeoutMs) {
      return;
    }

    // eslint-disable-next-line no-await-in-loop -- polling a page condition is inherently sequential
    await sleep(PAGE_LOAD_POLL_INTERVAL_MS);
  }
};

interface PageLoadWaitResult {
  readonly error?: string;
}

interface PageLoadWaiter {
  readonly dispose: () => void;
  readonly wait: (options?: {
    readonly frameId?: string | undefined;
    readonly ignorePreResponseStopped?: boolean | undefined;
  }) => Promise<PageLoadWaitResult>;
}

/**
 * Arms a `Page` load-event waiter before a navigation command is sent so a
 * synchronous or fast event emitted while the command is in flight is kept.
 * Main-frame `frameStartedLoading` resets an earlier completion (an aborted
 * prior navigation's stop) so only the new load can satisfy the wait.
 *
 * Frame-scoped events never match until the target frame is known: a freshly
 * attached session may not have learned its main frame id yet, and a subframe
 * event must not complete the main frame's navigation. Completions seen while
 * the target is unknown are kept per frame and only adopted once the target is
 * known.
 */
const createPageLoadWaiter = (
  session: BrowserToolPageActionSession,
  now: () => number,
  waiterOptions: {
    readonly frameId?: string | undefined;
    readonly timeoutMs?: number | undefined;
  } = {}
): PageLoadWaiter => {
  const deadline = now() + (waiterOptions.timeoutMs ?? DEFAULT_PAGE_LOAD_TIMEOUT_MS);
  let expectedFrameId: string | undefined = waiterOptions.frameId;
  let mainFrameId: string | undefined = undefined;
  // Per-frame start counts, so a subframe restart never hides a pre-response main-frame stop.
  const frameStarts = new Map<string, number>();
  // Start sequence so a `load` completed before the target frame is known can be invalidated later.
  let frameStartSequence = 0;
  const lastFrameStartSequence = new Map<string, number>();
  const pendingFrameCompletions = new Map<
    string,
    { readonly generation: number; readonly kind: BrowserToolPageLoadEvent['kind'] }
  >();
  let completed = false;
  let completedAtGeneration = 0;
  let completedAtFrameStartSequence = 0;
  let completedFrameId: string | undefined = undefined;
  let completedKind: BrowserToolPageLoadEvent['kind'] | undefined = undefined;
  let finished = false;
  let finalResult: PageLoadWaitResult = {};
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  let resolveWait: ((result: PageLoadWaitResult) => void) | undefined = undefined;
  let stopPageLoad: (() => void) | undefined = undefined;
  let stopDialogs: (() => void) | undefined = undefined;

  const targetFrameId = (): string | undefined => expectedFrameId ?? mainFrameId;

  const matchesTarget = (
    frameId: string | undefined,
    kind: BrowserToolPageLoadEvent['kind']
  ): boolean => {
    if (kind === 'load' || kind === 'detached') {
      return true;
    }

    if (frameId === undefined) {
      return false;
    }

    const target = targetFrameId();

    return target !== undefined && frameId === target;
  };

  const clearCompletion = (): void => {
    completed = false;
    completedAtGeneration = 0;
    completedAtFrameStartSequence = 0;
    completedFrameId = undefined;
    completedKind = undefined;
  };

  const completionMatchesTarget = (): boolean => {
    if (
      !completed ||
      completedKind === undefined ||
      !matchesTarget(completedFrameId, completedKind)
    ) {
      return false;
    }

    if (completedKind === 'load' && completedFrameId === undefined) {
      const target = targetFrameId();

      if (
        target !== undefined &&
        (lastFrameStartSequence.get(target) ?? 0) > completedAtFrameStartSequence
      ) {
        return false;
      }
    }

    return true;
  };

  const finish = (result: PageLoadWaitResult): void => {
    if (finished) {
      return;
    }

    finished = true;
    finalResult = result;
    frameStarts.clear();
    lastFrameStartSequence.clear();
    pendingFrameCompletions.clear();

    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }

    stopPageLoad?.();
    stopDialogs?.();
    stopPageLoad = undefined;
    stopDialogs = undefined;
    resolveWait?.(result);
    resolveWait = undefined;
  };

  const maybeResolve = (): void => {
    if (finished || resolveWait === undefined || !completionMatchesTarget()) {
      return;
    }

    finish({});
  };

  const adoptPendingCompletion = (): void => {
    if (completed && !completionMatchesTarget()) {
      clearCompletion();
    }

    if (!completed) {
      const target = targetFrameId();
      const pending = target === undefined ? undefined : pendingFrameCompletions.get(target);

      if (target !== undefined && pending !== undefined) {
        pendingFrameCompletions.delete(target);
        completed = true;
        completedAtGeneration = pending.generation;
        completedAtFrameStartSequence = frameStartSequence;
        completedFrameId = target;
        completedKind = pending.kind;
      }
    }

    maybeResolve();
  };

  const onPageLoad = (event: BrowserToolPageLoadEvent): void => {
    if (finished) {
      return;
    }

    if (event.mainFrameId !== undefined) {
      ({ mainFrameId } = event);
    }

    if (event.kind === 'detached') {
      finish({});
      return;
    }

    if (event.kind === 'frame-started-loading') {
      if (event.frameId !== undefined) {
        const starts = (frameStarts.get(event.frameId) ?? 0) + 1;
        frameStarts.set(event.frameId, starts);
        frameStartSequence += 1;
        lastFrameStartSequence.set(event.frameId, frameStartSequence);
        pendingFrameCompletions.delete(event.frameId);

        if (
          completed &&
          (completedFrameId === event.frameId || matchesTarget(event.frameId, event.kind))
        ) {
          clearCompletion();
        }
      }

      adoptPendingCompletion();
      return;
    }

    const generation = event.frameId === undefined ? 0 : (frameStarts.get(event.frameId) ?? 0);

    if (matchesTarget(event.frameId, event.kind)) {
      completed = true;
      completedAtGeneration = generation;
      completedAtFrameStartSequence = frameStartSequence;
      completedFrameId = event.frameId;
      completedKind = event.kind;
      maybeResolve();
    } else if (targetFrameId() === undefined && event.frameId !== undefined) {
      pendingFrameCompletions.set(event.frameId, { generation, kind: event.kind });
    }

    if (!finished) {
      adoptPendingCompletion();
    }
  };

  stopPageLoad = session.watchPageLoad?.(onPageLoad);
  stopDialogs = session.watchDialogs?.(() => {
    finish({ error: BROWSER_TOOL_DIALOG_OPEN_ERROR });
  });

  const dispose = (): void => {
    if (finished) {
      return;
    }

    finished = true;
    frameStarts.clear();
    lastFrameStartSequence.clear();
    pendingFrameCompletions.clear();

    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }

    stopPageLoad?.();
    stopDialogs?.();
    stopPageLoad = undefined;
    stopDialogs = undefined;
    resolveWait = undefined;
  };

  const wait: PageLoadWaiter['wait'] = options => {
    if (options?.frameId !== undefined) {
      expectedFrameId = options.frameId;
    }

    adoptPendingCompletion();

    if (finished) {
      return Promise.resolve(finalResult);
    }

    if (
      options?.ignorePreResponseStopped === true &&
      completed &&
      completedKind === 'frame-stopped-loading' &&
      completedAtGeneration === 0
    ) {
      // A stop observed before the cross-document navigate response belongs to a prior aborted navigation.
      clearCompletion();
    }

    if (completionMatchesTarget()) {
      finish({});
      return Promise.resolve({});
    }

    // eslint-disable-next-line promise/avoid-new -- a timeout race has no other primitive
    return new Promise<PageLoadWaitResult>(resolve => {
      resolveWait = resolve;
      timer = setTimeout(
        () => {
          finish({});
        },
        Math.max(0, deadline - now())
      );
    });
  };

  return { dispose, wait };
};

const readPageIdentity = async (
  session: BrowserToolPageActionSession
): Promise<{ readonly title: string; readonly url: string }> => {
  try {
    const parsed = pageIdentitySchema.safeParse(
      await runPageExpression(session, '({ title: document.title, url: location.href })')
    );

    return parsed.success
      ? { title: parsed.data.title ?? '', url: parsed.data.url ?? '' }
      : { title: '', url: '' };
  } catch {
    return { title: '', url: '' };
  }
};

interface NavigationResult {
  readonly errorText?: string;
  readonly frameId?: string;
  readonly loaderId?: string;
}

/**
 * Starts a `Page.navigate` and returns its `errorText` when the browser could
 * not load the URL (a network or protocol-level failure). Upstream reports that
 * as a tool error instead of the previous page's identity. `loaderId` is empty
 * for a same-document navigation; `frameId` names the frame the browser
 * navigated.
 */
const navigateToUrl = async (
  session: BrowserToolPageActionSession,
  url: string
): Promise<NavigationResult> => {
  const parsed = cdpNavigateResponseSchema.safeParse(await session.send('Page.navigate', { url }));

  if (!parsed.success) {
    return {};
  }

  const { errorText, frameId, loaderId } = parsed.data;
  const failed = errorText !== undefined && errorText.trim() !== '';

  return {
    ...(failed ? { errorText } : {}),
    ...(frameId === undefined ? {} : { frameId }),
    ...(loaderId === undefined ? {} : { loaderId }),
  };
};

const resolveMainFrameId = async (
  session: BrowserToolPageActionSession
): Promise<string | undefined> => {
  try {
    const parsed = cdpFrameTreeSchema.safeParse(await session.send('Page.getFrameTree'));
    return parsed.success ? parsed.data.frameTree.frame.id : undefined;
  } catch {
    return undefined;
  }
};

const resolveElementObjectId = async (
  session: BrowserToolPageActionSession,
  resolved: BrowserToolUniqueTarget
): Promise<string | undefined> => {
  const response = await session.send(
    'DOM.resolveNode',
    resolved.kind === 'ref'
      ? { backendNodeId: resolved.backendNodeId }
      : { nodeId: resolved.nodeId }
  );
  const parsed = cdpResolveNodeResponseSchema.safeParse(response);

  return parsed.success ? parsed.data.object?.objectId : undefined;
};

const evaluateFunctionInPage = async (
  session: BrowserToolPageActionSession,
  functionText: string,
  target: string | undefined
): Promise<EvalTabResult> => {
  if (target === undefined) {
    return readEvaluateResponse(
      await session.send('Runtime.evaluate', {
        awaitPromise: true,
        expression: `(${functionText})()`,
        returnByValue: true,
      })
    );
  }

  const resolved = await session.resolveTarget(target);

  if (resolved?.kind === 'ambiguous') {
    return fail(ambiguousSelectorError(resolved.matches));
  }

  if (resolved === undefined) {
    return fail(`Element was not found for target: ${target}`);
  }

  const objectId = await resolveElementObjectId(session, resolved);

  if (objectId === undefined) {
    return fail('Element could not be resolved in the page.');
  }

  return readEvaluateResponse(
    await session.send('Runtime.callFunctionOn', {
      awaitPromise: true,
      functionDeclaration: `function() { return (${functionText})(this); }`,
      objectId,
      returnByValue: true,
    })
  );
};

/**
 * Viewports a resize already overrode, so a later resize clears the old
 * override first. The key is the tab's shared viewport identity, so a resize
 * from one caller view and the tab's own session agree.
 */
const resizedViewports = new WeakSet<object>();

const viewportKeyOf = (session: BrowserToolPageActionSession): object =>
  session.viewportState ?? session;

const grantsOrigin = (origins: readonly string[], url: string | undefined): boolean => {
  const origin = toBrowserOrigin(url);

  return origin !== undefined && origins.some(pattern => originPatternMatches(pattern, origin));
};

type NavigationUrlValidation =
  | { readonly ok: true; readonly url: string }
  | { readonly error: string; readonly ok: false };

const parseNavigationUrl = (url: string): URL | undefined => {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
};

const validateNavigationUrl = (url: string, allowFile: boolean): NavigationUrlValidation => {
  const parsed = parseNavigationUrl(url);

  if (parsed === undefined) {
    return { error: `Refusing to navigate to a relative or malformed URL: ${url}`, ok: false };
  }

  const scheme = parsed.protocol.slice(0, -1);

  if (
    parsed.protocol === 'http:' ||
    parsed.protocol === 'https:' ||
    (allowFile && parsed.protocol === 'file:')
  ) {
    return { ok: true, url };
  }

  return { error: `Refusing to navigate to a ${scheme}: URL.`, ok: false };
};

const runNavigate = async (
  session: BrowserToolPageActionSession,
  args: Record<string, unknown>,
  options: BrowserToolPageActionOptions
): Promise<EvalTabResult> => {
  const now = options.now ?? Date.now;
  const url = getStringArgument(args, 'url');

  if (url === undefined || url.trim() === '') {
    return fail('browser_navigate needs a url.');
  }

  if (
    options.agentAccess !== undefined &&
    !grantsOrigin(options.agentAccess.navigateOrigins, url)
  ) {
    return fail(`Navigating to ${url} needs a navigate grant for that origin (blocked).`);
  }

  const allowFile =
    options.agentAccess !== undefined && grantsOrigin(options.agentAccess.navigateOrigins, url);
  const validation = validateNavigationUrl(url, allowFile);

  if (!validation.ok) {
    return fail(validation.error);
  }

  const waiter =
    session.watchPageLoad === undefined ? undefined : createPageLoadWaiter(session, now);

  try {
    const navigation = await navigateToUrl(session, url);

    if (navigation.errorText !== undefined) {
      return fail(`browser_navigate could not load ${url}: ${navigation.errorText}`);
    }

    if (waiter === undefined) {
      await waitForPageLoad(session, now);
    } else {
      // A loaderId-less response is usually a same-document navigation: the
      // Previous document's readyState is already complete, so wait for the
      // Navigation event instead of sampling it.
      const frameId = navigation.frameId ?? (await resolveMainFrameId(session));
      const waitResult = await waiter.wait({
        frameId,
        ...(navigation.loaderId !== undefined && navigation.loaderId !== ''
          ? { ignorePreResponseStopped: true }
          : {}),
      });

      if (waitResult.error !== undefined) {
        return fail(waitResult.error);
      }
    }

    return done(await readPageIdentity(session));
  } finally {
    waiter?.dispose();
  }
};

const runNavigateBack = async (
  session: BrowserToolPageActionSession,
  options: BrowserToolPageActionOptions
): Promise<EvalTabResult> => {
  const now = options.now ?? Date.now;
  const parsed = navigationHistorySchema.safeParse(await session.send('Page.getNavigationHistory'));

  if (!parsed.success) {
    return fail('The page history was unavailable.');
  }

  const previous =
    parsed.data.currentIndex > 0 ? parsed.data.entries[parsed.data.currentIndex - 1] : undefined;

  if (previous === undefined) {
    return fail('There is no previous page in the history.');
  }

  if (previous.url === undefined) {
    return fail('Going back is blocked: the browser does not name the previous page.');
  }

  // A tab opened blank can go back to its blank start, which no grant can name; every other destination follows the navigate rules.
  const isBlankStart = previous.url === 'about:blank';
  const granted =
    options.agentAccess !== undefined &&
    grantsOrigin(options.agentAccess.navigateOrigins, previous.url);

  if (options.agentAccess !== undefined && !granted && !isBlankStart) {
    return fail(
      `Going back to ${toBrowserOrigin(previous.url) ?? 'the previous page'} needs a navigate grant for that origin (blocked).`
    );
  }

  if (!isBlankStart) {
    const validation = validateNavigationUrl(previous.url, granted);

    if (!validation.ok) {
      return fail(validation.error);
    }
  }

  const mainFrameId =
    session.watchPageLoad === undefined ? undefined : await resolveMainFrameId(session);
  const waiter =
    session.watchPageLoad === undefined
      ? undefined
      : createPageLoadWaiter(session, now, { frameId: mainFrameId });

  try {
    await session.send('Page.navigateToHistoryEntry', { entryId: previous.id });

    if (waiter === undefined) {
      await waitForPageLoad(session, now);
    } else {
      const waitResult = await waiter.wait({ frameId: mainFrameId });

      if (waitResult.error !== undefined) {
        return fail(waitResult.error);
      }
    }

    const identity = await readPageIdentity(session);

    return done({
      title: identity.title === '' ? (previous.title ?? '') : identity.title,
      url: identity.url === '' ? (previous.url ?? '') : identity.url,
    });
  } finally {
    waiter?.dispose();
  }
};

const runResize = async (
  session: BrowserToolPageActionSession,
  args: Record<string, unknown>
): Promise<EvalTabResult> => {
  const width = getPositiveNumberArgument(args, 'width');
  const height = getPositiveNumberArgument(args, 'height');

  if (width === undefined || height === undefined) {
    return fail('browser_resize needs positive finite width and height.');
  }

  const viewportKey = viewportKeyOf(session);

  if (resizedViewports.has(viewportKey)) {
    await session.send('Emulation.clearDeviceMetricsOverride');
  }

  await session.send('Emulation.setDeviceMetricsOverride', {
    deviceScaleFactor: 1,
    height,
    mobile: false,
    width,
  });
  resizedViewports.add(viewportKey);

  return done({ height, width });
};

const runHandleDialog = async (
  session: BrowserToolPageActionSession,
  args: Record<string, unknown>
): Promise<EvalTabResult> => {
  const dialog = session.takeDialog();

  if (dialog === undefined) {
    return fail(BROWSER_TOOL_NO_DIALOG_ERROR);
  }

  const accept = getBooleanArgument(args, 'accept') ?? false;
  const promptText = getStringArgument(args, 'promptText');

  await session.send('Page.handleJavaScriptDialog', {
    accept,
    ...(promptText === undefined ? {} : { promptText }),
  });

  // The message was shown with the modal state, to a caller allowed to read it; echoing it here would show it to all.
  return done({ accepted: accept, type: dialog.type });
};

const runEvaluate = async (
  session: BrowserToolPageActionSession,
  args: Record<string, unknown>
): Promise<EvalTabResult> => {
  const functionText = getStringArgument(args, 'function');

  if (functionText === undefined || functionText.trim() === '') {
    return fail('browser_evaluate needs a function argument.');
  }

  const result = await evaluateFunctionInPage(
    session,
    functionText,
    getStringArgument(args, 'target')
  );
  const filename = getStringArgument(args, 'filename');

  return result.ok && filename !== undefined && filename !== ''
    ? done({
        note: 'The Kilo extension cannot write result files; the value is returned instead.',
        value: result.value,
      })
    : result;
};

// eslint-disable-next-line require-await, typescript-eslint/require-await -- the tabs API is optional; the absent branch resolves to no tabs
const listInspectableTabs = async (
  tabsApi: BrowserToolPageTabsApi | undefined
): Promise<InspectableTab[] | undefined> => {
  if (tabsApi?.query === undefined) {
    return undefined;
  }

  return listInspectableTabsWithTabsApi(tabsApi);
};

const closeTab = async (
  tabsApi: BrowserToolPageTabsApi,
  tabId: number,
  session: BrowserToolPageActionSession | undefined
): Promise<EvalTabResult> => {
  const remove = tabsApi.remove?.bind(tabsApi);

  if (remove === undefined) {
    return fail('The browser cannot close tabs through this API.');
  }

  await remove(tabId);
  await session?.dispose?.();

  return done('Closed the tab.');
};

/**
 * The tabs an agent caller can reach, which is the D9 boundary: its session's
 * group (the tabs the user dragged in or shared). Acting on any other tab is
 * refused, and a grant for that origin is not an allowance, so listing one
 * would only report the user's other tabs — with their count — and hand out an
 * index that select and close must refuse. A panel caller reaches every tab.
 */
const reachableTabs = (
  tabs: readonly InspectableTab[],
  access: BrowserAgentAccess | undefined
): readonly InspectableTab[] =>
  access === undefined ? tabs : tabs.filter(tab => access.groupTabs?.includes(tab.id) === true);

type ReachableTabResolution =
  | { readonly ok: true; readonly tab: InspectableTab }
  | { readonly error: string; readonly ok: false };

/**
 * The tab at a listed index. `list` numbers only the reachable tabs, so select
 * and close resolve the same way. Every index past that list is one refusal
 * when the caller is an agent: a different answer for a browser tab the list
 * omits would report how many tabs the browser holds. Without agent access
 * the list is the browser's, so a past index names nothing.
 */
const reachableTabAt = (
  tabs: readonly InspectableTab[],
  access: BrowserAgentAccess | undefined,
  index: number
): ReachableTabResolution => {
  const tab = reachableTabs(tabs, access)[index];

  if (tab !== undefined) {
    return { ok: true, tab };
  }

  return access === undefined
    ? { error: `No tab at index ${String(index)}.`, ok: false }
    : { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false };
};

/**
 * The tab tools: `list` reports the tabs this caller may reach, `select` and
 * `close` address that same list by index, and `new` opens a tab behind the
 * user's.
 */
const runTabs = async (
  args: Record<string, unknown>,
  session: BrowserToolPageActionSession | undefined,
  options: BrowserToolPageActionOptions
): Promise<EvalTabResult> => {
  const action = getStringArgument(args, 'action');

  if (action === undefined || action === '') {
    return fail('browser_tabs requires an action of list, new, close or select.');
  }

  if (action === 'list') {
    const tabs = await listInspectableTabs(options.tabsApi);

    if (tabs === undefined) {
      return fail('The browser tab API is unavailable.');
    }

    // The index counts only the tabs this caller can reach, so a listed index is always one it may select or close.
    const listed = reachableTabs(tabs, options.agentAccess).map((tab, index) => ({
      index,
      selected: tab.id === options.tabId,
      title: tab.title,
      url: tab.url,
    }));

    // An agent reads Playwright MCP's own list shape, `- 1: (current) [Title](url)`.
    // One prompt then works on either backend, and the list costs lines instead of JSON per tab.
    // The panel keeps the tab objects it renders from.
    return done(
      options.agentAccess === undefined
        ? { tabs: listed }
        : listed
            .map(
              tab =>
                `- ${String(tab.index)}: ${tab.selected ? '(current) ' : ''}[${tab.title}](${tab.url})`
            )
            .join('\n')
    );
  }

  if (action === 'new') {
    const create = options.tabsApi?.create?.bind(options.tabsApi);

    if (create === undefined) {
      return fail('The browser cannot open a new tab through this API.');
    }

    const url = getStringArgument(args, 'url');

    if (
      options.agentAccess !== undefined &&
      url !== undefined &&
      !grantsOrigin(options.agentAccess.navigateOrigins, url)
    ) {
      return fail(`Opening a tab at ${url} needs a navigate grant for that origin (blocked).`);
    }

    if (url !== undefined) {
      const allowFile =
        options.agentAccess !== undefined && grantsOrigin(options.agentAccess.navigateOrigins, url);
      const validation = validateNavigationUrl(url, allowFile);

      if (!validation.ok) {
        return fail(validation.error);
      }
    }

    // A tool call never takes the user's foreground: the tab opens behind the one they are looking at (D9).
    const tab = await create(url === undefined ? { active: false } : { active: false, url });

    if (tab?.id !== undefined) {
      options.noteTabCreated?.(tab.id, options.tabId);
    }

    return done({
      selected: true,
      tabId: tab?.id,
      title: tab?.title ?? '',
      url: tab?.url ?? url ?? '',
    });
  }

  if (action === 'close') {
    const index = getIndexArgument(args, 'index');
    let { tabId } = options;

    if (index !== undefined) {
      const tabs = await listInspectableTabs(options.tabsApi);
      const found =
        tabs === undefined ? undefined : reachableTabAt(tabs, options.agentAccess, index);

      if (found === undefined || !found.ok) {
        return fail(found?.error ?? `No tab at index ${String(index)}.`);
      }

      tabId = found.tab.id;
    }

    if (tabId === undefined) {
      return fail(BROWSER_TOOL_NO_SELECTED_TAB_ERROR);
    }

    if (options.tabsApi === undefined) {
      return fail('The browser tab API is unavailable.');
    }

    // Disposing is only correct when the closed tab is the agent's target.
    return closeTab(options.tabsApi, tabId, tabId === options.tabId ? session : undefined);
  }

  if (action === 'select') {
    const index = getIndexArgument(args, 'index');

    if (index === undefined) {
      return fail('browser_tabs select needs an index.');
    }

    const tabs = await listInspectableTabs(options.tabsApi);
    const found = tabs === undefined ? undefined : reachableTabAt(tabs, options.agentAccess, index);

    if (found === undefined || !found.ok) {
      return fail(found?.error ?? `No tab at index ${String(index)}.`);
    }

    const { tab } = found;

    const update = options.tabsApi?.update?.bind(options.tabsApi);

    if (update === undefined) {
      return fail('The browser cannot select tabs through this API.');
    }

    await update(tab.id, { active: true });

    return done({
      selected: true,
      tabId: tab.id,
      title: tab.title,
      url: tab.url,
    });
  }

  return fail(`browser_tabs requires an action of list, new, close or select.`);
};

const runWebMcpList = async (options: BrowserToolPageActionOptions): Promise<EvalTabResult> => {
  if (options.webMcpDiscover === undefined) {
    return fail('WebMCP discovery API is unavailable.');
  }

  if (options.tabId === undefined) {
    return fail(BROWSER_TOOL_NO_SELECTED_TAB_ERROR);
  }

  const discovery = await options.webMcpDiscover(options.tabId);

  if (discovery === undefined) {
    return fail('WebMCP discovery returned an invalid result.');
  }

  return done({
    tools: readableWebMcpTools(discovery.tools, options.agentScope?.readableOrigins).map(tool => ({
      description: tool.description,
      inputSchema: tool.inputSchema,
      name: tool.name,
      origin: tool.origin,
      title: tool.title,
    })),
  });
};

const runWebMcpCall = async (
  args: Record<string, unknown>,
  options: BrowserToolPageActionOptions
): Promise<EvalTabResult> => {
  if (options.webMcpDiscover === undefined || options.webMcpExecute === undefined) {
    return fail('WebMCP API is unavailable.');
  }

  const parsed = webMcpCallArgumentsSchema.safeParse(args);

  if (!parsed.success) {
    return fail(webMcpCallArgumentError(parsed.error));
  }

  const { name } = parsed.data;

  if (options.tabId === undefined) {
    return fail(BROWSER_TOOL_NO_SELECTED_TAB_ERROR);
  }

  const { tabId, webMcpDiscover: discover, webMcpExecute: execute } = options;
  const getTab = options.tabsApi?.get?.bind(options.tabsApi);
  const readTabOrigin = async (): Promise<string | undefined> => {
    if (getTab === undefined) {
      return undefined;
    }

    try {
      const tab: BrowserTabInfo | undefined = await getTab(tabId);
      return toBrowserOrigin(tab?.url);
    } catch {
      return undefined;
    }
  };
  const discoverPair = async (
    forceRefresh: boolean
  ): Promise<{
    readonly discovery: WebMcpDiscoveryLookup | undefined;
    readonly tabOrigin: string | undefined;
  }> => {
    if (getTab === undefined) {
      return {
        discovery: forceRefresh ? await discover(tabId, { refresh: true }) : await discover(tabId),
        tabOrigin: undefined,
      };
    }

    const [discovery, tabOrigin] = await Promise.all([
      forceRefresh ? discover(tabId, { refresh: true }) : discover(tabId),
      readTabOrigin(),
    ]);

    // A navigation that raced either read is visible when the page reported the origin it verified against the tab's; discard the pair and read both again.
    if (
      discovery !== undefined &&
      discovery.documentId !== '' &&
      discovery.tabOrigin !== undefined &&
      discovery.tabOrigin !== tabOrigin
    ) {
      const freshDiscovery = await discover(tabId, { refresh: true });
      const freshTabOrigin = await readTabOrigin();

      // If the refresh itself failed, keep the original discovery only to report the unreadable origin or mismatch refusal; it is never executed.
      return { discovery: freshDiscovery ?? discovery, tabOrigin: freshTabOrigin };
    }

    return { discovery, tabOrigin };
  };
  const resolvePair = (pair: {
    readonly discovery: WebMcpDiscoveryLookup;
    readonly tabOrigin: string | undefined;
  }) =>
    resolveWebMcpToolRoute({
      documentId: pair.discovery.documentId,
      name,
      tabId,
      tabOrigin: pair.tabOrigin,
      tools: pair.discovery.tools,
    });
  const executeRoute = (
    route: Extract<ReturnType<typeof resolvePair>, { kind: 'route' }>['route']
  ) =>
    execute(
      createWebMcpToolCall({
        arguments: parsed.data.params ?? {},
        definitionSignature: route.definitionSignature,
        documentId: route.documentId,
        name,
        tabId: route.tabId,
        webMcpOrigin: route.origin,
      })
    );

  let pair = await discoverPair(false);

  if (pair.discovery === undefined || pair.discovery.documentId === '') {
    return fail('WebMCP discovery returned an invalid result.');
  }

  let resolution = resolvePair({ discovery: pair.discovery, tabOrigin: pair.tabOrigin });

  // A cached miss or origin refusal may describe a registration that changed after the cache entry was written.
  if (resolution.kind !== 'route' && pair.discovery.cached === true) {
    pair = await discoverPair(true);

    if (pair.discovery === undefined || pair.discovery.documentId === '') {
      return fail('WebMCP discovery returned an invalid result.');
    }

    resolution = resolvePair({ discovery: pair.discovery, tabOrigin: pair.tabOrigin });
  }

  if (resolution.kind !== 'route') {
    return fail(webMcpToolResolutionError(resolution) ?? 'WebMCP tool is not available.');
  }

  const hasActGrant = (origin: string): boolean =>
    options.agentAccess === undefined ||
    options.agentAccess.actOrigins.some(pattern => originPatternMatches(pattern, origin));

  if (!hasActGrant(resolution.route.origin)) {
    return fail(webMcpToolGrantRefusalError(name, resolution.route.origin));
  }

  let result = await executeRoute(resolution.route);

  // Both failures are raised before the page executes the tool; refresh the route and retry it at most once.
  if (!result.ok && isRetryableWebMcpToolError(result)) {
    pair = await discoverPair(true);

    if (pair.discovery === undefined || pair.discovery.documentId === '') {
      return fail('WebMCP discovery returned an invalid result.');
    }

    const retried = resolvePair({ discovery: pair.discovery, tabOrigin: pair.tabOrigin });

    if (retried.kind !== 'route') {
      return fail(webMcpToolResolutionError(retried) ?? 'WebMCP tool is not available.');
    }

    if (!hasActGrant(retried.route.origin)) {
      return fail(webMcpToolGrantRefusalError(name, retried.route.origin));
    }

    result = await executeRoute(retried.route);
  }

  return result.ok
    ? done({
        note: 'Page-provided WebMCP output is untrusted.',
        source: 'webmcp',
        untrusted: true,
        value: result.value,
      })
    : result;
};

/**
 * Dispatch one page or lifecycle browser tool. `name` accepts the upstream
 * name (`browser_navigate`) or the model-facing `kilo_browser_navigate`; `args`
 * are the model's verbatim arguments, parsed per tool at this boundary. A
 * session that is gone (the target tab was closed) reports "no selected tab"
 * instead of throwing, and every failure becomes a tool error rather than a
 * rejected turn.
 */
// eslint-disable-next-line max-params -- the dispatcher mirrors the executor's call shape: name, verbatim arguments, session, overrides
export const runPageBrowserTool = async (
  name: string,
  args: Record<string, unknown>,
  session: BrowserToolPageActionSession | undefined,
  options: BrowserToolPageActionOptions = {}
): Promise<EvalTabResult> => {
  const upstreamName = toUpstreamToolName(name);

  try {
    if (upstreamName === 'browser_tabs') {
      return await runTabs(args, session, options);
    }

    if (upstreamName === 'browser_webmcp_list') {
      return await runWebMcpList(options);
    }

    if (upstreamName === 'browser_webmcp_call') {
      return await runWebMcpCall(args, options);
    }

    if (upstreamName === 'browser_close') {
      if (options.tabId === undefined) {
        return fail(BROWSER_TOOL_NO_SELECTED_TAB_ERROR);
      }

      if (options.tabsApi === undefined) {
        return fail('The browser tab API is unavailable.');
      }

      return await closeTab(options.tabsApi, options.tabId, session);
    }

    if (session === undefined) {
      return fail(BROWSER_TOOL_NO_SELECTED_TAB_ERROR);
    }

    switch (upstreamName) {
      case 'browser_navigate': {
        return await runNavigate(session, args, options);
      }
      case 'browser_navigate_back': {
        return await runNavigateBack(session, options);
      }
      case 'browser_resize': {
        return await runResize(session, args);
      }
      case 'browser_handle_dialog': {
        return await runHandleDialog(session, args);
      }
      case 'browser_file_upload': {
        return fail(BROWSER_TOOL_NO_FILE_CHOOSER_ERROR);
      }
      case 'browser_evaluate': {
        return await runEvaluate(session, args);
      }
      case 'browser_run_code_unsafe': {
        return fail(RUN_CODE_UNSUPPORTED_ERROR);
      }
      default: {
        return fail(`${name} is not a page browser tool.`);
      }
    }
  } catch (error) {
    return fail(
      `${upstreamName} failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
};

/**
 * Clears the device-metrics override a resize applied to this tab. The wiring
 * calls it when it disposes a tab's session so a resized tab returns to its
 * natural viewport.
 */
export const clearBrowserToolResize = async (
  session: BrowserToolPageActionSession | undefined
): Promise<void> => {
  if (session === undefined) {
    return;
  }

  const viewportKey = viewportKeyOf(session);

  if (!resizedViewports.has(viewportKey)) {
    return;
  }

  resizedViewports.delete(viewportKey);

  try {
    await session.send('Emulation.clearDeviceMetricsOverride');
  } catch {
    // The tab may be gone; the override went with it.
  }
};
