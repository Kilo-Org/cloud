/* eslint-disable max-lines -- One module owns the read-only browser tools; the shared helpers keep their shapes consistent. */
import { z } from 'zod';
import {
  MAX_BROWSER_TOOL_FIND_CONTEXT_LINES,
  MAX_BROWSER_TOOL_FIND_LINES,
  boundBrowserToolText,
  captureBrowserAriaSnapshot,
  caughtMessage,
  describeUnsupportedFilename,
  readPageBoolean,
  renderBrowserAriaSnapshotLine,
  resolveTargetBackendNodeId,
} from './browser-tool-snapshot';
import type {
  BrowserAriaSnapshotCapture,
  BrowserAriaSnapshotLine,
  BrowserSnapshotCaptureOptions,
  BrowserToolPageSession,
} from './browser-tool-snapshot';
import { ambiguousSelectorError, originPatternMatches } from './browser-agent-checks';
import { KILO_BROWSER_TOOL_PREFIX } from './browser-tool-contract';
import type {
  BrowserConsoleMessage,
  BrowserNetworkRequest,
  BrowserToolCallResult,
} from './browser-tool-session';
import type {
  AgentFrameInventory,
  AgentReadScope,
  AgentScreenshotGeometry,
  BrowserAgentFrame,
} from './browser-agent-frames';
import {
  captureAgentSnapshotView,
  createAgentFrameReader,
  filterAgentConsoleMessages,
  filterAgentNetworkRequests,
  frameWithOwnerNode,
  mainFrameOf,
  readAgentFrames,
  readableFramesOf,
  readAgentScreenshotGeometry,
  readSensitiveFieldBoxes,
  readWithheldFrameBoxes,
  withheldFramesOf,
} from './browser-agent-frames';
import { recompressPngBase64 } from './browser-png';
import { maskScreenshotDataUrl } from './browser-screenshot-masking';
import type {
  ScreenshotBox,
  ScreenshotMaskInput,
  ScreenshotMaskResult,
} from './browser-screenshot-masking';
import {
  redactSensitiveBody,
  redactSensitiveHeaders,
  redactSensitiveUrl,
  renderResponseBody,
} from './browser-tool-redaction';
import { compileSearchPattern, UNSAFE_PATTERN_PROBLEM } from './browser-tool-search-pattern';
import type { SearchPattern } from './browser-tool-search-pattern';

/**
 * The seven upstream Playwright MCP read-only tools (`readOnlyHint: true`)
 * implemented by the debugger read path. Safe mode also exposes the read-only
 * `browser_webmcp_list`, which the page-actions family owns because of its
 * discovery hook and origin scoping. Names are upstream names (no `kilo_`
 * prefix); the executor maps a model-facing `kilo_browser_*` call onto one.
 */
export const READ_BROWSER_TOOL_NAMES = [
  'browser_console_messages',
  'browser_find',
  'browser_network_request',
  'browser_network_requests',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_wait_for',
] as const;

export type ReadBrowserToolName = (typeof READ_BROWSER_TOOL_NAMES)[number];

const READ_BROWSER_TOOL_NAME_SET: ReadonlySet<string> = new Set(READ_BROWSER_TOOL_NAMES);

const toUpstreamToolName = (name: string): string =>
  name.startsWith(KILO_BROWSER_TOOL_PREFIX) ? name.slice(KILO_BROWSER_TOOL_PREFIX.length) : name;

export const isReadBrowserToolName = (name: string): name is ReadBrowserToolName =>
  READ_BROWSER_TOOL_NAME_SET.has(name);

/** Clock, pause and timeout overrides so `browser_wait_for` is testable without real waits. */
export interface BrowserReadToolOptions {
  /**
   * Present only for a CLI agent caller: the reads are frame-scoped to these
   * `read` origins, hidden text is stripped and sensitive values are masked.
   * A panel or workflow caller has no scope and keeps today's behaviour.
   */
  readonly agentScope?: AgentReadScope | undefined;
  /** The call's shared frame inventory, so the grant check, the mask and the withheld report read one tree. */
  readonly readFrames?: (() => Promise<AgentFrameInventory>) | undefined;
  /** The masker used on agent screenshots; tests inject one instead of an OffscreenCanvas. */
  readonly maskScreenshot?: (input: ScreenshotMaskInput) => Promise<ScreenshotMaskResult>;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly waitTimeoutMs?: number;
}

export interface BrowserReadActionDeps extends BrowserReadToolOptions {
  readonly session: BrowserToolPageSession;
}

export type BrowserReadActionHandler = (
  arguments_: Record<string, unknown>,
  deps: BrowserReadActionDeps
) => Promise<BrowserToolCallResult>;

/** The screenshot value: the image the caller gates on `supportsImages`, plus its text line. */
export interface BrowserToolScreenshotValue {
  readonly dataUrl: string;
  readonly mediaType: string;
  readonly text: string;
}

/** Playwright MCP's default timeout for a text wait, in milliseconds. */
export const DEFAULT_BROWSER_TOOL_WAIT_TIMEOUT_MS = 5000;
/** Poll cadence for a text wait. */
export const BROWSER_TOOL_WAIT_POLL_INTERVAL_MS = 100;
/** `browser_wait_for` never sleeps longer than a minute, whatever `time` asks. */
export const MAX_BROWSER_TOOL_WAIT_SECONDS = 60;
/** `browser_find` reports at most this many matches. */
export const MAX_BROWSER_TOOL_FIND_MATCHES = 20;
/** Characters of `browser_network_request` `response-body` output. */
export const MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH = 20_000;

const CONSOLE_LEVELS = ['debug', 'info', 'warning', 'error'] as const;
type ConsoleLevel = (typeof CONSOLE_LEVELS)[number];
// Each level includes the more severe ones, so a message is kept when its rank is at least the requested rank.
const CONSOLE_LEVEL_RANK = {
  debug: 0,
  error: 3,
  info: 1,
  warning: 2,
} satisfies Record<ConsoleLevel, number>;

const STATIC_RESOURCE_TYPES = new Set([
  'Font',
  'Image',
  'Media',
  'Manifest',
  'Script',
  'SignedExchange',
  'Stylesheet',
  'TextTrack',
]);

const ALL_NETWORK_REQUEST_PARTS = [
  'request-headers',
  'request-body',
  'response-headers',
  'response-body',
] as const;

const browserSnapshotArgumentsSchema = z.object({
  boxes: z.boolean().optional(),
  depth: z.number().optional(),
  filename: z.string().optional(),
  target: z.string().optional(),
});
const browserFindArgumentsSchema = z.object({
  regex: z.string().optional(),
  text: z.string().optional(),
});
const browserTakeScreenshotArgumentsSchema = z.object({
  element: z.string().optional(),
  filename: z.string().optional(),
  fullPage: z.boolean().optional(),
  scale: z.enum(['css', 'device']).optional(),
  target: z.string().optional(),
  type: z.enum(['png', 'jpeg', 'webp']).optional(),
});
const browserWaitForArgumentsSchema = z.object({
  text: z.string().optional(),
  textGone: z.string().optional(),
  time: z.number().optional(),
});
const browserConsoleMessagesArgumentsSchema = z.object({
  all: z.boolean().optional(),
  filename: z.string().optional(),
  level: z.enum(CONSOLE_LEVELS).optional(),
});
const browserNetworkRequestsArgumentsSchema = z.object({
  filename: z.string().optional(),
  filter: z.string().optional(),
  static: z.boolean().optional(),
});
const browserNetworkRequestArgumentsSchema = z.object({
  filename: z.string().optional(),
  index: z.number().int().optional(),
  number: z.number().int().optional(),
  part: z.enum(ALL_NETWORK_REQUEST_PARTS).optional(),
  requestId: z.string().optional(),
});
const screenshotDataSchema = z.object({ data: z.string() });
const boxModelSchema = z.object({
  model: z
    .object({
      content: z.array(z.number()).optional(),
      height: z.number().optional(),
      width: z.number().optional(),
    })
    .optional(),
});
const elementClipSchema = z.object({
  height: z.number(),
  width: z.number(),
  // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
  x: z.number(),
  // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
  y: z.number(),
});
const responseBodySchema = z.object({
  base64Encoded: z.boolean().optional(),
  body: z.string().optional(),
});

const fail = (error: string): BrowserToolCallResult => ({ error, ok: false });
const done = (text: string): BrowserToolCallResult => ({ ok: true, value: text });

const invalidArguments = (name: string, error: z.ZodError): BrowserToolCallResult =>
  fail(
    `Invalid arguments for ${name}: ${error.issues
      .map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`)
      .join('; ')}.`
  );

const defaultSleep = (milliseconds: number): Promise<void> =>
  // eslint-disable-next-line promise/avoid-new -- a plain timer has no promise-returning primitive to defer to
  new Promise<void>(resolve => {
    setTimeout(resolve, milliseconds);
  });

const getPause = (deps: BrowserReadActionDeps): ((milliseconds: number) => Promise<void>) =>
  deps.sleep ?? defaultSleep;

const getNow = (deps: BrowserReadActionDeps): (() => number) => deps.now ?? Date.now;

const getWaitTimeout = (deps: BrowserReadActionDeps): number =>
  deps.waitTimeoutMs ?? DEFAULT_BROWSER_TOOL_WAIT_TIMEOUT_MS;

const formatSeconds = (milliseconds: number): string => (milliseconds / 1000).toFixed(1);

/**
 * Playwright's `getByText` matches case-insensitively and ignores whitespace
 * differences. Both the scripting backend (`page.hasText`/`normText`) and this
 * debugger path normalize the same way, so the two backends of
 * `browser_wait_for` agree on what text is present.
 */
const normalizePageText = (value: string): string =>
  value.replaceAll(/\s+/gu, ' ').trim().toLowerCase();

/** Text longer than this is normalized on every sample instead of cached in the page wait. */
const MAX_CACHED_PAGE_TEXT_LENGTH = 100_000;
/**
 * Extra time host-side watchdog timers allow past the wait deadline: first for
 * a working page to resolve its own timer and disconnect its observer, then for
 * a cleanup evaluation to run before the tool call returns.
 */
const PAGE_WAIT_HOST_TIMEOUT_GRACE_MS = 50;
const PAGE_WAIT_CLEANUP_TIMEOUT_MS = 100;
/** Hard bound passed to CDP in case both the page and the cleanup evaluation are frozen. */
const PAGE_WAIT_CDP_TIMEOUT_GRACE_MS = 1000;
let pageWaitCancelSequence = 0;

const nextPageWaitCancelKey = (): string => {
  pageWaitCancelSequence += 1;

  return `__kiloBrowserWaitCancel_${String(pageWaitCancelSequence)}`;
};

const PAGE_NAVIGATION_ERROR_PATTERN =
  /execution context was destroyed|cannot find (?:default )?execution context|cannot find context with specified id|inspected target navigated|navigated or closed|frame was removed/iu;

const isNavigationEvaluateError = (error: unknown): boolean =>
  PAGE_NAVIGATION_ERROR_PATTERN.test(error instanceof Error ? error.message : String(error));

/**
 * The fallback in-page predicate for a normalized needle, used only when the
 * page returns a non-boolean result for the asynchronous wait. Evaluating it
 * in the page returns only a boolean over CDP instead of the whole page text.
 */
const pageTextPredicateExpression = (normalizedNeedle: string): string =>
  `(() => {
    const text = (document.body && document.body.innerText) || (document.body && document.body.textContent) || "";
    const normalized = text.replace(/\\s+/gu, " ").trim().toLowerCase();
    return normalized.includes(${JSON.stringify(normalizedNeedle)});
  })()`;

/**
 * One awaited in-page evaluation that resolves when the normalized needle
 * appears (or disappears when inverted) or the deadline passes. It observes
 * document subtree mutations, coalesces and throttles mutation-driven checks,
 * and also samples on the polling cadence because CSSOM, stylesheet, media
 * query and animation changes can alter `innerText` without DOM mutations. The
 * last normalized text is cached until the wait deadline or an observed
 * mutation; oversized text is normalized without caching. The expression
 * registers a cancellation hook so a host-side timeout can abort a page whose
 * clock or timers are faked and disconnect its observer.
 */
const pageTextWaitExpression = (options: {
  readonly cancelKey: string;
  readonly inverted: boolean;
  readonly mutationThrottleMs: number;
  readonly needle: string;
  readonly pollIntervalMs: number;
  readonly timeoutMs: number;
}): string =>
  `(() => new Promise((resolve) => {
    const needle = ${JSON.stringify(options.needle)};
    const inverted = ${JSON.stringify(options.inverted)};
    const pollIntervalMs = ${JSON.stringify(options.pollIntervalMs)};
    const mutationThrottleMs = ${JSON.stringify(options.mutationThrottleMs)};
    const timeoutMs = ${JSON.stringify(options.timeoutMs)};
    const cancelKey = ${JSON.stringify(options.cancelKey)};
    const maxCachedLength = ${JSON.stringify(MAX_CACHED_PAGE_TEXT_LENGTH)};
    const start = Date.now();
    const deadline = start + timeoutMs;
    const initialDocument = document;
    let cachedDocument;
    let cachedBody;
    let cachedText;
    let cachedNormalized;
    let cachedAt;
    let observer;
    let pollTimer;
    let mutationTimer;
    let checkQueued = false;
    let finished = false;
    let lastCheckAt = start;
    let cancel;

    const invalidateCache = () => {
      cachedDocument = undefined;
      cachedBody = undefined;
      cachedText = undefined;
      cachedNormalized = undefined;
      cachedAt = undefined;
    };

    const cleanup = () => {
      invalidateCache();
      if (observer !== undefined) {
        observer.disconnect();
        observer = undefined;
      }
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer);
        pollTimer = undefined;
      }
      if (mutationTimer !== undefined) {
        clearTimeout(mutationTimer);
        mutationTimer = undefined;
      }
      try {
        if (globalThis[cancelKey] === cancel) {
          delete globalThis[cancelKey];
        }
      } catch {}
    };

    const finish = (matched) => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve(matched);
    };

    cancel = () => {
      finish(false);
    };

    const readNormalized = (body, text) => {
      const now = Date.now();
      if (
        cachedAt !== undefined &&
        now <= deadline &&
        document === cachedDocument &&
        body === cachedBody &&
        text === cachedText
      ) {
        return cachedNormalized;
      }
      const normalized = text.replace(/\\s+/gu, " ").trim().toLowerCase();
      if (text.length <= maxCachedLength) {
        cachedDocument = document;
        cachedBody = body;
        cachedText = text;
        cachedNormalized = normalized;
        cachedAt = now;
      } else {
        invalidateCache();
      }
      return normalized;
    };

    const check = () => {
      if (finished) return;
      lastCheckAt = Date.now();
      if (mutationTimer !== undefined) {
        clearTimeout(mutationTimer);
        mutationTimer = undefined;
      }
      const body = document && document.body;
      const text = (body && body.innerText) || (body && body.textContent) || "";
      const normalized = readNormalized(body, text);
      const matched = normalized.includes(needle);
      if (inverted ? !matched : matched) {
        finish(true);
        return;
      }
      if (Date.now() >= deadline) {
        finish(false);
      }
    };

    const requestCheck = () => {
      if (finished || checkQueued) return;
      checkQueued = true;
      Promise.resolve().then(() => {
        checkQueued = false;
        if (!finished) check();
      });
    };

    const scheduleMutationCheck = () => {
      if (finished || mutationTimer !== undefined) return;
      const elapsed = Date.now() - lastCheckAt;
      if (elapsed >= mutationThrottleMs) {
        requestCheck();
        return;
      }
      const delay = Math.max(1, Math.min(mutationThrottleMs, mutationThrottleMs - elapsed));
      let scheduled;
      try {
        scheduled = setTimeout(() => {
          mutationTimer = undefined;
          if (!finished) requestCheck();
        }, delay);
      } catch {
        scheduled = undefined;
      }
      if (typeof scheduled === "number" ? !(scheduled > 0) : !scheduled) {
        mutationTimer = undefined;
        requestCheck();
        return;
      }
      mutationTimer = scheduled;
    };

    const schedulePoll = () => {
      if (finished) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      const delay = Math.max(1, Math.min(pollIntervalMs, remaining));
      pollTimer = setTimeout(() => {
        pollTimer = undefined;
        if (finished) return;
        requestCheck();
        schedulePoll();
      }, delay);
    };

    try {
      globalThis[cancelKey] = cancel;
    } catch {}

    try {
      check();
      if (finished) return;
      if (typeof MutationObserver !== "undefined") {
        observer = new MutationObserver(() => {
          invalidateCache();
          scheduleMutationCheck();
        });
        observer.observe(initialDocument, {
          attributes: true,
          characterData: true,
          childList: true,
          subtree: true,
        });
      }
      schedulePoll();
    } catch (error) {
      cleanup();
      throw error;
    }
  }))()`;

const filenameNote = (filename: string | undefined): string =>
  filename === undefined ? '' : `\n\n${describeUnsupportedFilename(filename)}`;

/**
 * Poll `condition` until it is true or the deadline passes. Returns the elapsed
 * milliseconds when the condition held, undefined on timeout.
 */
const waitForCondition = async (
  deps: BrowserReadActionDeps,
  condition: () => Promise<boolean>,
  timeoutMs: number
): Promise<number | undefined> => {
  const now = getNow(deps);
  const pause = getPause(deps);
  const pollInterval = deps.pollIntervalMs ?? BROWSER_TOOL_WAIT_POLL_INTERVAL_MS;
  const start = now();

  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- polling a page condition is inherently sequential
    if (await condition()) {
      return now() - start;
    }

    const elapsed = now() - start;

    if (elapsed >= timeoutMs) {
      return undefined;
    }

    // eslint-disable-next-line no-await-in-loop -- polling a page condition is inherently sequential
    await pause(Math.max(1, Math.min(pollInterval, timeoutMs - elapsed)));
  }
};

/**
 * Ask the page to abort an in-flight wait and disconnect its observer. This is
 * best effort and bounded: a frozen page must not keep the tool call waiting.
 */
const cancelPageWait = async (
  session: BrowserToolPageSession,
  cancelKey: string
): Promise<void> => {
  const expression = `(() => {
    const cancel = globalThis[${JSON.stringify(cancelKey)}];
    if (typeof cancel === "function") cancel();
    return true;
  })()`;
  const cleanup = (async (): Promise<void> => {
    try {
      await session.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        timeout: PAGE_WAIT_CLEANUP_TIMEOUT_MS,
      });
    } catch {
      // A navigation or detach may remove the context before cleanup runs.
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  // eslint-disable-next-line promise/avoid-new -- a plain timer has no promise-returning primitive to defer to
  const timedOut = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      resolve();
    }, PAGE_WAIT_CLEANUP_TIMEOUT_MS);
  });

  try {
    await Promise.race([cleanup, timedOut]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

type PageTextWaitOutcome =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'value'; readonly value: boolean | undefined };

/**
 * Run one page evaluation bounded by both a host watchdog (so a frozen page
 * cannot hold the tool call past its deadline) and a CDP `timeout` (so a
 * frozen renderer is detached). A late rejection after the watchdog wins is
 * observed by `Promise.race`'s attached rejection handler.
 */
const runPageEvaluationBounded = async (
  session: BrowserToolPageSession,
  expression: string,
  remainingMs: number
): Promise<PageTextWaitOutcome> => {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  // eslint-disable-next-line promise/avoid-new -- a plain timer has no promise-returning primitive to defer to
  const hostTimeout = new Promise<{ readonly kind: 'timeout' }>(resolve => {
    timer = setTimeout(() => {
      resolve({ kind: 'timeout' });
    }, remainingMs + PAGE_WAIT_HOST_TIMEOUT_GRACE_MS);
  });
  const cdpTimeoutMs =
    remainingMs + PAGE_WAIT_HOST_TIMEOUT_GRACE_MS + PAGE_WAIT_CDP_TIMEOUT_GRACE_MS;
  const pendingRead = (async (): Promise<PageTextWaitOutcome> => {
    const value = await readPageBoolean(session, expression, { timeoutMs: cdpTimeoutMs });

    return { kind: 'value', value };
  })();

  try {
    return await Promise.race([pendingRead, hostTimeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

/**
 * One host-bounded attempt of the in-page wait. The page's own deadline is
 * backed up by a host watchdog (the page may fake or freeze `Date.now` and
 * `setTimeout`) and by a CDP `timeout` bound. A watchdog timeout cancels the
 * in-page wait so its observer and timers are released.
 */
const runPageTextWaitOnce = async (options: {
  readonly cancelKey: string;
  readonly expression: string;
  readonly remainingMs: number;
  readonly session: BrowserToolPageSession;
}): Promise<PageTextWaitOutcome> => {
  const { cancelKey, expression, remainingMs, session } = options;
  const outcome = await runPageEvaluationBounded(session, expression, remainingMs);

  if (outcome.kind === 'timeout') {
    await cancelPageWait(session, cancelKey);
  }

  return outcome;
};

/**
 * Wait for normalized page text with one in-page evaluation in the normal
 * case. A navigation that destroys the execution context re-issues the wait in
 * the new document while the shared deadline remains. A non-boolean CDP result
 * keeps the historical host-polling fallback.
 */
const waitForPageText = async (
  deps: BrowserReadActionDeps,
  options: { readonly inverted: boolean; readonly needle: string; readonly timeoutMs: number }
): Promise<number | undefined> => {
  const now = getNow(deps);
  const pause = getPause(deps);
  const start = now();
  const deadline = start + options.timeoutMs;
  const pollInterval = deps.pollIntervalMs ?? BROWSER_TOOL_WAIT_POLL_INTERVAL_MS;
  const mutationThrottleMs = Math.max(
    1,
    Math.min(pollInterval, BROWSER_TOOL_WAIT_POLL_INTERVAL_MS)
  );
  const { inverted, needle } = options;
  let outcome: PageTextWaitOutcome | undefined = undefined;

  while (outcome === undefined) {
    const remaining = deadline - now();

    if (remaining <= 0) {
      return undefined;
    }

    const cancelKey = nextPageWaitCancelKey();
    const expression = pageTextWaitExpression({
      cancelKey,
      inverted,
      mutationThrottleMs,
      needle,
      pollIntervalMs: pollInterval,
      timeoutMs: remaining,
    });

    try {
      // eslint-disable-next-line no-await-in-loop -- sequential page attempts share one deadline
      outcome = await runPageTextWaitOnce({
        cancelKey,
        expression,
        remainingMs: remaining,
        session: deps.session,
      });
    } catch (error) {
      if (!isNavigationEvaluateError(error)) {
        throw error;
      }

      const waitFor = deadline - now();

      if (waitFor <= 0) {
        return undefined;
      }

      // eslint-disable-next-line no-await-in-loop -- poll after a navigation before reinjecting the wait
      await pause(Math.max(1, Math.min(pollInterval, waitFor)));
    }
  }

  if (outcome.kind === 'timeout') {
    return undefined;
  }

  if (outcome.value !== undefined) {
    return outcome.value ? now() - start : undefined;
  }

  const fallbackRemaining = deadline - now();

  if (fallbackRemaining <= 0) {
    return undefined;
  }

  const fallbackElapsed = await waitForCondition(
    deps,
    async () => {
      const remaining = deadline - now();

      if (remaining <= 0) {
        return false;
      }

      const predicateExpression = pageTextPredicateExpression(needle);
      const readFallbackOutcome = async (): Promise<PageTextWaitOutcome | undefined> => {
        try {
          return await runPageEvaluationBounded(deps.session, predicateExpression, remaining);
        } catch (error) {
          if (isNavigationEvaluateError(error)) {
            return undefined;
          }

          throw error;
        }
      };
      const fallbackOutcome = await readFallbackOutcome();

      if (fallbackOutcome === undefined || fallbackOutcome.kind !== 'value') {
        return false;
      }

      const hasText = fallbackOutcome.value ?? needle.length === 0;

      return inverted ? !hasText : hasText;
    },
    fallbackRemaining
  );

  return fallbackElapsed === undefined ? undefined : now() - start;
};

/**
 * CDP `Runtime.consoleAPICalled` types and `Log.entryAdded` levels mapped onto
 * the four Playwright MCP levels. `console.log()` arrives as type `log`, so it
 * ranks as `info` (the default filter must show it); only `debug`/`verbose`
 * stay at the bottom rank.
 */
const normalizeConsoleLevel = (raw: string): ConsoleLevel => {
  const lower = raw.toLowerCase();

  if (lower === 'error') {
    return 'error';
  }

  if (lower === 'warning' || lower === 'warn') {
    return 'warning';
  }

  if (lower === 'info' || lower === 'log') {
    return 'info';
  }

  return 'debug';
};

/**
 * Console messages buffered since the last top-level navigation, filtered by
 * severity. The session clears its buffer when the document is replaced, so
 * no in-page timing value is needed to scope messages to the current document.
 */
const filterConsoleMessages = (
  messages: readonly BrowserConsoleMessage[],
  options: {
    readonly level: ConsoleLevel;
  }
): BrowserConsoleMessage[] => {
  const minimumRank = CONSOLE_LEVEL_RANK[options.level];

  return messages.filter(
    message => CONSOLE_LEVEL_RANK[normalizeConsoleLevel(message.level)] >= minimumRank
  );
};

const formatConsoleMessage = (message: BrowserConsoleMessage): string => {
  const level = normalizeConsoleLevel(message.level);
  const url = message.url === undefined ? '' : ` (${redactSensitiveUrl(message.url)})`;

  return `[${level}] ${message.text}${url}`;
};

const isStaticRequest = (request: BrowserNetworkRequest): boolean =>
  request.resourceType !== undefined && STATIC_RESOURCE_TYPES.has(request.resourceType);

const isSuccessfulStatus = (status: number | undefined): boolean =>
  status !== undefined && status >= 200 && status < 400;

/**
 * The status rendered in the numbered request list: an empty string while the
 * request is still pending, ` failed: ...` when it failed, otherwise the
 * status code and reason phrase.
 */
const formatLoadStatus = (request: BrowserNetworkRequest): string => {
  if (request.failure !== undefined) {
    return ` failed: ${request.failure}`;
  }

  if (request.status === undefined) {
    return '';
  }

  return ` ${String(request.status)}${request.statusText === undefined ? '' : ` ${request.statusText}`}`;
};

/** The same status for one request's detail view, where "pending" is spelled out. */
const formatDetailStatus = (request: BrowserNetworkRequest): string => {
  if (request.failure !== undefined) {
    return `failed: ${request.failure}`;
  }

  if (request.status === undefined) {
    return '(pending)';
  }

  return `${String(request.status)}${request.statusText === undefined ? '' : ` ${request.statusText}`}`;
};

const formatNetworkRequestLine = (request: BrowserNetworkRequest, position: number): string => {
  const method = request.method ?? 'GET';
  const type = request.resourceType === undefined ? '' : ` [${request.resourceType}]`;
  const status = formatLoadStatus(request);
  const mime = request.mimeType === undefined ? '' : ` (${request.mimeType})`;

  return `${String(position)}. ${method} ${redactSensitiveUrl(request.url)}${type}${status}${mime}`;
};

const formatHeaders = (headers: Readonly<Record<string, string>> | undefined): string => {
  const redacted = redactSensitiveHeaders(headers);

  if (redacted === undefined) {
    return '(none)';
  }

  const entries = Object.entries(redacted);

  return entries.length === 0
    ? '(none)'
    : entries.map(([name, value]) => `  ${name}: ${value}`).join('\n');
};

const positionOf = (
  request: BrowserNetworkRequest,
  requests: readonly BrowserNetworkRequest[]
): number => {
  const index = requests.findIndex(candidate => candidate.requestId === request.requestId);

  return index === -1 ? 0 : index + 1;
};

// eslint-disable-next-line max-params -- the four positional values keep every call site's intent obvious
const requestPartText = async (
  session: BrowserToolPageSession,
  request: BrowserNetworkRequest,
  part: (typeof ALL_NETWORK_REQUEST_PARTS)[number],
  position: number
): Promise<string> => {
  if (part === 'request-headers') {
    return formatHeaders(request.requestHeaders);
  }

  if (part === 'request-body') {
    if (request.postData === undefined || request.postData === '') {
      return '(none)';
    }

    return redactSensitiveBody(request.postData) ?? request.postData;
  }

  if (part === 'response-headers') {
    return formatHeaders(request.responseHeaders);
  }

  const parsed = responseBodySchema.safeParse(
    await session.send('Network.getResponseBody', { requestId: request.requestId })
  );
  const body = parsed.success ? parsed.data.body : undefined;

  if (body === undefined) {
    throw new Error(`The response body for request #${String(position)} is not available.`);
  }

  const text = renderResponseBody(body, parsed.success && parsed.data.base64Encoded === true);

  return text.length > MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH
    ? `${text.slice(0, MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH)}... (body truncated)`
    : text;
};

const formatRequestDetails = (request: BrowserNetworkRequest, position: number): string => {
  const status = formatDetailStatus(request);

  return [
    `Request #${String(position)}: ${request.method ?? 'GET'} ${redactSensitiveUrl(request.url)}`,
    `Status: ${status}`,
    `Resource type: ${request.resourceType ?? '(unknown)'}`,
    `MIME type: ${request.mimeType ?? '(unknown)'}`,
    'Request headers:',
    formatHeaders(request.requestHeaders),
    'Response headers:',
    formatHeaders(request.responseHeaders),
    `Request body: ${request.postData === undefined || request.postData === '' ? '(none)' : "(use part: 'request-body')"}`,
  ].join('\n');
};

const findableLineText = (line: BrowserAriaSnapshotLine): string => {
  if (line.textLeaf === true) {
    return line.name;
  }

  return line.name === '' ? line.role : `${line.role} ${line.name}`;
};

/**
 * Accepts a plain pattern or Playwright's `/pattern/flags` form. A plain text
 * search is case-insensitive; a regex keeps its own flags (upstream semantics).
 */
const compileFindPattern = (query: string): SearchPattern => {
  const slashWrapped = /^\/(.*)\/([dgimsuvy]*)$/su.exec(query);

  return slashWrapped === null
    ? compileSearchPattern(query, 'u')
    : compileSearchPattern(slashWrapped[1] ?? '', slashWrapped[2] ?? '');
};

const literalPattern = (query: string): SearchPattern => {
  const pattern = new RegExp(query.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), 'iu');

  return { ok: true, test: text => pattern.test(text) };
};

const collectAncestors = (
  lines: readonly BrowserAriaSnapshotLine[],
  index: number
): BrowserAriaSnapshotLine[] => {
  const ancestors: BrowserAriaSnapshotLine[] = [];
  const match = lines[index];

  if (match === undefined) {
    return ancestors;
  }

  let { depth } = match;

  for (let cursor = index - 1; cursor >= 0 && depth > 0; cursor--) {
    const line = lines[cursor];

    if (line !== undefined) {
      const { depth: lineDepth } = line;

      if (lineDepth < depth) {
        ancestors.unshift(line);
        depth = lineDepth;
      }
    }
  }

  return ancestors;
};

const describeFindLine = (line: BrowserAriaSnapshotLine): string => {
  if (line.textLeaf === true) {
    return `text '${line.name}'`;
  }

  return line.name === '' ? line.role : `${line.role} '${line.name}'`;
};

const renderFindSnippet = (lines: readonly BrowserAriaSnapshotLine[], index: number): string => {
  const match = lines[index];

  if (match === undefined) {
    return '';
  }

  const ancestors = collectAncestors(lines, index);
  const following = lines.slice(index + 1, index + 1 + MAX_BROWSER_TOOL_FIND_CONTEXT_LINES);
  const path = [...ancestors, match].map(line => describeFindLine(line)).join(' > ');

  return `Path: ${path}\n${[...ancestors, match, ...following]
    .map(line => renderBrowserAriaSnapshotLine(line))
    .join('\n')}`;
};

const frameReaderFor = (deps: BrowserReadActionDeps): (() => Promise<AgentFrameInventory>) =>
  deps.readFrames ?? createAgentFrameReader(deps.session);

/**
 * The frame a `browser_snapshot` target addresses, when the target is an
 * iframe element. `DOM.describeNode` puts that element in its parent's
 * document, so the hosted frame comes from `DOM.getFrameOwner`. Any other
 * target (or one that no longer resolves) keeps the whole-page snapshot.
 */
const snapshotRootFrameId = async (
  deps: BrowserReadActionDeps,
  target: string,
  readFrames: () => Promise<AgentFrameInventory>
): Promise<string | undefined> => {
  try {
    const backendNodeId = await resolveTargetBackendNodeId(deps.session, target);
    const { frames } = await readFrames();
    const frame = await frameWithOwnerNode(deps.session, frames, backendNodeId);

    return frame?.id;
  } catch {
    return undefined;
  }
};

/**
 * `mergeRefs` keeps the refs earlier snapshots registered: a find reads the same
 * tree, and like Playwright MCP a ref stays valid until the next snapshot.
 */
const captureScopedSnapshot = async (
  deps: BrowserReadActionDeps,
  options: BrowserSnapshotCaptureOptions,
  mergeRefs = false
): Promise<BrowserAriaSnapshotCapture> => {
  if (deps.agentScope === undefined) {
    return captureBrowserAriaSnapshot(deps.session, options, { mergeRefs });
  }

  const target = options.target ?? '';
  const readFrames = frameReaderFor(deps);
  // A granted iframe is read through its own frame document; an untargeted call keeps the whole tab.
  const rootFrameId =
    target === '' ? undefined : await snapshotRootFrameId(deps, target, readFrames);

  return captureAgentSnapshotView(deps.session, deps.agentScope, {
    ...(options.depth === undefined ? {} : { depth: options.depth }),
    ...(options.maxLines === undefined ? {} : { maxLines: options.maxLines }),
    mergeRefs: mergeRefs || target !== '',
    ...(rootFrameId === undefined ? {} : { rootFrameId }),
    readFrames,
  });
};

/**
 * The frames whose buffered console and network entries an agent may read: the
 * ones readable both when the call started and now. A frame can navigate in
 * between, and its entries belong to either document. Callers copy the buffer
 * before this read, so no entry is newer than the frames it checks, and drop
 * what left the buffer during it: a frame that went to another origin and back
 * looks unchanged here, but the session dropped its entries on each move.
 */
const allowedAgentFramesFor = async (
  deps: BrowserReadActionDeps
): Promise<readonly BrowserAgentFrame[] | undefined> => {
  if (deps.agentScope === undefined) {
    return undefined;
  }

  const { readableOrigins } = deps.agentScope;
  const [started, current] = await Promise.all([
    frameReaderFor(deps)(),
    readAgentFrames(deps.session),
  ]);
  const startedIds = new Set(
    readableFramesOf(started.frames, readableOrigins).map(frame => frame.id)
  );

  return readableFramesOf(current.frames, readableOrigins).filter(frame =>
    startedIds.has(frame.id)
  );
};

/** The requests since load this caller may read, in the order their printed numbers count. */
const readableRequestsSinceLoad = async (
  deps: BrowserReadActionDeps
): Promise<readonly BrowserNetworkRequest[]> => {
  const captured = deps.session.networkRequestsSinceLoad();
  const allowedFrames = await allowedAgentFramesFor(deps);

  if (allowedFrames === undefined) {
    return captured;
  }

  const buffered = new Set(
    deps.session.networkRequestsSinceLoad().map(request => request.requestId)
  );

  return filterAgentNetworkRequests(
    captured.filter(request => buffered.has(request.requestId)),
    allowedFrames
  );
};

/** The captured region of an element screenshot, in CSS pixels in page coordinates. */
interface ScreenshotClip {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

/**
 * Shifts document-space boxes into another image origin (a viewport capture
 * starts at the scroll position). Nothing is dropped: the painter clamps boxes
 * that fall outside the image.
 */
const translateBoxes = (
  boxes: readonly ScreenshotBox[],
  deltaX: number,
  deltaY: number
): readonly ScreenshotBox[] =>
  boxes.map(box => ({ ...box, left: box.left + deltaX, top: box.top + deltaY }));

/**
 * Moves page-space mask boxes into an element capture, whose pixel (0,0) is the
 * clip's top-left. A box outside the clip is dropped: it paints no pixel of this
 * image, and withholding it is what the clip already does.
 */
const translateBoxesIntoClip = (
  boxes: readonly ScreenshotBox[],
  clip: ScreenshotClip
): readonly ScreenshotBox[] =>
  boxes.flatMap(box => {
    const left = Math.max(box.left, clip.left);
    const top = Math.max(box.top, clip.top);
    const right = Math.min(box.left + box.width, clip.left + clip.width);
    const bottom = Math.min(box.top + box.height, clip.top + clip.height);

    return right <= left || bottom <= top
      ? []
      : [
          {
            height: bottom - top,
            left: left - clip.left,
            top: top - clip.top,
            width: right - left,
          },
        ];
  });

/** A scroll position of zero, for a caller whose layout metrics could not be read. */
// eslint-disable-next-line id-length -- the geometry's scroll fields are named x and y
const NO_SCROLL = { x: 0, y: 0 } as const;

/** The masker re-encodes every masked image as PNG, so a masked capture reports that type. */
const MASKED_SCREENSHOT_MEDIA_TYPE = 'image/png';
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

interface AgentMaskBoxes {
  readonly boxes: readonly ScreenshotBox[];
}

const FRAME_LIST_UNREADABLE_ERROR =
  'The tab’s frames could not be read, so no screenshot was returned. Try again once the page has loaded.';
const MAIN_FRAME_UNREADABLE_ERROR =
  'The tab’s page is not one this agent may read, so no screenshot was returned.';
const MAIN_FRAME_CHANGED_ERROR =
  'The tab’s page changed while the screenshot was being captured, so no screenshot was returned. Try again once the page has loaded.';

interface MaskProbeOptions {
  /** Whether the image includes the tab’s own document, which no withheld-frame box covers. */
  readonly requireReadableMainFrame: boolean;
}

/**
 * The boxes to mask for one frame inventory: the withheld frames and the
 * readable frames' sensitive fields. The boxes are viewport-relative
 * (`DOM.getBoxModel` quads); the capture translates them into its coordinate
 * space once its geometry is known.
 */
const maskBoxesForInventory = async (
  deps: BrowserReadActionDeps,
  inventory: AgentFrameInventory,
  options: MaskProbeOptions
): Promise<AgentMaskBoxes | { readonly error: string }> => {
  if (deps.agentScope === undefined) {
    return { boxes: [] };
  }

  if (!inventory.complete) {
    // An unread frame list cannot be masked: blacking out nothing would ship the very pixels scoping exists to hide.
    return { error: FRAME_LIST_UNREADABLE_ERROR };
  }

  const { frames } = inventory;

  if (options.requireReadableMainFrame) {
    const main = mainFrameOf(frames);

    if (
      main === undefined ||
      !deps.agentScope.readableOrigins.some(pattern => originPatternMatches(pattern, main.origin))
    ) {
      return { error: MAIN_FRAME_UNREADABLE_ERROR };
    }
  }

  const withheld = withheldFramesOf(frames, deps.agentScope.readableOrigins);
  const [maskedRegions, fields] = await Promise.all([
    readWithheldFrameBoxes(deps.session, frames, withheld, {
      childSessions: inventory.childSessions,
    }),
    readSensitiveFieldBoxes(deps.session, frames, deps.agentScope.readableOrigins, {
      childSessions: inventory.childSessions,
    }),
  ]);

  if ('error' in maskedRegions) {
    return { error: maskedRegions.error };
  }

  if ('error' in fields) {
    return { error: fields.error };
  }

  return { boxes: [...maskedRegions.boxes, ...fields.boxes] };
};

interface AgentMaskProbe {
  readonly inventory: AgentFrameInventory;
  readonly probes: AgentMaskBoxes | { readonly error: string };
}

const readAgentMaskProbe = async (
  deps: BrowserReadActionDeps,
  options: MaskProbeOptions
): Promise<AgentMaskProbe> => {
  const inventory = await readAgentFrames(deps.session);

  return { inventory, probes: await maskBoxesForInventory(deps, inventory, options) };
};

/** Keeps each distinct mask region once when the pre- and post-capture probes overlap. */
const mergeMaskBoxes = (
  first: readonly ScreenshotBox[],
  second: readonly ScreenshotBox[]
): readonly ScreenshotBox[] => {
  if (first.length === 0) {
    return second;
  }

  if (second.length === 0) {
    return first;
  }

  const keyOf = (box: ScreenshotBox): string =>
    `${String(box.left)},${String(box.top)},${String(box.width)},${String(box.height)}`;
  const seen = new Set(first.map(box => keyOf(box)));
  const merged = [...first];

  for (const box of second) {
    const key = keyOf(box);

    if (!seen.has(key)) {
      seen.add(key);
      merged.push(box);
    }
  }

  return merged;
};

const maskAgentScreenshot = async (
  deps: BrowserReadActionDeps,
  input: {
    readonly clip?: ScreenshotClip | undefined;
    /** The clip's render scale: 1 for a CSS-pixel capture, the device pixel ratio for a device one. */
    readonly clipScale?: number | undefined;
    /** Whether the caller asked for a CSS-pixel viewport capture, whose mask needs a proven scale. */
    readonly cssCapture?: boolean | undefined;
    readonly dataUrl: string;
    readonly fullPage: boolean;
    /** Geometry the caller already read for the capture (a device-scale clip), so the mask does not ask again. */
    readonly geometry?: AgentScreenshotGeometry | undefined;
    /** The image's pixels per CSS pixel: 1 for a css-scale capture, the tab's ratio for a device-pixel one. */
    readonly imageScale?: number | undefined;
    readonly mediaType: string;
    readonly probes: AgentMaskBoxes | { readonly error: string };
  }
): Promise<
  { readonly dataUrl: string; readonly mediaType: string } | { readonly error: string }
> => {
  if (deps.agentScope === undefined) {
    return { dataUrl: input.dataUrl, mediaType: input.mediaType };
  }

  if ('error' in input.probes) {
    return { error: input.probes.error };
  }

  const geometry = input.geometry ?? (await readAgentScreenshotGeometry(deps.session));
  // The probes are viewport-relative; a full-page image and an element clip are document-space.
  let boxes: readonly ScreenshotBox[] = input.probes.boxes;

  if (input.clip !== undefined) {
    boxes = translateBoxesIntoClip(
      translateBoxes(input.probes.boxes, geometry.scroll.x, geometry.scroll.y),
      input.clip
    );
  } else if (input.fullPage) {
    boxes = translateBoxes(input.probes.boxes, geometry.scroll.x, geometry.scroll.y);
  }

  if (boxes.length === 0) {
    return { dataUrl: input.dataUrl, mediaType: input.mediaType };
  }

  // Nothing proves the image's pixels per CSS pixel: the CSS viewport was not read, so the capture is the tab's
  // Own pixels, and no ratio was given. Masking at a guessed 1x would leave the withheld pixels visible.
  if (input.cssCapture === true && input.imageScale === undefined) {
    return {
      error:
        'The page’s viewport could not be measured, so no masked screenshot was returned. Try again once the page has loaded.',
    };
  }

  const mask = deps.maskScreenshot ?? maskScreenshotDataUrl;
  const masked = await mask({
    boxes,
    dataUrl: input.dataUrl,
    mediaType: input.mediaType,
    // An element capture is clipped at its own scale; a viewport capture is the image's own pixels per CSS pixel,
    // Which a css-scale capture renders at 1 however high the tab's ratio is.
    scale: input.clip === undefined ? (input.imageScale ?? geometry.scale) : (input.clipScale ?? 1),
  });

  // The masker always re-encodes as PNG, whatever the capture's media type was.
  return masked.ok
    ? { dataUrl: masked.dataUrl, mediaType: MASKED_SCREENSHOT_MEDIA_TYPE }
    : { error: masked.error };
};

const browserSnapshotHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserSnapshotArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_snapshot', parsed.error);
  }

  const capture = await captureScopedSnapshot(deps, parsed.data);

  return done(boundBrowserToolText(`${capture.text}${filenameNote(parsed.data.filename)}`));
};

const browserFindHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserFindArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_find', parsed.error);
  }

  const { regex, text } = parsed.data;

  if (text === undefined && regex === undefined) {
    return fail('Invalid arguments for browser_find: provide either text or regex.');
  }

  if (text !== undefined && regex !== undefined) {
    return fail('Invalid arguments for browser_find: provide either text or regex, not both.');
  }

  const pattern = regex === undefined ? literalPattern(text ?? '') : compileFindPattern(regex);

  if (!pattern.ok) {
    return fail(
      `Invalid arguments for browser_find: "${regex ?? ''}" ${
        pattern.unsafe ? UNSAFE_PATTERN_PROBLEM : 'is not a valid regular expression.'
      }`
    );
  }

  // A search reads far more of the tree than one snapshot prints: a match past those lines still needs its ref, and its refs merge into the registry whatever the target.
  const capture = await captureScopedSnapshot(
    deps,
    { maxLines: MAX_BROWSER_TOOL_FIND_LINES },
    true
  );
  const matches: number[] = [];

  for (const [index, line] of capture.lines.entries()) {
    if (pattern.test(findableLineText(line))) {
      matches.push(index);
    }

    if (matches.length >= MAX_BROWSER_TOOL_FIND_MATCHES) {
      break;
    }
  }

  const query = text ?? regex ?? '';
  const lastSearched = capture.lines.at(-1);
  // A search that hit its line bound must not read as a page without the text: say where it stopped.
  const stoppedAt =
    capture.truncated && lastSearched !== undefined ? describeFindLine(lastSearched) : undefined;
  // Nor may text the snapshot had to leave out.
  const uncheckedNote =
    capture.uncheckedTextNote === undefined ? '' : `\n${capture.uncheckedTextNote}`;

  if (matches.length === 0) {
    return done(
      stoppedAt === undefined
        ? `No matches for "${query}" in the current page snapshot.${uncheckedNote}`
        : `No match for "${query}" in the first ${String(capture.lines.length)} lines of the page snapshot. The search stopped there, after ${stoppedAt}; the rest of the page was not searched.${uncheckedNote}`
    );
  }

  const sections = matches.map(index => renderFindSnippet(capture.lines, index));
  const stoppedNote =
    stoppedAt === undefined || matches.length >= MAX_BROWSER_TOOL_FIND_MATCHES
      ? ''
      : ` The search stopped after ${String(capture.lines.length)} lines, at ${stoppedAt}; the rest of the page was not searched.`;

  return done(
    boundBrowserToolText(
      `Found ${String(matches.length)} match(es) for "${query}".${stoppedNote}${uncheckedNote}\n\n${sections.join('\n\n')}`
    )
  );
};

const readElementClip = async (
  session: BrowserToolPageSession,
  target: string,
  options: { readonly failClosedOnGeometryError: boolean }
): Promise<{
  readonly clip: z.infer<typeof elementClipSchema>;
  /** The geometry the clip was measured against, reused for its device-pixel scale and the mask. */
  readonly geometry: AgentScreenshotGeometry;
}> => {
  const resolved = await session.resolveTarget(target);

  if (resolved?.kind === 'ambiguous') {
    throw new Error(ambiguousSelectorError(resolved.matches));
  }

  if (resolved === undefined) {
    throw new Error(
      `No element matched target "${target}". Take a fresh snapshot and use a ref from it.`
    );
  }

  const command =
    resolved.kind === 'ref'
      ? { backendNodeId: resolved.backendNodeId }
      : { nodeId: resolved.nodeId };
  // The box model and layout metrics are independent CDP reads; settling both keeps the box model's
  // Rejection and missing-layout-box error ahead of the geometry error, without unhandled rejections.
  const [boxModel, geometryResult] = await Promise.all([
    session.send('DOM.getBoxModel', command).then(
      result => ({ ok: true as const, result }),
      (error: unknown) => ({ error, ok: false as const })
    ),
    readAgentScreenshotGeometry(session).then(
      geometry => ({ geometry, ok: true as const }),
      (error: unknown) => ({ error, ok: false as const })
    ),
  ]);

  if (!boxModel.ok) {
    throw boxModel.error;
  }

  const parsed = boxModelSchema.safeParse(boxModel.result);
  const model = parsed.success ? parsed.data.model : undefined;
  const content = model?.content;

  if (model === undefined || content === undefined || content.length < 2) {
    throw new Error(`Target "${target}" has no layout box to capture.`);
  }

  // A layout-metrics failure must not take element screenshots away from the panel and workflow callers; an agent caller fails closed instead of guessing.
  if (!geometryResult.ok && options.failClosedOnGeometryError) {
    throw geometryResult.error instanceof Error
      ? geometryResult.error
      : new Error(String(geometryResult.error));
  }

  const geometry = geometryResult.ok
    ? geometryResult.geometry
    : { scale: 1, scroll: NO_SCROLL, viewport: undefined };

  return {
    clip: elementClipSchema.parse({
      height: model.height ?? 0,
      width: model.width ?? 0,
      // `Page.captureScreenshot` clips are document-space; the box model's quads are viewport-space.
      // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
      x: (content[0] ?? 0) + geometry.scroll.x,
      // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
      y: (content[1] ?? 0) + geometry.scroll.y,
    }),
    geometry,
  };
};

const SCREENSHOT_MEDIA_TYPES = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
} satisfies Record<'jpeg' | 'png' | 'webp', string>;

const screenshotMediaType = (type: 'jpeg' | 'png' | 'webp'): string => SCREENSHOT_MEDIA_TYPES[type];

const inferScreenshotType = (
  type: 'jpeg' | 'png' | 'webp' | undefined,
  filename: string | undefined
): 'jpeg' | 'png' | 'webp' => {
  if (type !== undefined) {
    return type;
  }

  const extension = filename?.toLowerCase().split('.').pop();

  if (extension === 'jpg' || extension === 'jpeg') {
    return 'jpeg';
  }

  return extension === 'webp' ? 'webp' : 'png';
};

/** The longest side of a full-page image, in image pixels: the texture limit of a common graphics driver. */
const MAX_SCREENSHOT_SIDE = 16_384;
/** The most image pixels one full-page capture renders: 160 MB once decoded. */
const MAX_SCREENSHOT_PIXELS = 40_000_000;
/** The longest base64 image a capture passes on to be decoded. */
const MAX_SCREENSHOT_DATA_LENGTH = 64_000_000;
const contentSizeSchema = z.object({
  cssContentSize: z.object({ height: z.number().positive(), width: z.number().positive() }),
});

/**
 * The top part of the page a full-page capture is cut to, in CSS pixels, when
 * the whole page is too large to render; `undefined` for a page that fits. The
 * page chooses its own size, so an uncut capture could exhaust the browser: an
 * agent gets none of a page whose size cannot be read.
 */
const fullPageClip = async (
  { agentScope, session }: BrowserReadActionDeps,
  scale: number
): Promise<z.infer<typeof elementClipSchema> | undefined> => {
  const measured = contentSizeSchema.safeParse(
    await session.send('Page.getLayoutMetrics').catch(() => ({}))
  );

  if (!measured.success) {
    if (agentScope !== undefined) {
      throw new Error(
        'The size of the page could not be read, so no full-page screenshot was returned. Capture the viewport or one element instead.'
      );
    }

    return undefined;
  }

  const { height: pageHeight, width: pageWidth } = measured.data.cssContentSize;
  const maxSide = Math.floor(MAX_SCREENSHOT_SIDE / scale);
  const width = Math.min(pageWidth, maxSide);
  const height = Math.min(
    pageHeight,
    maxSide,
    Math.floor(MAX_SCREENSHOT_PIXELS / (width * scale * scale))
  );

  return width === pageWidth && height === pageHeight
    ? undefined
    : {
        height,
        width,
        // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
        x: 0,
        // eslint-disable-next-line id-length -- see above
        y: 0,
      };
};

interface ScreenshotPathCounters {
  forced: number;
  plain: number;
}

/** E2E builds expose which capture path ran so the background-tab spec can assert it directly. */
const recordScreenshotPath = (forced: boolean): void => {
  if (import.meta.env.MODE !== 'e2e') {
    return;
  }
  const counters: ScreenshotPathCounters = globalThis.__kiloE2eScreenshotPaths ?? {
    forced: 0,
    plain: 0,
  };
  if (forced) {
    counters.forced += 1;
  } else {
    counters.plain += 1;
  }
  globalThis.__kiloE2eScreenshotPaths = counters;
};

/**
 * One image of the tab's viewport, base64: fresh when the browser can make a
 * frame on request, which a background tab otherwise refuses for up to a
 * second. An element clip and a full-page capture keep the plain path — a
 * forced frame is the viewport.
 */
const readScreenshotData = async (
  deps: BrowserReadActionDeps,
  input: {
    readonly clip: z.infer<typeof elementClipSchema> | undefined;
    readonly clipScale: number;
    readonly fullPage: boolean;
    /** The measured geometry of the tab: the CSS viewport a css-scale image is cut from. */
    readonly geometry: AgentScreenshotGeometry | undefined;
    /** The part of an oversized page a full-page capture is cut to. */
    readonly pageClip: z.infer<typeof elementClipSchema> | undefined;
    readonly scale: 'css' | 'device';
    readonly type: 'jpeg' | 'png' | 'webp';
  }
): Promise<string | undefined> => {
  // A css-scale viewport image is the viewport's CSS size at device pixel ratio 2 as well: the frame is rendered at
  // That size, so the forced frame stays the fast path instead of falling back to a device-pixel capture.
  const cssSize =
    input.scale === 'css' && input.geometry?.viewport !== undefined
      ? input.geometry.viewport
      : undefined;

  // `Page.startScreencast` has only jpeg and png, so a webp request takes the plain capture, which honours the type.
  const fresh =
    input.clip === undefined && !input.fullPage && input.type !== 'webp'
      ? await deps.session.captureViewportImage(
          input.type,
          cssSize === undefined ? {} : { size: cssSize }
        )
      : undefined;

  recordScreenshotPath(fresh !== undefined);
  if (fresh !== undefined) {
    return fresh;
  }

  // A viewport capture is clipped to the viewport at the requested scale: `scale: 1` renders CSS pixels however
  // High the tab's ratio is, and the device scale renders the pixels the fast path would have returned.
  const viewportClip =
    input.clip === undefined && !input.fullPage && input.geometry?.viewport !== undefined
      ? {
          height: input.geometry.viewport.height,
          scale: input.scale === 'device' ? input.geometry.scale : 1,
          width: input.geometry.viewport.width,
          // CDP clips are document-space, so a scrolled page starts at its scroll position.
          // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
          x: input.geometry.scroll.x,
          // eslint-disable-next-line id-length -- see above
          y: input.geometry.scroll.y,
        }
      : undefined;
  const pageClip =
    input.pageClip === undefined
      ? viewportClip
      : { ...input.pageClip, scale: input.geometry?.scale ?? 1 };
  const clip = input.clip === undefined ? pageClip : { ...input.clip, scale: input.clipScale };
  const parsed = screenshotDataSchema.safeParse(
    await deps.session.send('Page.captureScreenshot', {
      format: input.type,
      // The surface is the tab's own compositor output; a viewport capture never extends past it.
      fromSurface: true,
      ...(clip === undefined ? {} : { clip }),
      ...(input.fullPage ? { captureBeyondViewport: true } : {}),
    })
  );

  return parsed.success ? parsed.data.data : undefined;
};

const browserTakeScreenshotHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserTakeScreenshotArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_take_screenshot', parsed.error);
  }

  const { filename, fullPage, scale, target } = parsed.data;
  const type = inferScreenshotType(parsed.data.type, filename);
  const requireReadableMainFrame = target === undefined || target === '';

  if (fullPage === true && target !== undefined && target !== '') {
    return fail(
      'Invalid arguments for browser_take_screenshot: fullPage and target cannot be combined; capture either the full page or one element.'
    );
  }

  const probeMaskBoxes = async (): Promise<
    | { readonly ok: true; readonly probe: AgentMaskProbe }
    | { readonly error: unknown; readonly ok: false }
  > => {
    try {
      return {
        ok: true,
        probe: await readAgentMaskProbe(deps, { requireReadableMainFrame }),
      };
    } catch (error: unknown) {
      return { error, ok: false };
    }
  };

  // The mask-box probes do not depend on the captured pixels; start them alongside capture instead of after it.
  const probesPromise = deps.agentScope === undefined ? Promise.resolve() : probeMaskBoxes();

  const capturePromise = (async () => {
    const measured =
      target === undefined || target === ''
        ? undefined
        : await readElementClip(deps.session, target, {
            failClosedOnGeometryError: deps.agentScope !== undefined,
          });
    const clip = measured?.clip;
    // An element capture measured its own geometry, with the CSS-scale fallback a panel caller relies on; only a viewport capture an agent will mask needs a fresh read.
    const geometry =
      measured?.geometry ??
      (deps.agentScope === undefined ? undefined : await readAgentScreenshotGeometry(deps.session));
    // A device-pixel element capture renders the clip at the tab's device pixel ratio; the mask boxes move with it.
    const clipScale = clip !== undefined && scale === 'device' ? (geometry?.scale ?? 1) : 1;
    // The contract's default is a CSS-pixel image: `css` renders the viewport at 1 pixel per CSS pixel even on a 2x
    // Tab, and only `device` returns the tab's own pixels.
    const requestedScale = scale ?? 'css';
    const pageClip = fullPage === true ? await fullPageClip(deps, geometry?.scale ?? 1) : undefined;
    const data = await readScreenshotData(deps, {
      clip,
      clipScale,
      fullPage: fullPage === true,
      geometry,
      pageClip,
      scale: requestedScale,
      type,
    });

    return { clip, clipScale, data, geometry, pageClip, requestedScale };
  })();

  // A frame or a field can appear, move, or navigate while the capture is in flight. Re-read the
  // Frame list and re-measure the mask once the pixels exist, whatever the frame metadata says.
  const verificationPromise =
    deps.agentScope === undefined
      ? Promise.resolve()
      : (async () => {
          await capturePromise;

          return probeMaskBoxes();
        })();

  const [capture, probeSettled, verified] = await Promise.all([
    capturePromise,
    probesPromise,
    verificationPromise,
  ]);
  const { clip, clipScale, data, geometry, pageClip, requestedScale } = capture;

  if (data === undefined) {
    return fail('The browser did not return screenshot data.');
  }

  if (data.length > MAX_SCREENSHOT_DATA_LENGTH) {
    return fail(
      'The screenshot is too large to process, so none was returned. Capture the viewport or one element instead.'
    );
  }

  if (verified !== undefined && !verified.ok) {
    throw verified.error;
  }

  if (probeSettled !== undefined && !probeSettled.ok) {
    throw probeSettled.error;
  }

  let probes: AgentMaskBoxes | { readonly error: string } = { boxes: [] };

  if (probeSettled !== undefined) {
    const { probe: preProbe } = probeSettled;
    const { probes: preProbeBoxes } = preProbe;

    if ('error' in preProbeBoxes) {
      probes = preProbeBoxes;
    } else if (verified !== undefined && verified.ok) {
      const { probe: postProbe } = verified;
      const { probes: postProbeBoxes } = postProbe;

      if ('error' in postProbeBoxes) {
        return fail(postProbeBoxes.error);
      }

      const preMain = mainFrameOf(preProbe.inventory.frames);
      const postMain = mainFrameOf(postProbe.inventory.frames);

      if (
        preMain === undefined ||
        postMain === undefined ||
        preMain.id !== postMain.id ||
        preMain.origin !== postMain.origin
      ) {
        return fail(MAIN_FRAME_CHANGED_ERROR);
      }

      probes = { boxes: mergeMaskBoxes(preProbeBoxes.boxes, postProbeBoxes.boxes) };
    } else {
      probes = preProbeBoxes;
    }
  }

  const mediaType = screenshotMediaType(type);
  const masked = await maskAgentScreenshot(deps, {
    ...(clip === undefined
      ? {}
      : {
          clip: { height: clip.height, left: clip.x, top: clip.y, width: clip.width },
          clipScale,
        }),
    // A css viewport capture is masked at 1 only when the CSS viewport proved the image is that size; otherwise
    // The masker scales the boxes by the device ratio or fails closed rather than masking at a guess.
    ...(requestedScale === 'css' && fullPage !== true && clip === undefined
      ? { cssCapture: true }
      : {}),
    dataUrl: `data:${mediaType};base64,${data}`,
    fullPage: fullPage === true,
    ...(geometry === undefined ? {} : { geometry }),
    // Only a capture cut at the CSS viewport is one CSS pixel per image pixel; without that viewport the image is
    // The tab's own pixels, and the masker scales the boxes by the device ratio instead.
    ...(requestedScale === 'css' && fullPage !== true && geometry?.viewport !== undefined
      ? { imageScale: 1 }
      : {}),
    mediaType,
    probes,
  });

  if ('error' in masked) {
    return fail(masked.error);
  }

  const viewportScope = fullPage === true ? 'full page' : 'viewport';
  const scope = clip === undefined ? viewportScope : `element ${String(target)}`;
  const cutNote =
    pageClip === undefined
      ? ''
      : ` The page is too large for one image: only its top-left ${String(pageClip.width)}x${String(pageClip.height)} CSS pixels are shown.`;
  const text = boundBrowserToolText(
    `Screenshot captured (${type}, ${scope}).${cutNote}${filenameNote(filename)}`
  );

  // The screencast frame and the masker's canvas both deflate a PNG for speed; deflating it again keeps every pixel.
  const dataUrl = masked.dataUrl.startsWith(PNG_DATA_URL_PREFIX)
    ? `${PNG_DATA_URL_PREFIX}${await recompressPngBase64(masked.dataUrl.slice(PNG_DATA_URL_PREFIX.length))}`
    : masked.dataUrl;
  const value: BrowserToolScreenshotValue = {
    dataUrl,
    mediaType: masked.mediaType,
    text,
  };

  return { ok: true, value };
};

const browserWaitForHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserWaitForArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_wait_for', parsed.error);
  }

  const { text, textGone, time } = parsed.data;

  if (time === undefined && text === undefined && textGone === undefined) {
    return fail('Invalid arguments for browser_wait_for: provide time, text, or textGone.');
  }

  const notes: string[] = [];

  if (time !== undefined) {
    const milliseconds = Math.min(Math.max(time, 0), MAX_BROWSER_TOOL_WAIT_SECONDS) * 1000;

    await getPause(deps)(milliseconds);
    notes.push(`Waited ${formatSeconds(milliseconds)} seconds.`);
  }

  const timeoutMs = getWaitTimeout(deps);

  if (text !== undefined) {
    const normalizedText = normalizePageText(text);
    const elapsed = await waitForPageText(deps, {
      inverted: false,
      needle: normalizedText,
      timeoutMs,
    });

    if (elapsed === undefined) {
      return fail(
        `Timed out waiting for text "${text}" after ${formatSeconds(timeoutMs)} seconds.`
      );
    }

    notes.push(`Text "${text}" appeared after ${formatSeconds(elapsed)} seconds.`);
  }

  if (textGone !== undefined) {
    const normalizedTextGone = normalizePageText(textGone);
    const elapsed = await waitForPageText(deps, {
      inverted: true,
      needle: normalizedTextGone,
      timeoutMs,
    });

    if (elapsed === undefined) {
      return fail(
        `Timed out waiting for text "${textGone}" to disappear after ${formatSeconds(timeoutMs)} seconds.`
      );
    }

    notes.push(`Text "${textGone}" disappeared after ${formatSeconds(elapsed)} seconds.`);
  }

  return done(notes.join(' '));
};

const browserConsoleMessagesHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserConsoleMessagesArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_console_messages', parsed.error);
  }

  const range = { all: parsed.data.all === true };
  const rawMessages = filterConsoleMessages(deps.session.consoleMessages(range), {
    level: parsed.data.level ?? 'info',
  });
  const allowedFrames = await allowedAgentFramesFor(deps);
  const buffered = new Set(deps.session.consoleMessages(range));
  const messages =
    allowedFrames === undefined
      ? rawMessages
      : filterAgentConsoleMessages(
          rawMessages.filter(message => buffered.has(message)),
          allowedFrames
        );

  if (messages.length === 0) {
    return done(`No console messages.${filenameNote(parsed.data.filename)}`);
  }

  return done(
    boundBrowserToolText(
      `${messages.map(message => formatConsoleMessage(message)).join('\n')}${filenameNote(parsed.data.filename)}`
    )
  );
};

// eslint-disable-next-line require-await -- the request buffer is read synchronously; the handler interface is async
const browserNetworkRequestsHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserNetworkRequestsArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_network_requests', parsed.error);
  }

  const rawFilter = parsed.data.filter;
  const filter =
    rawFilter === undefined || rawFilter === '' ? undefined : compileFindPattern(rawFilter);

  if (filter?.ok === false) {
    return fail(
      `Invalid arguments for browser_network_requests: "${rawFilter ?? ''}" ${
        filter.unsafe ? UNSAFE_PATTERN_PROBLEM : 'is not a valid filter regular expression.'
      }`
    );
  }

  // The session bounds the list at the current page load (the last main-frame Document request).
  // Every request keeps its position in that full list, so the number printed here resolves in browser_network_request whichever filter was used.
  const requests = await readableRequestsSinceLoad(deps);
  const shown = requests.filter(request => {
    if (
      parsed.data.static !== true &&
      isStaticRequest(request) &&
      isSuccessfulStatus(request.status)
    ) {
      return false;
    }

    // The filter reads the URL as it is printed: matching the raw one would tell a caller what was redacted.
    return filter === undefined || filter.test(redactSensitiveUrl(request.url));
  });

  if (shown.length === 0) {
    return done(`No network requests.${filenameNote(parsed.data.filename)}`);
  }

  return done(
    boundBrowserToolText(
      `${shown
        .map(request => formatNetworkRequestLine(request, positionOf(request, requests)))
        .join('\n')}${filenameNote(parsed.data.filename)}`
    )
  );
};

const browserNetworkRequestHandler: BrowserReadActionHandler = async (arguments_, deps) => {
  const parsed = browserNetworkRequestArgumentsSchema.safeParse(arguments_);

  if (!parsed.success) {
    return invalidArguments('browser_network_request', parsed.error);
  }

  // Numbers match browser_network_requests: both index the full since-load list, so a static request is reachable too.
  const requests = await readableRequestsSinceLoad(deps);
  const { index, number, part, requestId } = parsed.data;
  const position = index ?? number;

  const byPosition = position === undefined ? undefined : requests[position - 1];
  const request =
    requestId === undefined
      ? byPosition
      : requests.find(candidate => candidate.requestId === requestId);

  if (request === undefined) {
    return fail(
      position === undefined
        ? `Request "${String(requestId ?? '')}" is not in the current list.`
        : `No request #${String(position)}. The list has ${String(requests.length)} request(s).`
    );
  }

  const resolvedPosition = position ?? positionOf(request, requests);
  const text =
    part === undefined
      ? formatRequestDetails(request, resolvedPosition)
      : `${part} for request #${String(resolvedPosition)}:\n${await requestPartText(deps.session, request, part, resolvedPosition)}`;

  return done(boundBrowserToolText(`${text}${filenameNote(parsed.data.filename)}`));
};

export const BROWSER_READ_ACTION_HANDLERS = {
  browser_console_messages: browserConsoleMessagesHandler,
  browser_find: browserFindHandler,
  browser_network_request: browserNetworkRequestHandler,
  browser_network_requests: browserNetworkRequestsHandler,
  browser_snapshot: browserSnapshotHandler,
  browser_take_screenshot: browserTakeScreenshotHandler,
  browser_wait_for: browserWaitForHandler,
} satisfies Record<ReadBrowserToolName, BrowserReadActionHandler>;

/**
 * Dispatch one read-only browser tool. The session is attached first so a gone
 * or uninspectable tab reports its error for every tool, never a silent empty
 * result, and every failure becomes a tool error rather than a rejected turn.
 */
// eslint-disable-next-line max-params -- the dispatcher mirrors the executor's call shape: name, verbatim arguments, session, overrides
export const runReadBrowserTool = async (
  name: string,
  arguments_: Record<string, unknown>,
  session: BrowserToolPageSession,
  options: BrowserReadToolOptions = {}
): Promise<BrowserToolCallResult> => {
  const upstreamName = toUpstreamToolName(name);

  if (!isReadBrowserToolName(upstreamName)) {
    return fail(`Unknown read-only browser tool: ${name}.`);
  }

  try {
    await session.attach();
    const readFrames = options.readFrames ?? createAgentFrameReader(session);

    return await BROWSER_READ_ACTION_HANDLERS[upstreamName](arguments_, {
      ...options,
      readFrames,
      session,
    });
  } catch (error) {
    return fail(
      boundBrowserToolText(caughtMessage(error instanceof Error ? error : String(error)))
    );
  }
};
