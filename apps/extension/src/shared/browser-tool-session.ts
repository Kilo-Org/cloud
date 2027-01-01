/* eslint-disable max-lines, import/max-dependencies -- one session factory owns both backends: the debugger channel, and on Firefox the scripting tools with their probes, frame splice and redaction */
import { z } from 'zod';
import {
  buildWorkflowPageCode,
  scriptEnvelopeSchema,
  workflowScriptResultSchema,
} from './agent-workflow-runner';
import type { WorkflowScriptEnvelope } from './agent-workflow-runner';
import { TAB_TAKEN_ERROR } from './browser-caller';
import {
  applyAgentSnapshotLine,
  createSensitiveValueMasker,
  dropPathsSchema,
  dropTargetSchema,
  maskSnapshotLineName,
  originPatternMatches,
  STALE_REF_ERROR,
  toBrowserOrigin,
  webMcpCallArgumentError,
  webMcpCallArgumentsSchema,
} from './browser-agent-checks';
import { runIsolatedAgentProbe } from './browser-agent-isolated-probe-script';
import {
  createIsolatedWorldCache,
  DISPOSE_HIDDEN_TEXT_STATE_EXPRESSION,
} from './browser-agent-probes';
import type { IsolatedWorldCache } from './browser-agent-probes';
import {
  MAIN_FRAME_ID,
  readIsolatedFrames,
  readIsolatedSnapshotProbes,
} from './browser-agent-isolated-probe';
import type { IsolatedAgentProbe, IsolatedFrameTree } from './browser-agent-isolated-probe';
import type { AgentFrameInventory } from './browser-agent-frames';
import { spliceScriptingFrames } from './browser-tool-scripting-frames';
import { KILO_BROWSER_TOOL_PREFIX, toKiloBrowserToolName } from './browser-tool-contract';
import { BROWSER_TOOL_DIALOG_OPEN_ERROR, BrowserToolDialogOpenError } from './browser-tool-dialog';
import {
  redactSensitiveBody,
  redactSensitiveHeaders,
  redactSensitiveUrl,
  renderResponseBody,
} from './browser-tool-redaction';
import { compileSearchPattern, UNSAFE_PATTERN_PROBLEM } from './browser-tool-search-pattern';
import {
  buildDomAriaSnapshotFunction,
  MAX_BROWSER_TOOL_FIND_LINES,
  MAX_BROWSER_TOOL_SNAPSHOT_LINES,
  renderBrowserAriaSnapshotLine,
} from './browser-tool-snapshot';
import type { BrowserAriaSnapshotLine } from './browser-tool-snapshot';
import {
  DEBUGGER_PROTOCOL_VERSION,
  discoverWebMcpToolsInTab,
  evalInTabWithScripting,
  evaluateTabCode,
  executeWebMcpToolInTab,
  getInspectableTab,
  getViewportScreenshotWithTabsApi,
} from './tab-debugger';
import { buildWebMcpDefinitionSignature, readableWebMcpTools } from './web-mcp-tools';
import { isBoundedWebMcpTool } from './web-mcp-tool-bounds';
import type {
  BrowserScriptingApi,
  BrowserTabInfo,
  BrowserTabsApi,
  ChromeDebuggerApi,
  ChromeDebuggerDetachListener,
  ChromeDebuggerEventListener,
  ChromeDebuggerTarget,
  EvalTabResult,
  TabEvalWorld,
  TabIsolatedWorldCache,
  WebMcpToolDescriptor,
} from './tab-debugger';

/**
 * Buffered console messages one session keeps. N = 200: the largest
 * `browser_console_messages` payload a model reads is far below this, and a
 * page that logs in a loop cannot grow the session without limit. Oldest
 * entries are dropped first.
 */
export const MAX_BROWSER_TOOL_CONSOLE_MESSAGES = 200;
/** An agent's back navigation on the scripting backend, which shows no script where the history leads. */
const SCRIPTING_BACK_UNVERIFIABLE_ERROR =
  'browser_navigate_back is blocked: this browser does not say which page the history leads to, so its navigate grant cannot be checked. Use browser_navigate with the page’s URL instead.';
/** A page script found another document than the one the caller's grant was checked against. */
const DOCUMENT_CHANGED_ERROR =
  'The page changed before the action ran, so it did not run. Take a fresh snapshot, then retry.';
/**
 * Tracked network requests one session keeps. N = 200 matches the console
 * bound: a chatty page (polling, asset bursts) stops growing the buffer, and
 * the requests a model asks about are the recent ones. Oldest dropped first.
 */
export const MAX_BROWSER_TOOL_NETWORK_REQUESTS = 200;
/**
 * Retired or observed document loader ids and detached frame ids one session
 * remembers. Late events arrive shortly after a document or frame goes away,
 * and pending navigation requests can name loaders that never commit, so a
 * bounded window tracks them without growing with every navigation.
 */
const MAX_BROWSER_TOOL_RETIRED_ID_COUNT = 512;
/** Documents whose frames' loader ids stay grouped so a restored document can reactivate them. */
const MAX_BROWSER_TOOL_RETIRED_DOCUMENT_COUNT = 64;
/** Text characters kept per console message, so one huge log line cannot dominate the buffer. */
export const MAX_BROWSER_TOOL_MESSAGE_TEXT_LENGTH = 4000;

/**
 * Why the debugger-only tools cannot run where `chrome.debugger` is missing.
 * Firefox exposes no CDP, so console, network, dialog, file-chooser,
 * drag-and-drop and model-authored Playwright-code tools have no scripting
 * equivalent. A drag needs trusted input: page-dispatched mouse events never
 * start an HTML drag operation, so a scripted drag would report success with
 * no effect.
 */
export const FIREFOX_PLATFORM_LIMIT = 'this browser exposes no debugger protocol';

const FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES = [
  'browser_console_messages',
  'browser_drag',
  'browser_network_requests',
  'browser_network_request',
  'browser_handle_dialog',
  'browser_file_upload',
  'browser_run_code_unsafe',
] as const;

/** The model-facing names of the tools Firefox cannot express through the scripting API. */
export const FIREFOX_UNSUPPORTED_BROWSER_TOOLS: readonly string[] =
  FIREFOX_UNSUPPORTED_BROWSER_TOOL_BASE_NAMES.map(baseName => toKiloBrowserToolName(baseName));

/**
 * The tool error the scripting backend returns for a tool the platform cannot
 * express, or `undefined` when the tool has a scripting implementation.
 * Accepts the model-facing `kilo_browser_*` name or the upstream `browser_*`
 * one and names the tool the way the caller did, so a CLI model reads the
 * `browser_*` name it called.
 */
export const getFirefoxUnsupportedToolError = (tool: string): string | undefined => {
  const name = tool.startsWith(KILO_BROWSER_TOOL_PREFIX) ? tool : toKiloBrowserToolName(tool);

  return FIREFOX_UNSUPPORTED_BROWSER_TOOLS.includes(name)
    ? `${tool} is not available in Firefox: ${FIREFOX_PLATFORM_LIMIT}.`
    : undefined;
};

/** Longest wait_for/text poll the scripting backend runs before it reports a timeout. */
export const MAX_BROWSER_TOOL_WAIT_MS = 15_000;
/** Refs one caller's registry keeps: merged snapshots and finds would otherwise grow it for as long as a document lives. */
export const MAX_BROWSER_TOOL_REFS = 5000;
/** The key the session's own (unbound) view uses for its refs and focus. */
const UNBOUND_CALLER_KEY = '';
/** Soft timeout for one scripting tool action; larger than the debugger's default for snapshot-sized results. */
const SCRIPTING_ACTION_TIMEOUT_MS = 20_000;
/** Longest a navigation waits for the browser to report the new page complete; the debugger path waits as long. */
const SCRIPTING_NAVIGATION_TIMEOUT_MS = 15_000;
/**
 * How long a scripting navigation waits for the browser to report anything at
 * all: an action that changed nothing (back with no history entry) never
 * reports, and a short grace ends that wait instead of the full timeout.
 */
const SCRIPTING_NAVIGATION_QUIET_MS = 1000;
/** URL schemes a navigation allows: pages loaded over HTTP(S), plus file pages when the caller holds a grant for them. */
const ALLOWED_NAVIGATION_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/** True when any of the caller's navigate grants covers the destination url's origin. */
const grantsNavigationOrigin = (origins: readonly string[], url: string): boolean => {
  const origin = toBrowserOrigin(url);

  return origin !== undefined && origins.some(pattern => originPatternMatches(pattern, origin));
};

/** A tab's url before an action, so the wait can tell a navigation from an action that changed nothing. */
const readTabUrl = async (
  getTab: (tabId: number) => Promise<{ readonly url?: string }> | { readonly url?: string },
  tabId: number
): Promise<string | undefined> => {
  try {
    const tab = await getTab(tabId);

    return tab.url;
  } catch {
    return undefined;
  }
};
/** Lines of aria-snapshot context `find` reports around each match. */
const FIND_CONTEXT_LINES = 3;

/**
 * CDP domains a browser-tool session keeps enabled for the tab's lifetime so
 * events arrive between tool calls: console (`Runtime`, `Log`), network
 * (`Network`), dialogs/navigation (`Page`), element refs (`DOM`), snapshot
 * (`Accessibility`).
 */
const ENABLED_CDP_DOMAINS = [
  'Runtime.enable',
  'Log.enable',
  'Network.enable',
  'Page.enable',
  'DOM.enable',
  'Accessibility.enable',
] as const;
/**
 * Domains an auto-attached out-of-process iframe child session enables so its
 * own navigations and execution-context changes arrive to invalidate its cached
 * probe worlds.
 */
const CHILD_SESSION_ENABLED_CDP_DOMAINS = ['Runtime.enable', 'Page.enable', 'DOM.enable'] as const;

const BROWSER_TOOL_SESSION_DISPOSED_ERROR = 'The browser tool session was disposed.';
/**
 * The debugger detached while the session was enabling its domains (tab
 * closed, the user opened DevTools, another consumer took the target). The
 * session is not attached afterwards; the next tool call attaches again.
 */
const BROWSER_TOOL_SESSION_DETACHED_ERROR = 'The debugger detached from the tab.';
const DETACH_REASON_TARGET_CLOSED = 'target_closed';

/**
 * A hidden tab queues `Input.*` commands until it is shown, then fires them
 * late; the call that already returned success acted on the wrong page state.
 * Bound each input command instead of retrying blind.
 * Evidence: https://github.com/BrowserMCP/mcp/blob/main/packages/mcp/spikes/hidden-tabs/RESULTS.md
 */
const INPUT_COMMAND_TIMEOUT_MS = 5000;
/** How long releasing an attachment waits for a probe world's observer cleanup before detaching anyway. */
const PROBE_WORLD_DISPOSAL_TIMEOUT_MS = 1000;
/** The one command a session sends while a JavaScript dialog blocks the page: the dialog's own answer. */
const DIALOG_ANSWER_METHOD = 'Page.handleJavaScriptDialog';
/**
 * Commands that carry no page work and answer while a dialog is open: the
 * download interceptor is armed and released around the answer, and its
 * `Fetch.*` calls are the tab's, not the blocked renderer's.
 */
const DIALOG_SAFE_COMMAND_PREFIX = 'Fetch.';
/**
 * Bound on the frame a background tab's screencast is asked for. Chrome makes
 * that frame on the request in about 11 ms (measured on the click-then-
 * screenshot cycle); past this bound the plain capture takes over, so a
 * screenshot is never slower or absent because of the shortcut.
 */
const SCREENCAST_FRAME_TIMEOUT_MS = 250;
const SCREENCAST_FRAME_EVENT = 'Page.screencastFrame';
const FOCUS_EMULATION_METHOD = 'Emulation.setFocusEmulationEnabled';
const visibilityStateSchema = z.object({
  result: z.object({ value: z.string().optional() }).optional(),
});
const layoutViewportSchema = z.object({
  layoutViewport: z.object({ clientHeight: z.number(), clientWidth: z.number() }).optional(),
});
const screencastFrameSchema = z.object({
  data: z.string(),
  sessionId: z.number(),
});

/**
 * How many base64 characters of a frame are decoded to read its pixel size:
 * a PNG header sits in the first 24 bytes, and a JPEG's frame header follows
 * its application segments, which fit well inside this prefix.
 */
const IMAGE_HEADER_BASE64_CHARS = 8192;
/** The PNG signature: 137 80 78 71 13 10 26 10 opens every PNG. */
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const;
/** `SOF0`..`SOF15` as decimal bytes, minus 196, 200 and 204, which carry something other than a frame. */
const JPEG_FRAME_MARKERS = new Set([
  192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
]);

/** The bytes of a base64 prefix, or `undefined` when it is not base64 at all. */
const decodeBase64 = (text: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(text), character => character.codePointAt(0) ?? 0);
  } catch {
    return undefined;
  }
};

/**
 * The pixel size of a base64 png or jpeg, decoded from its own header.
 *
 * The screencast's `deviceWidth`/`deviceHeight` are in device-independent
 * pixels while `Page.captureScreenshot` answers in device pixels — measured at
 * 1280x720 against 2560x1440 on a DPR-2 Chromium — so the metadata cannot say
 * whether the frame is the image the mask geometry was computed for. The
 * encoded image can, whatever the ratio. `undefined` when the header cannot be
 * read, which falls back to the plain capture rather than risk a mis-scaled one.
 */
const imagePixelSize = (
  base64: string,
  format: 'jpeg' | 'png'
): { readonly height: number; readonly width: number } | undefined => {
  const prefix = base64.slice(0, IMAGE_HEADER_BASE64_CHARS - (IMAGE_HEADER_BASE64_CHARS % 4));
  const bytes = decodeBase64(prefix);

  if (bytes === undefined) {
    return undefined;
  }

  if (format === 'png') {
    const isPng = bytes.length >= 24 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);

    if (!isPng) {
      return undefined;
    }

    // IHDR follows the 8-byte signature, a 4-byte length and the 4-byte type: width then height,
    // Each a 4-byte big-endian integer, so 256 ^ 3 down to 256 ^ 0 are the byte positions.
    const at = (offset: number): number => bytes[offset] ?? 0;
    const width = ((at(16) * 256 + at(17)) * 256 + at(18)) * 256 + at(19);
    const height = ((at(20) * 256 + at(21)) * 256 + at(22)) * 256 + at(23);

    return { height, width };
  }

  // 255 216 is the JPEG start-of-image marker: anything else is not a jpeg at all.
  if (bytes.length < 4 || bytes[0] !== 255 || bytes[1] !== 216) {
    return undefined;
  }

  // Walk the segment chain to the frame header: `FF <marker> <2-byte length>`.
  let offset = 2;

  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 255) {
      return undefined;
    }

    const marker = bytes[offset + 1] ?? 0;

    if (JPEG_FRAME_MARKERS.has(marker)) {
      // Height and width follow the 8-bit precision and the segment length.
      return {
        height: (bytes[offset + 5] ?? 0) * 256 + (bytes[offset + 6] ?? 0),
        width: (bytes[offset + 7] ?? 0) * 256 + (bytes[offset + 8] ?? 0),
      };
    }

    const length = (bytes[offset + 2] ?? 0) * 256 + (bytes[offset + 3] ?? 0);

    if (length < 2) {
      return undefined;
    }

    offset += 2 + length;
  }

  return undefined;
};

export interface BrowserConsoleMessage {
  /** The frame that produced it, when the debugger reported one. */
  readonly frameId?: string;
  /** Set when a frame that is gone can have produced it: its url then proves no origin, so no agent reads it. */
  readonly frameUnknown?: boolean;
  readonly level: string;
  readonly text: string;
  readonly timestamp?: number;
  readonly url?: string;
}

export interface BrowserNetworkRequest {
  readonly failure?: string;
  readonly finishedAt?: number;
  /**
   * The frame that issued the request (CDP `Network.requestWillBeSent.frameId`).
   * A `Document` request whose frame is the main frame marks a page load.
   */
  readonly frameId?: string;
  readonly method?: string;
  readonly mimeType?: string;
  readonly postData?: string;
  readonly requestHeaders?: Record<string, string>;
  readonly requestId: string;
  readonly resourceType?: string;
  readonly responseHeaders?: Record<string, string>;
  readonly startedAt?: number;
  readonly status?: number;
  readonly statusText?: string;
  readonly url: string;
}

/**
 * One download the tab started (`Browser.downloadWillBegin`). The agent's
 * check module cancels a download that began without a step token, so the
 * buffer keeps only what a caller needs to name it.
 */
export interface BrowserToolDownload {
  readonly guid?: string;
  readonly startedAt?: number;
  readonly suggestedFilename?: string;
  readonly url?: string;
}

export interface BrowserToolDialog {
  readonly defaultValue?: string;
  /**
   * The frame that opened the dialog. The browser reports it with the event, and
   * its `Page.getFrameTree` entry carries the origin the browser computed for
   * that frame — including an inherited one — so the answer is judged there.
   */
  readonly frameId?: string;
  readonly message: string;
  /** That frame's security origin, read from the frame tree while the dialog opened. */
  readonly origin?: string;
  readonly type: string;
  readonly url?: string;
}

/**
 * One top-level CDP `Page` load lifecycle event. Child OOPIF session events are
 * never forwarded: only the tab's own main frame decides a navigation's load.
 */
export interface BrowserToolPageLoadEvent {
  /** For frame-scoped events: the frame the browser reported. */
  readonly frameId?: string;
  readonly kind:
    | 'detached'
    | 'frame-started-loading'
    | 'frame-stopped-loading'
    | 'load'
    | 'navigated-within-document';
  /** The tab's main frame id, when the session has learned it. */
  readonly mainFrameId?: string;
}

/** One snapshot element reference: the ref the snapshot surfaced, and how to get back to the node. */
export interface BrowserToolRefEntry {
  readonly backendNodeId?: number;
  /** The scripting frame whose document `selector` names a node in; absent for the tab's top-level document. */
  readonly frameId?: number;
  readonly ref: string;
  readonly selector?: string;
}

/** An agent caller's grants for one call: readable frame origins, and navigate origins when the call can navigate. */
export interface BrowserToolCallScope {
  /**
   * Target argument text already covered by a redeemed sensitive-step token,
   * or `true` when the token covers the whole call. When absent for an agent
   * call, scripting actions verify each target atomically in the isolated world
   * right before acting and fail closed if it became sensitive.
   */
  readonly approvedSensitive?: true | string | undefined;
  readonly readableOrigins: readonly string[];
  /** The grants the document a page script runs in must still match; absent when the call runs no granted script. */
  readonly scriptOrigins?: readonly string[] | undefined;
  /** The navigate grants the call may use; absent for a caller that is not an agent. */
  readonly navigateOrigins?: readonly string[] | undefined;
  /** The call's shared frame inventory, so a snapshot splices frames from the tree the gate already read. */
  readonly readFrames?: (() => Promise<AgentFrameInventory>) | undefined;
}

export type BrowserToolResolvedTarget =
  | {
      readonly backendNodeId: number;
      readonly kind: 'ref';
      readonly ref: string;
    }
  | {
      /** The scripting frame the selector matched in; absent for the tab's top-level document. */
      readonly frameId?: number;
      readonly kind: 'selector';
      readonly nodeId: number;
      readonly selector: string;
    }
  | {
      /** The selector parses, but matches several elements: a target must be unique. */
      readonly kind: 'ambiguous';
      readonly matches: number;
      readonly selector: string;
    };

/** A target that can be acted on: an ambiguous selector has no element to act on. */
export type BrowserToolUniqueTarget = Exclude<
  BrowserToolResolvedTarget,
  { readonly kind: 'ambiguous' }
>;

export type BrowserToolBackend = 'debugger' | 'scripting';

/**
 * One browser tool call's outcome. The scripting backend returns errors as
 * values so a tool the platform cannot express surfaces as a tool error
 * instead of an exception.
 */
export type BrowserToolCallResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly error: string; readonly ok: false };

/**
 * Tab operations the scripting backend needs beyond the session's
 * debugger-era tabs surface. Optional, so the wiring slice can keep passing a
 * plain `BrowserTabsApi`; the tools that need a missing member report the
 * missing browser API instead of failing silently.
 */
export interface BrowserToolTabsApi {
  readonly create?:
    | ((properties: {
        readonly active?: boolean;
        readonly url?: string;
        readonly windowId?: number;
      }) => Promise<BrowserTabInfo> | BrowserTabInfo)
    | undefined;
  readonly remove?: ((tabId: number) => Promise<void> | void) | undefined;
}

/**
 * Identity of one tab's viewport state. The tab session and every caller view
 * share the same object, so a viewport override a resize applied from one
 * caller belongs to the tab and is cleared once when the tab's session is
 * disposed.
 */
export interface BrowserToolViewportState {
  readonly tabId: number;
}

/**
 * A live call's cancellation state: the side panel took the tab over, so the
 * call still unwinding must stop issuing commands instead of interleaving them
 * with the panel's. Read before every command the caller view sends.
 */
export interface BrowserToolCallGuard {
  readonly cancelled: () => boolean;
}

/**
 * One out-of-process iframe auto-attached under the tab's debugger. Chrome
 * leaves these out of `Page.getFrameTree`, so `Target.attachedToTarget` is the
 * only place the tab learns the frame exists, its URL (hence its origin), and
 * the flattened child session that can read it.
 */
export interface BrowserToolChildFrame {
  /** The frame's URL, as the target reported it when it attached. */
  readonly url: string;
  /** The flattened child session; commands addressed to it read the frame's own document. */
  readonly sessionId: string;
}

export interface BrowserToolSession {
  /**
   * Attaches the debugger and enables the CDP domains, once. Idempotent, and
   * called by `send`/`resolveTarget`; call it before reading
   * `consoleMessages()`/`networkRequests()` so those buffers start filling on
   * the first tool call rather than at background startup. On the scripting
   * backend it validates that the tab is inspectable instead.
   */
  readonly attach: () => Promise<void>;
  /**
   * Releases the debugger attachment when no call is using the session, for a
   * background watch that ended after its own attach resolved. A running call
   * keeps its attachment. Idempotent.
   */
  readonly releaseAttachment: () => Promise<void>;
  /**
   * A caller-scoped view of this tab session. It shares the tab's one
   * attachment, console/network buffers and dialogs, but its ref registry is
   * private: a full snapshot from one caller never invalidates another
   * caller's refs. A `guard` ends this view's commands as soon as it reports
   * cancelled.
   */
  readonly bindCaller: (callerKey: string, guard?: BrowserToolCallGuard) => BrowserToolSession;
  /**
   * Out-of-process iframes attached under this tab, keyed by their frame id
   * (for an OOPIF the frame id is the target id). Auto-attach populates it;
   * on a platform without `chrome.debugger` there are none, so it is absent.
   * A caller that cannot see a frame here must treat it as unreadable.
   */
  readonly childFrames?: () => ReadonlyMap<string, BrowserToolChildFrame>;
  /**
   * Which platform the session drives. `scripting` means `chrome.debugger` is
   * unavailable (Firefox) and the page is driven through
   * `browser.scripting.executeScript` in the MAIN world.
   */
  readonly backend: BrowserToolBackend;
  /**
   * The agent gate's probes on the scripting backend: one function run in the
   * content-script world of every frame (or the listed ones). Absent where
   * `send` reaches the page through the debugger protocol instead.
   */
  readonly isolatedProbe?: IsolatedAgentProbe | undefined;
  /**
   * The tab's per-frame isolated-world cache, shared across caller views and
   * invalidated on document/frame events. Standalone sessions may omit it; the
   * probe helpers then keep a WeakMap-backed cache per session object.
   */
  readonly probeWorlds?: IsolatedWorldCache | undefined;
  /**
   * One base64 image of the tab's viewport, of the page as it is now, taken
   * without activating the tab. Chrome renders an inactive tab about one frame
   * per second, so `Page.captureScreenshot` of a page that just changed waits
   * for that frame (~1 s on the measured click-then-screenshot cycle); a
   * screencast frame is made on request (~11 ms), and the focus emulation the
   * session holds from attach is what makes the renderer paint the change.
   *
   * `undefined` when no frame arrives in time, its size is not the layout
   * viewport (the mask geometry is laid over this image, so it must be the size
   * a plain capture of the viewport is), or the platform has no screencast. The
   * caller then captures the ordinary way: a screenshot never fails because of
   * this.
   *
   * `guard` is checked before every command the capture sends, so a call the
   * panel took over mid-capture stops at once; its own screencast is stopped
   * once, and nothing else. A `webp` request takes no frame: `Page.startScreencast`
   * has no webp format, and the plain capture keeps the media type truthful.
   */
  readonly captureViewportImage: (
    format: 'jpeg' | 'png' | 'webp',
    /** How the image is sized: `size` is the viewport in CSS pixels; absent keeps the tab's own device pixels. */
    options?: { readonly size?: { readonly height: number; readonly width: number } | undefined },
    guard?: BrowserToolCallGuard
  ) => Promise<string | undefined>;
  /**
   * Runs one upstream browser tool. On the scripting backend this is the only
   * way to reach the page: snapshot, find, screenshot, wait_for, evaluate,
   * click, type, hover, drop, fill_form, select_option, press_key,
   * navigate, navigate_back, close, tabs, resize, webmcp_list and webmcp_call
   * work with the upstream arguments, and the tools the scripting API cannot
   * express return a tool error naming the tool and the platform limit. Never
   * throws and never returns a silent no-op. `scope` is an agent caller's read
   * grants: a snapshot or find then shows only the frames it may read.
   */
  readonly callTool: (
    tool: string,
    args?: Record<string, unknown>,
    scope?: BrowserToolCallScope
  ) => Promise<BrowserToolCallResult>;
  /**
   * Console messages retained by the session. By default only messages since
   * the latest top-level navigation are returned; `all: true` returns the whole
   * retained buffer (which is cleared on a cross-origin top-level navigation).
   */
  readonly consoleMessages: (options?: { readonly all?: boolean }) => BrowserConsoleMessage[];
  /**
   * The WebMCP tools the tab's top-level document registers: the cached
   * discovery when the session already holds one, otherwise a fresh one.
   * `undefined` when the page cannot report its tools (no scripting API, a
   * failed discovery, a malformed answer) and never a throw, because the agent
   * gate reads this before the call runs and the handler still answers.
   */
  readonly discoverWebMcpTools: () => Promise<readonly WebMcpToolDescriptor[] | undefined>;
  /**
   * Idempotent. Clears state, unsubscribes, and detaches the debugger; an
   * attach already in flight is awaited and its debugger released.
   */
  readonly dispose: () => Promise<void>;
  /**
   * Runs model-authored code (the workflow `page` scripts) in this tab through
   * the same attachment the tool calls use. Never attaches or detaches a second
   * debugger: the session owns the tab's one attachment.
   */
  readonly evaluateInTab: (
    code: string,
    timeoutMs?: number,
    expectedOrigin?: string
  ) => Promise<EvalTabResult>;
  /**
   * The tool error for a tool this platform cannot run, or `undefined` when it
   * can. The wiring layer consults it before dispatching a tool, so the
   * debugger-only tools fail by name on Firefox instead of returning an empty
   * result.
   */
  readonly getToolUnavailableError: (tool: string) => string | undefined;
  /** Every download the session has seen, oldest first. */
  readonly downloads: () => readonly BrowserToolDownload[];
  readonly isAttached: () => boolean;
  /**
   * Requests the current document has seen. A main-frame navigation (including
   * a bfcache restore) starts a new document and clears earlier documents'
   * requests first; in-flight requests for the new document are kept.
   */
  readonly networkRequests: () => BrowserNetworkRequest[];
  /**
   * Requests since the current page load: from the last main-frame `Document`
   * request onward. A subframe navigation's `Document` request never moves the
   * boundary. A session attached mid-load has no observed main-frame document
   * request, so it returns the whole buffer (everything since attach is the
   * current load).
   */
  readonly networkRequestsSinceLoad: () => BrowserNetworkRequest[];
  /** Replaces this caller's registry, so a ref from an older snapshot cannot resolve. */
  readonly registerRefs: (
    entries: readonly BrowserToolRefEntry[],
    options?: { readonly merge?: boolean }
  ) => void;
  /**
   * Drops a caller's ref registry for good: the caller itself is gone (its
   * conversation was deleted, its workflow run or agent session finished). The
   * attachment and other callers keep working. Releasing a lease at turn end
   * does not call this, so a caller's refs outlive its turn like Playwright's
   * page handles; only a navigation, a tab dispose or this call clears them.
   */
  readonly disposeCaller: (callerKey: string) => void;
  readonly resolveTarget: (target: string) => Promise<BrowserToolResolvedTarget | undefined>;
  /**
   * One CDP command on the tab's session. `sessionId` addresses a flattened
   * child session (an out-of-process iframe) instead, so a caller holding one
   * reads that frame's own document.
   */
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ) => Promise<Record<string, unknown> | undefined>;
  /** The dialog open on the page right now, without answering it; `undefined` when none is open. */
  readonly pendingDialog: () => BrowserToolDialog | undefined;
  /** Returns the pending dialog and clears it, so a second call cannot re-answer it. */
  readonly takeDialog: () => BrowserToolDialog | undefined;
  /**
   * Calls `listener` each time the page opens a dialog, and returns the
   * function that stops it. A call races its page action against this: the
   * action that opened a dialog is not answered until the dialog is.
   */
  readonly watchDialogs: (listener: (dialog: BrowserToolDialog) => void) => () => void;
  /**
   * Calls `listener` for every top-level `Page` load lifecycle event the tab
   * reports (`loadEventFired`, main/subframe start/stop, same-document
   * navigation) and once with `detached` when the debugger detaches or the
   * session is disposed. Returns the function that stops listening.
   */
  readonly watchPageLoad: (listener: (event: BrowserToolPageLoadEvent) => void) => () => void;
  /** Returns the downloads seen since the last call and clears them. */
  readonly takeDownloads: () => readonly BrowserToolDownload[];
  /**
   * Calls `listener` for every `Fetch.requestPaused` the tab reports, and
   * returns the function that stops it. A response-stage interceptor arms the
   * pause and answers every one it receives: a pause nobody answers holds the
   * page forever, so this is the only door to the event.
   */
  readonly watchFetchPauses: (
    listener: (params: Record<string, unknown> | undefined) => void
  ) => () => void;
  /**
   * Calls `listener` for every download the tab announces as it arrives, and
   * returns the function that stops it. A guard that keeps listening for a late
   * download needs the announcement itself: the browser names a download a
   * moment before the item exists, and a call that arrives in between must not
   * have to wait for it.
   */
  readonly watchDownloads: (listener: (download: BrowserToolDownload) => void) => () => void;
  /** The tab's viewport identity, shared with every caller view of this tab. */
  readonly viewportState: BrowserToolViewportState;
}

const jsonRecordSchema = z.record(z.string(), z.unknown());
const headerValueSchema = z.string();
// The contract types a checkbox/radio value as the string "true"/"false", so both spellings map to a boolean before the page script decides to click.
const booleanValueSchema = z
  .union([z.boolean(), z.enum(['false', 'true'])])
  .transform(value => value === true || value === 'true');
const primitiveValueSchema = z.union([z.boolean(), z.null(), z.number(), z.string()]);
const remoteObjectSchema = z.object({
  description: z.string().optional(),
  type: z.string().optional(),
  value: z.unknown().optional(),
});
const consoleApiCalledParamsSchema = z.object({
  args: z.array(z.unknown()).optional(),
  executionContextId: z.number().optional(),
  timestamp: z.number().optional(),
  type: z.string().optional(),
});
const executionContextCreatedParamsSchema = z.object({
  context: z.object({
    auxData: z.object({ frameId: z.string().optional() }).optional(),
    id: z.number(),
  }),
});
const executionContextDestroyedParamsSchema = z.object({
  executionContextId: z.number(),
});
const logEntryAddedParamsSchema = z.object({
  entry: z.object({
    level: z.string().optional(),
    networkRequestId: z.string().optional(),
    text: z.string(),
    timestamp: z.number().optional(),
    url: z.string().optional(),
  }),
});
const requestWillBeSentParamsSchema = z.object({
  frameId: z.string().optional(),
  loaderId: z.string().optional(),
  request: z.object({
    headers: jsonRecordSchema.optional(),
    method: z.string().optional(),
    postData: z.string().optional(),
    url: z.string().optional(),
  }),
  requestId: z.string(),
  timestamp: z.number().optional(),
  type: z.string().optional(),
});
const responseReceivedParamsSchema = z.object({
  requestId: z.string(),
  response: z.object({
    headers: jsonRecordSchema.optional(),
    mimeType: z.string().optional(),
    status: z.number().optional(),
    statusText: z.string().optional(),
    url: z.string().optional(),
  }),
  timestamp: z.number().optional(),
  type: z.string().optional(),
});
const loadingFinishedParamsSchema = z.object({
  requestId: z.string(),
  timestamp: z.number().optional(),
});
const loadingFailedParamsSchema = z.object({
  errorText: z.string().optional(),
  requestId: z.string(),
  timestamp: z.number().optional(),
});
const javascriptDialogOpeningParamsSchema = z.object({
  defaultPrompt: z.string().optional(),
  frameId: z.string().optional(),
  message: z.string().optional(),
  type: z.string().optional(),
  url: z.string().optional(),
});
/** One frame of a `Page.getFrameTree` answer: the browser reports its own computed origin. */
const frameTreeFrameSchema = z.object({
  id: z.string(),
  securityOrigin: z.string().optional(),
});
/** One level of `Page.getFrameTree`; children stay unknown here and are parsed a level at a time as the walk descends. */
const frameTreeLevelSchema = z.object({
  childFrames: z.array(z.unknown()).optional(),
  frame: frameTreeFrameSchema,
});
const frameTreeResponseSchema = z.object({ frameTree: frameTreeLevelSchema });
/** The one frame-list read whose answer also records each frame's origin. */
const FRAME_TREE_METHOD = 'Page.getFrameTree';
/** A frame that left the tree, so its recorded origin can go with it. */
const FRAME_DETACHED_METHOD = 'Page.frameDetached';
const frameDetachedParamsSchema = z.object({ frameId: z.string() });
const frameLoadParamsSchema = z.object({ frameId: z.string() });

const frameNavigatedParamsSchema = z.object({
  frame: z.object({
    id: z.string().optional(),
    loaderId: z.string().optional(),
    parentId: z.string().optional(),
    securityOrigin: z.string().optional(),
    url: z.string().optional(),
  }),
  type: z.string().optional(),
});
/**
 * Whether two top-level document origins are known to be the same origin. An
 * unknown or opaque origin is never trusted as equal, so prior-document console
 * messages survive only same-origin top-level navigations.
 */
const sameDocumentOrigin = (previous: string | undefined, next: string | undefined): boolean =>
  previous !== undefined && next !== undefined && previous !== 'null' && previous === next;
const normalizeDocumentOrigin = (origin: string | undefined): string | undefined =>
  origin === undefined ? undefined : (toBrowserOrigin(origin) ?? origin);
/** CDP reports an empty loader id for a worker-fetched request, so treat it as absent. */
const normalizeLoaderId = (loaderId: string | undefined): string | undefined =>
  loaderId === undefined || loaderId === '' ? undefined : loaderId;
/** Canonical URL used to match a committed document request when CDP omits the frame's loader id. */
const normalizeNetworkUrl = (url: string | undefined): string | undefined => {
  if (url === undefined) {
    return undefined;
  }

  try {
    return new URL(url).href;
  } catch {
    return url;
  }
};
interface ScriptingTabNavigationResolution {
  readonly clearConsole: boolean;
  readonly nextOrigin: string | undefined;
}
/**
 * The main-document origin after one scripting tab update. A pending
 * destination URL names the document that has not committed yet, so it wins
 * over a committed URL; when neither yields an origin, the document's origin
 * is unknown and must not keep the previous value.
 */
export const resolveScriptingTabNavigation = (
  previousOrigin: string | undefined,
  changeInfo: { readonly pendingUrl?: string; readonly url?: string }
): ScriptingTabNavigationResolution => {
  const nextOrigin = toBrowserOrigin(changeInfo.pendingUrl ?? changeInfo.url);

  return {
    clearConsole: !sameDocumentOrigin(previousOrigin, nextOrigin),
    nextOrigin,
  };
};
const attachedToTargetParamsSchema = z.object({
  sessionId: z.string(),
  targetInfo: z.object({
    targetId: z.string(),
    type: z.string().optional(),
    url: z.string().optional(),
  }),
});
const detachedFromTargetParamsSchema = z.object({
  sessionId: z.string(),
  targetId: z.string().optional(),
});
const domGetDocumentResponseSchema = z.object({
  root: z.object({ nodeId: z.number() }).optional(),
});
const domQuerySelectorAllResponseSchema = z.object({ nodeIds: z.array(z.number()) });
const injectedNumberSchema = z.number();

const refPattern = /^(?:ref=)?((?:f\d+)?e\d+)$/u;
const parseRef = (target: string): string | undefined => refPattern.exec(target.trim())?.[1];

const truncateText = (text: string): string =>
  text.length > MAX_BROWSER_TOOL_MESSAGE_TEXT_LENGTH
    ? `${text.slice(0, MAX_BROWSER_TOOL_MESSAGE_TEXT_LENGTH)}...`
    : text;

const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
};

// A CDP RemoteObject renders as its primitive value when it has one, otherwise as its description/type (e.g. "Array(3)").
const remoteObjectText = (remoteObject: unknown): string => {
  const parsed = remoteObjectSchema.safeParse(remoteObject);

  if (!parsed.success) {
    return safeStringify(remoteObject);
  }

  const { description, type, value } = parsed.data;

  if (value !== undefined) {
    const primitive = primitiveValueSchema.safeParse(value);

    return primitive.success ? String(primitive.data) : safeStringify(value);
  }

  return description ?? type ?? 'undefined';
};

const toHeaderRecord = (headers: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([key, value]): [string, string] => {
      const parsed = headerValueSchema.safeParse(value);

      return [key, parsed.success ? parsed.data : String(value)];
    })
  );

/*
 * Firefox scripting backend: Firefox exposes no `chrome.debugger`, so the debugger-backed
 * session cannot exist there. The scripting session keeps the same tool surface and drives
 * the page with ISOLATED-world scripting calls through `evalInTabWithScripting` so page
 * script cannot tamper with DOM prototypes or swap targets between gate classification and
 * execution. Only `browser_evaluate` runs in MAIN world so model-authored code never enters
 * an extension-privileged world. It reuses the page-helper layer in `agent-workflow-runner.ts`
 * for text-based targeting, matching the platform split in `tab-debugger.ts`.
 */

const scriptJson = (value: unknown): string => JSON.stringify(value) ?? 'null';

const SCRIPTING_SENSITIVE_TARGET_BLOCKED_ERROR =
  'The target element changed into a sensitive field before the action ran, so it was blocked. Take a new page snapshot and retry.';

const SCRIPTING_SENSITIVE_FOCUSED_BLOCKED_ERROR =
  'The focused element changed into a sensitive field before the key press ran, so it was blocked. Take a new page snapshot and retry.';

const SCRIPTING_SENSITIVE_GUARD_HELPER = `
const __probeSensitive = ${runIsolatedAgentProbe.toString()};
const __assertUniqueSelector = (selector) => {
  if (typeof document.querySelectorAll === 'function') {
    const matches = document.querySelectorAll(selector);
    if (matches.length > 1) {
      throw new Error('The selector matches ' + matches.length + ' elements: ' + selector);
    }
  }
};
const __assertPlainElement = (el) => {
  const raw = __probeSensitive('classify', '', el);
  let parsed = null;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : null; } catch (error) { parsed = null; }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    !Array.isArray(parsed.fields) ||
    typeof parsed.paymentFormSubmit !== 'boolean' ||
    parsed.paymentFormSubmit === true ||
    parsed.fields.length > 0
  ) {
    throw new Error(${scriptJson(SCRIPTING_SENSITIVE_TARGET_BLOCKED_ERROR)});
  }
};
const __assertPlainFocused = (active) => {
  const raw = __probeSensitive('focused', '');
  let parsed = null;
  try { parsed = typeof raw === 'string' ? JSON.parse(raw) : null; } catch (error) { parsed = null; }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(${scriptJson(SCRIPTING_SENSITIVE_FOCUSED_BLOCKED_ERROR)});
  }
  if (parsed.frameId !== undefined) {
    throw new Error(${scriptJson(SCRIPTING_SENSITIVE_FOCUSED_BLOCKED_ERROR)});
  }
  if (document.activeElement !== null && parsed.probe === undefined) {
    throw new Error(${scriptJson(SCRIPTING_SENSITIVE_FOCUSED_BLOCKED_ERROR)});
  }
  if (parsed.probe !== undefined) {
    const probe = parsed.probe;
    if (
      probe === null ||
      typeof probe !== 'object' ||
      !Array.isArray(probe.fields) ||
      typeof probe.paymentFormSubmit !== 'boolean' ||
      probe.paymentFormSubmit === true ||
      probe.fields.length > 0
    ) {
      throw new Error(${scriptJson(SCRIPTING_SENSITIVE_FOCUSED_BLOCKED_ERROR)});
    }
  }
  __assertPlainElement(active);
};
`;

const requiresPlainTarget = (
  scope: BrowserToolCallScope | undefined,
  targetText?: string
): boolean => {
  if (scope === undefined || scope.approvedSensitive === true) {
    return false;
  }

  return targetText === undefined || scope.approvedSensitive !== targetText;
};

/**
 * In-page helpers every scripting action shares. Plain ES5-compatible code:
 * it is embedded into the injected script text, so it cannot reference module
 * scope and must not use template literals or optional chaining (the injected
 * string is compiled in the page). The snapshot walker is generated from
 * `browser-tool-snapshot.ts` so it cannot drift from the CDP fallback.
 */
const SCRIPTING_ARIA_SNAPSHOT_FUNCTION = buildDomAriaSnapshotFunction({
  format: 'structured',
  iframePlaceholders: true,
});

const SCRIPTING_PAGE_PREAMBLE = `
const __element = (selector) => {
  const el = document.querySelector(selector);
  if (el === null) { throw new Error('No element matches selector: ' + selector); }
  return el;
};
const __modifiers = (modifiers) => {
  const isMac = /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent || '');
  const controlOrMeta = modifiers.indexOf('ControlOrMeta') !== -1;
  return {
    altKey: modifiers.indexOf('Alt') !== -1,
    ctrlKey: modifiers.indexOf('Control') !== -1 || (controlOrMeta && !isMac),
    metaKey: modifiers.indexOf('Meta') !== -1 || (controlOrMeta && isMac),
    shiftKey: modifiers.indexOf('Shift') !== -1,
  };
};
const __mouse = (el, type, options) => {
  const rect = el.getBoundingClientRect();
  const init = Object.assign({
    bubbles: true,
    cancelable: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
    view: window,
  }, options);
  if (type.indexOf('pointer') === 0 && typeof PointerEvent === 'function') {
    el.dispatchEvent(new PointerEvent(type, Object.assign({ isPrimary: true, pointerId: 1, pointerType: 'mouse' }, init)));
    return;
  }
  el.dispatchEvent(new MouseEvent(type, init));
};
const __selectOption = (el, value) => {
  const wanted = String(value).trim().toLowerCase();
  const options = Array.from(el.options || []);
  const exactValue = options.filter((candidate) => String(candidate.value).trim().toLowerCase() === wanted)[0];
  const byText = options.filter((candidate) => String(candidate.textContent || '').trim().toLowerCase() === wanted)[0];
  const option = exactValue || byText;
  if (option === undefined || option === null) {
    const labels = options.slice(0, 20).map((candidate) => String(candidate.textContent || '').trim()).filter(Boolean);
    throw new Error('No option matches "' + value + '". Options: ' + labels.join(', ').slice(0, 300));
  }
  option.selected = true;
  if (el.multiple !== true) { el.value = option.value; }
  return option.value === '' ? String(option.textContent || '') : option.value;
};
const __sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// Same semantics as the runner's fillElement: native value setter plus input/change events, so framework listeners observe the write.
const __fillElement = (el, value) => {
  if (el instanceof HTMLSelectElement) {
    const options = Array.from(el.options);
    const wanted = String(value).trim().toLowerCase();
    const option = options.filter((candidate) => String(candidate.value).trim().toLowerCase() === wanted || String(candidate.textContent || '').trim().toLowerCase() === wanted)[0];
    if (option === undefined) {
      const labels = options.slice(0, 20).map((candidate) => String(candidate.textContent || '').trim()).filter(Boolean);
      throw new Error('No option matches "' + value + '". Options: ' + labels.join(', ').slice(0, 300));
    }
    el.value = option.value;
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor !== undefined && descriptor.set !== undefined) { descriptor.set.call(el, value); }
    else { el.value = value; }
  } else if (el.isContentEditable === true) {
    el.textContent = value;
  } else {
    throw new Error('The matched element is not a fillable input. Target the inner input element, or use a click on it first.');
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const __finish = (value) => ({ done: true, result: value });
`;

/**
 * One document's snapshot. Refs are numbered from `refStart`, so a child
 * frame's refs, read after the top-level document's, never reuse its numbers.
 */
const buildSnapshotPageScript = ({
  boxes,
  depth,
  maxLines,
  refStart,
  targetSelector,
}: {
  readonly boxes: boolean;
  readonly depth: number | undefined;
  /** The page stops here: a huge document is neither serialized nor sent whole. */
  readonly maxLines: number;
  readonly refStart: number;
  readonly targetSelector: string | undefined;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const __buildAria = (root, maxDepth, withBoxes, refStart) => (${SCRIPTING_ARIA_SNAPSHOT_FUNCTION})({
  boxes: withBoxes,
  depth: maxDepth,
  maxLines: ${scriptJson(maxLines)},
  refStart: refStart,
  root: root,
});
const rootSelector = ${scriptJson(targetSelector ?? null)};
const maxDepth = ${scriptJson(depth ?? null)};
const withBoxes = ${scriptJson(boxes)};
const refStart = ${scriptJson(refStart)};
const root = rootSelector === null ? (document.body || document.documentElement) : __element(rootSelector);
const aria = __buildAria(root, maxDepth, withBoxes, refStart);
return __finish({
  frames: aria.frames,
  lines: aria.lines,
  nextRef: aria.nextRef,
  origin: window.origin,
  refs: aria.refs,
  title: document.title,
  truncated: aria.truncated,
  url: location.href,
});`;

const buildWaitForPageScript = ({
  text,
  textGone,
  waitMs,
}: {
  readonly text: string | undefined;
  readonly textGone: string | undefined;
  readonly waitMs: number;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const needle = ${scriptJson(text ?? null)};
const gone = ${scriptJson(textGone ?? null)};
const waitMs = ${scriptJson(waitMs)};
const startedAt = Date.now();
if (needle !== null) {
  while (!page.hasText(needle)) {
    if (Date.now() - startedAt >= waitMs) {
      throw new Error('Timed out waiting for text: ' + needle + ' after ' + Math.round(waitMs / 1000) + ' seconds.');
    }
    await __sleep(200);
  }
  return __finish('Text appeared: ' + needle + '.');
}
if (gone !== null) {
  while (page.hasText(gone)) {
    if (Date.now() - startedAt >= waitMs) {
      throw new Error('Timed out waiting for text to disappear: ' + gone + ' after ' + Math.round(waitMs / 1000) + ' seconds.');
    }
    await __sleep(200);
  }
  return __finish('Text disappeared: ' + gone + '.');
}
await __sleep(waitMs);
return __finish('Waited ' + Math.round(waitMs / 1000) + ' second(s).');`;

const buildEvaluatePageScript = ({
  functionText,
  selector,
}: {
  readonly functionText: string;
  readonly selector: string | undefined;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const source = ${scriptJson(functionText)};
const selector = ${scriptJson(selector ?? null)};
const fn = new Function('return (' + source + ')')();
if (typeof fn !== 'function') {
  throw new Error('The function argument must be a function: () => { ... } or (element) => { ... }.');
}
const element = selector === null ? undefined : __element(selector);
const output = await fn(element);
let stringified;
try { stringified = JSON.stringify(output); } catch (error) {
  throw new Error('The evaluated result was not JSON-serializable.');
}
if (stringified === undefined) { return __finish(null); }
return __finish(JSON.parse(stringified));`;

const buildClickPageScript = ({
  button,
  doubleClick,
  description,
  guardPlain = false,
  modifiers,
  selector,
}: {
  readonly button: string;
  readonly doubleClick: boolean;
  readonly description: string;
  readonly guardPlain?: boolean;
  readonly modifiers: readonly string[];
  readonly selector: string;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
${guardPlain ? SCRIPTING_SENSITIVE_GUARD_HELPER : ''}
const selector = ${scriptJson(selector)};
${guardPlain ? '__assertUniqueSelector(selector);' : ''}
const el = __element(selector);
${guardPlain ? '__assertPlainElement(el);' : ''}
el.scrollIntoView({ block: 'center', inline: 'center' });
const button = ${scriptJson(button)};
const buttonIndex = button === 'middle' ? 1 : (button === 'right' ? 2 : 0);
const flags = __modifiers(${scriptJson(modifiers)});
const pressed = buttonIndex === 0 ? 1 : (buttonIndex === 1 ? 4 : 2);
const base = Object.assign({ button: buttonIndex }, flags);
__mouse(el, 'pointerdown', Object.assign({}, base, { buttons: pressed }));
__mouse(el, 'mousedown', Object.assign({}, base, { buttons: pressed }));
__mouse(el, 'pointerup', Object.assign({}, base, { buttons: 0 }));
__mouse(el, 'mouseup', Object.assign({}, base, { buttons: 0 }));
__mouse(el, 'click', Object.assign({}, base, { buttons: 0, detail: 1 }));
if (${scriptJson(doubleClick)}) {
  __mouse(el, 'pointerdown', Object.assign({}, base, { buttons: pressed }));
  __mouse(el, 'mousedown', Object.assign({}, base, { buttons: pressed, detail: 2 }));
  __mouse(el, 'pointerup', Object.assign({}, base, { buttons: 0 }));
  __mouse(el, 'mouseup', Object.assign({}, base, { buttons: 0, detail: 2 }));
  __mouse(el, 'click', Object.assign({}, base, { buttons: 0, detail: 2 }));
  __mouse(el, 'dblclick', Object.assign({}, base, { buttons: 0, detail: 2 }));
}
return __finish('Clicked ' + ${scriptJson(description)} + ' with the ' + ${scriptJson(button)} + ' button.');`;

const buildTypePageScript = ({
  guardPlain = false,
  selector,
  slowly,
  submit,
  text,
}: {
  readonly guardPlain?: boolean;
  readonly selector: string;
  readonly slowly: boolean;
  readonly submit: boolean;
  readonly text: string;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
${guardPlain ? SCRIPTING_SENSITIVE_GUARD_HELPER : ''}
const selector = ${scriptJson(selector)};
const text = ${scriptJson(text)};
${guardPlain ? '__assertUniqueSelector(selector);' : ''}
const el = __element(selector);
${guardPlain ? '__assertPlainElement(el);' : ''}
el.scrollIntoView({ block: 'center' });
if (typeof el.focus === 'function') { el.focus(); }
${guardPlain ? '__assertPlainElement(el);' : ''}
const editable = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable === true;
if (!editable) { throw new Error('The matched element is not a fillable input: ' + selector); }
if (${scriptJson(slowly)}) {
  for (let index = 0; index < text.length; index += 1) {
    ${guardPlain ? '__assertPlainElement(el);' : ''}
    const character = text.charAt(index);
    if (el.isContentEditable === true) { el.textContent = (el.textContent || '') + character; }
    else { __fillElement(el, (el.value || '') + character); }
    el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: character }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: character }));
    await __sleep(20);
  }
} else {
  __fillElement(el, text);
}
let submitted = false;
if (${scriptJson(submit)}) {
  ${guardPlain ? '__assertPlainElement(el);' : ''}
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }));
  el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Enter' }));
  if (!(el instanceof HTMLTextAreaElement) && el.form !== null && el.form !== undefined) {
    try { el.form.requestSubmit(); submitted = true; } catch (error) { el.form.submit(); submitted = true; }
  }
}
return __finish('Typed into ' + selector + (submitted ? ' and pressed Enter.' : '.'));`;

const buildHoverPageScript = ({ selector }: { readonly selector: string }): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const el = __element(${scriptJson(selector)});
el.scrollIntoView({ block: 'center', inline: 'center' });
const flags = __modifiers([]);
__mouse(el, 'mouseover', flags);
__mouse(el, 'mouseenter', flags);
__mouse(el, 'mousemove', flags);
return __finish('Hovered over ' + ${scriptJson(selector)} + '.');`;

const SCRIPTING_DROP_PATHS_UNAVAILABLE_ERROR =
  'Browser drop with paths is not available in Firefox: the page cannot read local files. Pass data instead.';

const buildDropPageScript = ({
  data,
  selector,
}: {
  readonly data: Readonly<Record<string, string>>;
  readonly selector: string;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const el = __element(${scriptJson(selector)});
const data = ${scriptJson(data)};
const dataEntries = Object.entries(data);
if (dataEntries.length === 0) {
  throw new Error('At least one of "paths" or "data" must be provided.');
}
el.scrollIntoView({ block: 'center', inline: 'center' });
const rect = el.getBoundingClientRect();
const options = { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
const transfer = typeof DataTransfer === 'function' ? new DataTransfer() : null;
if (transfer !== null) {
  for (const entry of dataEntries) { transfer.setData(entry[0], entry[1]); }
}
if (transfer !== null && typeof DragEvent === 'function') {
  el.dispatchEvent(new DragEvent('dragenter', Object.assign({ dataTransfer: transfer }, options)));
  el.dispatchEvent(new DragEvent('dragover', Object.assign({ dataTransfer: transfer }, options)));
  el.dispatchEvent(new DragEvent('drop', Object.assign({ dataTransfer: transfer }, options)));
} else {
  __mouse(el, 'dragenter', options);
  __mouse(el, 'dragover', options);
  __mouse(el, 'drop', options);
}
return __finish('Dropped ' + dataEntries.length + ' data item(s) onto ' + ${scriptJson(selector)} + '.');`;

const buildFillFormPageScript = ({
  fields,
}: {
  readonly fields: readonly {
    readonly guardPlain?: boolean;
    readonly name: string;
    readonly selector: string;
    readonly type: string;
    readonly value: string | boolean;
  }[];
}): string => {
  const needsGuard = fields.some(field => field.guardPlain === true);

  return `${SCRIPTING_PAGE_PREAMBLE}
${needsGuard ? SCRIPTING_SENSITIVE_GUARD_HELPER : ''}
const fields = ${scriptJson(fields)};
const outcomes = [];
for (const field of fields) {
  if (field.guardPlain === true) { __assertUniqueSelector(field.selector); }
  const el = document.querySelector(field.selector);
  if (el === null) {
    outcomes.push(field.name + ': no element matches ' + field.selector);
    continue;
  }
  if (field.guardPlain === true) { __assertPlainElement(el); }
  try {
    if (field.type === 'checkbox' || field.type === 'radio') {
      if (Boolean(el.checked) !== Boolean(field.value)) { el.click(); }
      outcomes.push(field.name + ': ' + (el.checked ? 'checked' : 'unchecked'));
    } else if (field.type === 'combobox') {
      outcomes.push(field.name + ': selected ' + __selectOption(el, field.value));
    } else {
      __fillElement(el, String(field.value));
      outcomes.push(field.name + ': filled');
    }
  } catch (error) {
    outcomes.push(field.name + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}
return __finish('Filled ' + fields.length + ' field(s).\\n' + outcomes.join('\\n'));`;
};

const buildSelectOptionPageScript = ({
  guardPlain = false,
  selector,
  values,
}: {
  readonly guardPlain?: boolean;
  readonly selector: string;
  readonly values: readonly string[];
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
${guardPlain ? SCRIPTING_SENSITIVE_GUARD_HELPER : ''}
const selector = ${scriptJson(selector)};
${guardPlain ? '__assertUniqueSelector(selector);' : ''}
const el = __element(selector);
${guardPlain ? '__assertPlainElement(el);' : ''}
const values = ${scriptJson(values)};
if (!(el instanceof HTMLSelectElement)) { throw new Error('The matched element is not a select: ' + ${scriptJson(selector)}); }
const chosen = [];
for (const value of values) { chosen.push(__selectOption(el, value)); }
el.dispatchEvent(new Event('input', { bubbles: true }));
el.dispatchEvent(new Event('change', { bubbles: true }));
return __finish('Selected ' + chosen.join(', ') + '.');`;

const buildPressKeyPageScript = ({
  guardPlain = false,
  key,
}: {
  readonly guardPlain?: boolean;
  readonly key: string;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
${guardPlain ? SCRIPTING_SENSITIVE_GUARD_HELPER : ''}
const key = ${scriptJson(key)};
const parts = key.split('+');
const main = parts[parts.length - 1];
const flags = __modifiers(parts.slice(0, -1));
const known = /^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|F[1-9]|F1[0-2])$/u;
if (!known.test(main) && main.length !== 1) { throw new Error('Unknown key: ' + main); }
const active = document.activeElement || document.body;
if (active === null) { throw new Error('No element can receive the key.'); }
${guardPlain ? '__assertPlainFocused(active);' : ''}
const keyValue = main === 'Space' ? ' ' : main;
active.dispatchEvent(new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true, key: keyValue }, flags)));
active.dispatchEvent(new KeyboardEvent('keyup', Object.assign({ bubbles: true, key: keyValue }, flags)));
return __finish('Pressed ' + key + '.');`;

const buildNavigateBackPageScript = (): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
history.back();
return __finish('Went back one history entry.');`;

const buildResizePageScript = ({
  height,
  width,
}: {
  readonly height: number;
  readonly width: number;
}): string =>
  `${SCRIPTING_PAGE_PREAMBLE}
const width = ${scriptJson(width)};
const height = ${scriptJson(height)};
if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
  throw new Error('Resize needs positive, finite width and height.');
}
window.resizeTo(width, height);
return __finish('Resized the window to ' + width + 'x' + height + '.');`;

/** The caller a scripting tool runs for: its ref registry, and its read grants when it is an agent. */
/** The scripting frame a caller's last `browser_type` focused; `undefined` means the tab's own document. */
interface FocusedFrame {
  frameId: number | undefined;
}

interface ScriptingCallContext {
  /** The caller's focus for this tab; kept beside its refs so it outlives one call's view. */
  readonly callerKey: string;
  readonly refs: Map<string, BrowserToolRefEntry>;
  readonly scope?: BrowserToolCallScope | undefined;
}

const viewportScreenshotSchema = z.object({
  dataUrl: z.string(),
  devicePixelRatio: z.number(),
  height: z.number(),
  mediaType: z.string(),
  width: z.number(),
});

/** Runs one generated page script through the scripting API and unwraps the workflow-style envelope. */
const runScriptingPageScript = async ({
  expectedOrigin,
  frameId,
  script,
  scriptingApi,
  tabId,
  timeoutMs = SCRIPTING_ACTION_TIMEOUT_MS,
  world = 'ISOLATED',
}: {
  /** The origin the document must still have when the script starts; the script does not run anywhere else. */
  readonly expectedOrigin?: string;
  readonly frameId?: number;
  readonly script: string;
  readonly scriptingApi: BrowserScriptingApi | undefined;
  readonly tabId: number;
  readonly timeoutMs?: number;
  readonly world?: TabEvalWorld;
}): Promise<BrowserToolCallResult> => {
  if (scriptingApi === undefined) {
    return { error: 'Page scripting is unavailable in this browser.', ok: false };
  }

  const code = buildWorkflowPageCode(script, {}, false);
  const result = await evalInTabWithScripting({
    code,
    ...(expectedOrigin === undefined ? {} : { expectedOrigin }),
    ...(frameId === undefined ? {} : { frameId }),
    scriptingApi,
    skipSerializabilityCheck: true,
    tabId,
    timeoutMs,
    world,
  });

  if (!result.ok) {
    return { error: result.error, ok: false };
  }

  const parsed = scriptEnvelopeSchema.safeParse(result.value);

  if (!parsed.success) {
    return { error: 'The page action returned an invalid result.', ok: false };
  }

  const envelope: WorkflowScriptEnvelope = parsed.data;

  if (!envelope.ok) {
    return { error: envelope.error ?? 'The page action failed.', ok: false };
  }

  const workflowResult = workflowScriptResultSchema.safeParse(envelope.value);

  return { ok: true, value: workflowResult.success ? workflowResult.data.result : envelope.value };
};

const resolveScriptingTarget = (
  refs: ReadonlyMap<string, BrowserToolRefEntry>,
  target: string
):
  | {
      readonly description: string;
      readonly frameId: number | undefined;
      readonly kind: 'ok';
      readonly selector: string;
    }
  | { readonly error: string; readonly kind: 'error' } => {
  const ref = parseRef(target);

  if (ref === undefined) {
    return { description: target, frameId: undefined, kind: 'ok', selector: target };
  }

  const entry = refs.get(ref);

  if (entry?.selector === undefined) {
    return { error: STALE_REF_ERROR, kind: 'error' };
  }

  return {
    description: `ref=${ref}`,
    frameId: entry.frameId,
    kind: 'ok',
    selector: entry.selector,
  };
};

const browserToolTargetArgsSchema = z.object({ target: z.string().min(1) });
const browserToolSnapshotArgsSchema = z.object({
  boxes: z.boolean().optional(),
  depth: z.number().int().nonnegative().optional(),
  filename: z.string().optional(),
  target: z.string().optional(),
});
const browserToolFindArgsSchema = z.object({
  depth: z.number().int().nonnegative().optional(),
  regex: z.string().optional(),
  target: z.string().optional(),
  text: z.string().optional(),
});
const browserToolWaitForArgsSchema = z.object({
  text: z.string().optional(),
  textGone: z.string().optional(),
  time: z.number().nonnegative().optional(),
});
const browserToolEvaluateArgsSchema = z.object({
  element: z.string().optional(),
  filename: z.string().optional(),
  function: z.string().min(1),
  target: z.string().optional(),
});
const browserToolClickArgsSchema = z.object({
  button: z.enum(['left', 'middle', 'right']).optional(),
  doubleClick: z.boolean().optional(),
  element: z.string().optional(),
  modifiers: z.array(z.string()).optional(),
  target: z.string().min(1),
});
const browserToolTypeArgsSchema = z.object({
  element: z.string().optional(),
  slowly: z.boolean().optional(),
  submit: z.boolean().optional(),
  target: z.string().min(1),
  text: z.string(),
});
const browserToolDropArgsSchema = z.object({
  data: z.record(z.string(), z.string()).optional(),
  paths: dropPathsSchema.optional(),
  target: dropTargetSchema,
});
const browserToolFillFormArgsSchema = z.object({
  fields: z.array(
    z.object({
      name: z.string(),
      target: z.string().min(1),
      type: z.string(),
      value: z.union([z.string(), z.number(), z.boolean()]).optional(),
    })
  ),
});
const browserToolSelectOptionArgsSchema = z.object({
  target: z.string().min(1),
  values: z.array(z.string()).min(1),
});
const browserToolPressKeyArgsSchema = z.object({ key: z.string().min(1) });
const browserToolNavigateArgsSchema = z.object({ url: z.string().min(1) });
const browserToolResizeArgsSchema = z.object({ height: z.number(), width: z.number() });
const browserToolConsoleMessagesArgsSchema = z.object({
  all: z.boolean().optional(),
  level: z.enum(['debug', 'error', 'info', 'warning']).optional(),
});
const browserToolHandleDialogArgsSchema = z.object({
  accept: z.boolean(),
  promptText: z.string().optional(),
});
const browserToolNetworkRequestArgsSchema = z.object({
  number: z.number().int().positive().optional(),
  part: z.enum(['body', 'request', 'response']).optional(),
  requestId: z.string().optional(),
});
const browserToolScreenshotArgsSchema = z.object({
  filename: z.string().optional(),
  fullPage: z.boolean().optional(),
  target: z.string().optional(),
  type: z.enum(['jpeg', 'png', 'webp']).optional(),
});
const MAX_SCRIPTING_SNAPSHOT_DEPTH = 10_000;
const scriptingSnapshotLineSchema = z.object({
  attributes: z.string().optional(),
  box: z.string().optional(),
  depth: z.number().int().nonnegative().max(MAX_SCRIPTING_SNAPSHOT_DEPTH),
  name: z.string(),
  ref: z.string().optional(),
  role: z.string(),
  textLeaf: z.boolean().optional(),
});
const browserToolSnapshotResultSchema = z.object({
  frames: z
    .array(
      z.object({
        depth: z.number().int().nonnegative().max(MAX_SCRIPTING_SNAPSHOT_DEPTH),
        line: z.number(),
        owner: z.number(),
        ref: z.string().optional(),
      })
    )
    .default([]),
  lines: z.array(scriptingSnapshotLineSchema),
  nextRef: z.number(),
  origin: z.string().optional(),
  refs: z.array(z.object({ ref: z.string(), selector: z.string() })),
  truncated: z.boolean().optional(),
  url: z.string().optional(),
});

const toAriaSnapshotLine = (
  line: z.infer<typeof browserToolSnapshotResultSchema>['lines'][number]
): BrowserAriaSnapshotLine => ({
  depth: line.depth,
  name: line.name,
  role: line.role,
  ...(line.attributes === undefined ? {} : { attributes: line.attributes }),
  ...(line.box === undefined ? {} : { box: line.box }),
  ...(line.ref === undefined ? {} : { ref: line.ref }),
  ...(line.textLeaf === undefined ? {} : { textLeaf: line.textLeaf }),
});

/** `maxLines` holds here as well as in the page: the page that built this answer can ignore the cap it was given. */
const parseScriptingSnapshotResult = (value: unknown, maxLines: number) => {
  const parsed = browserToolSnapshotResultSchema.safeParse(value);

  if (!parsed.success) {
    return;
  }

  const lines = parsed.data.lines.slice(0, maxLines).map(line => toAriaSnapshotLine(line));

  return {
    ...parsed.data,
    lines,
    truncated: parsed.data.truncated === true || parsed.data.lines.length > maxLines,
  };
};
const networkBodySchema = z.object({
  base64Encoded: z.boolean().optional(),
  body: z.string(),
});

const downloadWillBeginSchema = z.object({
  guid: z.string().optional(),
  suggestedFilename: z.string().optional(),
  url: z.string().optional(),
});

/**
 * CDP methods that back a tool Firefox cannot express, so a handler that still
 * calls the debugger path fails by the tool's name instead of a bare method.
 */
const SCRIPTING_UNSUPPORTED_METHOD_TOOLS = new Map<string, string>([
  ['DOM.setFileInputFiles', 'browser_file_upload'],
  ['Network.enable', 'browser_network_requests'],
  ['Network.getResponseBody', 'browser_network_request'],
  ['Page.handleJavaScriptDialog', 'browser_handle_dialog'],
  ['Page.setInterceptFileChooserEnabled', 'browser_file_upload'],
]);

/** Console severity, so a requested level includes every more severe one. */
const CONSOLE_LEVEL_SEVERITY = new Map<string, number>([
  ['debug', 0],
  ['error', 3],
  ['info', 1],
  ['log', 1],
  ['warning', 2],
]);

const formatConsoleMessages = (
  messages: readonly BrowserConsoleMessage[],
  level: 'debug' | 'error' | 'info' | 'warning'
): string => {
  const minimum = CONSOLE_LEVEL_SEVERITY.get(level) ?? 0;
  const lines = messages
    .filter(message => (CONSOLE_LEVEL_SEVERITY.get(message.level) ?? 1) >= minimum)
    .map(message => `[${message.level}] ${message.text}`);

  return lines.length === 0 ? 'No console messages.' : lines.join('\n');
};

const formatNetworkRequests = (requests: readonly BrowserNetworkRequest[]): string => {
  if (requests.length === 0) {
    return 'No network requests.';
  }

  return requests
    .map((request, index) => {
      const status = request.status === undefined ? '' : ` ${String(request.status)}`;

      return `${String(index + 1)}. ${request.method ?? 'GET'} ${redactSensitiveUrl(request.url)}${status}`;
    })
    .join('\n');
};

const formatNetworkRequestDetail = (request: BrowserNetworkRequest): string => {
  const lines: string[] = [`${request.method ?? 'GET'} ${redactSensitiveUrl(request.url)}`];

  if (request.status !== undefined) {
    lines.push(`status: ${String(request.status)} ${request.statusText ?? ''}`.trim());
  }
  if (request.failure !== undefined) {
    lines.push(`failure: ${request.failure}`);
  }
  if (request.mimeType !== undefined) {
    lines.push(`mimeType: ${request.mimeType}`);
  }
  if (request.requestHeaders !== undefined) {
    lines.push(
      `request headers: ${JSON.stringify(redactSensitiveHeaders(request.requestHeaders))}`
    );
  }
  if (request.responseHeaders !== undefined) {
    lines.push(
      `response headers: ${JSON.stringify(redactSensitiveHeaders(request.responseHeaders))}`
    );
  }
  if (request.postData !== undefined) {
    lines.push(`request body: ${redactSensitiveBody(request.postData) ?? request.postData}`);
  }

  return lines.join('\n');
};

interface MutableNetworkRequestMeta {
  committed?: boolean;
  loaderId?: string;
}

interface MutableNetworkRequest {
  failure?: string;
  finishedAt?: number;
  frameId?: string;
  method?: string;
  mimeType?: string;
  postData?: string;
  requestHeaders?: Record<string, string>;
  requestId: string;
  resourceType?: string;
  responseHeaders?: Record<string, string>;
  startedAt?: number;
  status?: number;
  statusText?: string;
  url: string;
}

export const createBrowserToolSession = ({
  debuggerApi,
  ownedTab,
  scriptingApi,
  tabId,
  tabsApi,
}: {
  /**
   * `chrome.debugger` when the browser has it (Chrome). Absent on Firefox,
   * which selects the scripting backend.
   */
  readonly debuggerApi?: ChromeDebuggerApi | undefined;
  /**
   * Whether the runtime still vouches for this tab as one it opened: such a
   * tab starts at `about:blank`, whose url the browser withholds without the
   * `tabs` permission, so the precheck cannot judge it and the attach reports
   * an unreachable page instead. A function, because the voucher ends with the
   * tab's first document.
   */
  readonly ownedTab?: (() => boolean) | undefined;
  /** `chrome.scripting`/`browser.scripting`; the scripting backend's way to reach the page. */
  readonly scriptingApi?: BrowserScriptingApi | undefined;
  readonly tabId: number;
  readonly tabsApi: BrowserTabsApi & BrowserToolTabsApi;
}): BrowserToolSession => {
  /**
   * Hard platform split, the same one the eval path in `tab-debugger.ts`
   * makes: without `chrome.debugger` there is no CDP, so every page effect
   * runs through `browser.scripting.executeScript` in the MAIN world.
   */
  const backend: BrowserToolBackend = debuggerApi === undefined ? 'scripting' : 'debugger';
  const target: ChromeDebuggerTarget = { tabId };
  const viewportState: BrowserToolViewportState = { tabId };
  const consoleBuffer: BrowserConsoleMessage[] = [];
  const downloadBuffer: BrowserToolDownload[] = [];
  // Listeners a still-armed guard registered for the announcement itself, not the buffer it drains.
  const downloadListeners = new Set<(download: BrowserToolDownload) => void>();
  // Listeners a live response interceptor registered for the pauses it must answer, one per armed interceptor.
  const fetchPauseListeners = new Set<(params: Record<string, unknown> | undefined) => void>();
  const networkById = new Map<string, MutableNetworkRequest>();
  // Internal navigation metadata stays out of BrowserNetworkRequest values handed to callers.
  const networkMetaById = new Map<string, MutableNetworkRequestMeta>();
  // Loader ids and frame ids from documents that already navigated away or detached: their late requests are ignored.
  const retiredLoaderIds = new Set<string>();
  const retiredFrameIds = new Set<string>();
  // Each frame's current committed document loader id, so a main-frame commit retires every frame it replaces.
  const frameLoaderIds = new Map<string, string>();
  // Loader ids seen on in-flight frame requests: a request can name a navigation that never commits, so these stay tracked without replacing the committed loader until a commit or detach retires them.
  const observedFrameLoaderIds = new Map<string, Set<string>>();
  // Loader ids, frame ids, and per-frame committed loaders that belonged to each replaced main-frame document, so a bfcache restore can reactivate them.
  const retiredDocumentIds = new Map<
    string,
    {
      readonly frameIds: Set<string>;
      readonly frameLoaderIds: ReadonlyMap<string, string>;
      readonly loaderIds: Set<string>;
    }
  >();
  let mainFrameLoaderId: string | undefined = undefined;
  // Refs belong to a caller, not a tab: two side-panel conversations (or a workflow and a panel) must not invalidate each other's snapshots.
  const refsByCaller = new Map<string, Map<string, BrowserToolRefEntry>>();
  const defaultRefs = new Map<string, BrowserToolRefEntry>();
  let attached = false;
  let disposed = false;
  let focusEmulated = false;
  // The capture waiting on a screencast frame, so an event that arrives between commands is delivered.
  // Keyed by its own attempt: a capture that has given up may not answer, clear or stop a newer capture's frame.
  let pendingScreencastFrame:
    | {
        readonly attempt: number;
        readonly resolve: (params: Record<string, unknown> | undefined) => void;
      }
    | undefined = undefined;
  // The capture whose screencast is running: only it may stop the screencast.
  let screencastOwner: number | undefined = undefined;
  let screencastAttempt = 0;
  let attachPromise: Promise<void> | undefined = undefined;
  let releasePromise: Promise<void> | undefined = undefined;
  // Operations currently using this session: a background attach release must leave the attachment alone while one runs.
  let activeOperations = 0;
  const trackOperation = async <Result>(task: () => Promise<Result>): Promise<Result> => {
    activeOperations += 1;

    try {
      return await task();
    } finally {
      activeOperations -= 1;
    }
  };
  // Bumped by every Debugger.detach for this tab, so an attach in flight can tell that the debugger it just acquired is gone.
  let detachCount = 0;
  let documentNodeId: number | undefined = undefined;
  let dialog: BrowserToolDialog | undefined = undefined;
  // Calls racing their page action against a dialog: the action that opened one is not answered until it is closed.
  const dialogListeners = new Set<(opened: BrowserToolDialog) => void>();
  // Navigation waits listening for top-level Page load events; the session does no waiting itself.
  const pageLoadListeners = new Set<(event: BrowserToolPageLoadEvent) => void>();
  // Monotonic ref numbering for scripting snapshots, so refs stay e1, e2, ... rather than restarting per snapshot.
  let scriptingRefCount = 0;
  // `(child session, Runtime.executionContextId)` → frame id, so a console entry can be attributed to its frame without colliding across renderers.
  const frameIdByExecutionContext = new Map<string, string>();
  const executionContextKey = (sessionId: string | undefined, executionContextId: number): string =>
    `${sessionId ?? ''}\u0000${String(executionContextId)}`;
  const clearFrameExecutionContexts = (sessionId: string | undefined): void => {
    if (sessionId === undefined) {
      frameIdByExecutionContext.clear();
      return;
    }

    const prefix = `${sessionId}\u0000`;

    for (const key of frameIdByExecutionContext.keys()) {
      if (key.startsWith(prefix)) {
        frameIdByExecutionContext.delete(key);
      }
    }
  };
  // One isolated world per top-level document for workflow evals; reusing it keeps CDP worlds from accumulating across evals.
  const isolatedWorld: TabIsolatedWorldCache = { executionContextId: undefined };
  const pendingProbeWorldDisposals = new Map<number, Promise<void>>();
  let nextProbeWorldDisposalId = 0;
  // Per-frame isolated worlds for agent probes, shared by every caller view of this tab.
  const probeWorlds = createIsolatedWorldCache({
    onDiscard: entry => {
      if (debuggerApi === undefined || disposed) {
        return;
      }

      const commandTarget =
        entry.sessionId === undefined ? target : { ...target, sessionId: entry.sessionId };
      const disposalId = nextProbeWorldDisposalId;
      nextProbeWorldDisposalId += 1;
      let settled = false;
      const disposal = (async () => {
        try {
          // The dialog guard refuses while a dialog blocks the renderer and stops waiting if one opens, so cleanup cannot hold the detach.
          await pageCommand(
            'Runtime.evaluate',
            {
              contextId: entry.executionContextId,
              expression: DISPOSE_HIDDEN_TEXT_STATE_EXPRESSION,
              returnByValue: true,
            },
            commandTarget,
            PROBE_WORLD_DISPOSAL_TIMEOUT_MS
          );
        } catch {
          // The world is gone, its page-side observer with it, the renderer took a dialog, or the bound elapsed.
        } finally {
          settled = true;
          pendingProbeWorldDisposals.delete(disposalId);
        }
      })();

      if (!settled) {
        pendingProbeWorldDisposals.set(disposalId, disposal);
      }
    },
  });
  // Out-of-process iframes auto-attached under this tab, keyed by frame id (for an OOPIF the frame id is the target id). `Page.getFrameTree` omits them, so this map is the tab's only record of them.
  const childFrames = new Map<string, BrowserToolChildFrame>();
  /** Each frame's security origin, as `Page.frameNavigated` reports it: the browser's own inheritance. */
  const frameOrigins = new Map<string, string>();
  // The tab's main frame id, learned from `Page.frameNavigated`. A `Document` request in this frame is a page load.
  let mainFrameId: string | undefined = undefined;
  // The current top-level document's origin, from the browser or the tab URL; `all: true` console reads stop at a cross-origin navigation.
  let mainDocumentOrigin: string | undefined = undefined;
  // Console messages pushed since the last top-level navigation, for `all: false`.
  let consoleMessagesSinceNavigation = 0;
  let webMcpDiscovery: { documentId: string; tools: readonly WebMcpToolDescriptor[] } | undefined =
    undefined;

  // The frame each caller's last successful `browser_type` focused, so its next `browser_press_key` types there. It lives beside the caller's refs because a view is rebuilt per call.
  const focusedFrames = new Map<string, FocusedFrame>();

  const callerFocus = (callerKey: string): FocusedFrame => {
    const existing = focusedFrames.get(callerKey);

    if (existing !== undefined) {
      return existing;
    }

    const created: FocusedFrame = { frameId: undefined };
    focusedFrames.set(callerKey, created);
    return created;
  };

  const callerRefs = (callerKey: string): Map<string, BrowserToolRefEntry> => {
    const existing = refsByCaller.get(callerKey);

    if (existing !== undefined) {
      return existing;
    }

    const created = new Map<string, BrowserToolRefEntry>();
    refsByCaller.set(callerKey, created);
    return created;
  };

  const clearRefs = (): void => {
    defaultRefs.clear();
    // A caller view holds its own map by reference, so clear each one before dropping it: a view bound before the navigation must not keep resolving a ref of the old document.
    for (const refs of refsByCaller.values()) {
      refs.clear();
    }
    refsByCaller.clear();
    // A new document has no focus to inherit: the next press belongs to the tab's own document until a type focuses a frame again.
    focusedFrames.clear();
  };

  const clearState = (): void => {
    consoleBuffer.length = 0;
    consoleMessagesSinceNavigation = 0;
    frameIdByExecutionContext.clear();
    networkById.clear();
    networkMetaById.clear();
    retiredLoaderIds.clear();
    retiredFrameIds.clear();
    frameLoaderIds.clear();
    observedFrameLoaderIds.clear();
    retiredDocumentIds.clear();
    mainFrameLoaderId = undefined;
    mainFrameId = undefined;
    mainDocumentOrigin = undefined;
    childFrames.clear();
    frameOrigins.clear();
    isolatedWorld.executionContextId = undefined;
    probeWorlds.invalidate();
    clearRefs();
    documentNodeId = undefined;
    dialog = undefined;
    webMcpDiscovery = undefined;
  };

  // A navigation replaces the document, so the cached root node id, the snapshot refs and the WebMCP discovery of the previous document are stale for every caller; drop them instead of querying, or binding a call to, the old document.
  const invalidateDocument = (options?: { readonly clearConsole?: boolean }): void => {
    documentNodeId = undefined;
    consoleMessagesSinceNavigation = 0;

    if (options?.clearConsole === true) {
      consoleBuffer.length = 0;
    }

    webMcpDiscovery = undefined;
    isolatedWorld.executionContextId = undefined;
    probeWorlds.invalidate();
    clearRefs();
  };

  const pushConsoleMessage = (message: BrowserConsoleMessage): void => {
    consoleBuffer.push(message);
    consoleMessagesSinceNavigation += 1;

    while (consoleBuffer.length > MAX_BROWSER_TOOL_CONSOLE_MESSAGES) {
      consoleBuffer.shift();
    }
  };

  /**
   * Console messages since the latest top-level navigation by default, or the
   * whole retained buffer for `all: true`. Scoping uses the trusted navigation
   * boundary rather than an in-page timing value the page could spoof.
   */
  const readConsoleMessages = (options?: { readonly all?: boolean }): BrowserConsoleMessage[] => {
    if (options?.all === true) {
      return [...consoleBuffer];
    }

    const count = Math.min(consoleMessagesSinceNavigation, consoleBuffer.length);

    return consoleBuffer.slice(consoleBuffer.length - count);
  };

  const handleConsoleApiCalled = (
    params: Record<string, unknown> | undefined,
    sessionId: string | undefined
  ): void => {
    const parsed = consoleApiCalledParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { args, executionContextId, timestamp, type } = parsed.data;
    const frameId =
      executionContextId === undefined
        ? undefined
        : frameIdByExecutionContext.get(executionContextKey(sessionId, executionContextId));

    pushConsoleMessage({
      ...(frameId === undefined ? {} : { frameId }),
      level: type ?? 'log',
      text: truncateText((args ?? []).map(argument => remoteObjectText(argument)).join(' ')),
      ...(timestamp === undefined ? {} : { timestamp }),
    });
  };

  const handleExecutionContextCreated = (
    params: Record<string, unknown> | undefined,
    sessionId: string | undefined
  ): void => {
    const parsed = executionContextCreatedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const frameId = parsed.data.context.auxData?.frameId;

    if (frameId !== undefined) {
      frameIdByExecutionContext.set(
        executionContextKey(sessionId, parsed.data.context.id),
        frameId
      );
    }
  };

  const handleExecutionContextDestroyed = (
    params: Record<string, unknown> | undefined,
    sessionId: string | undefined
  ): void => {
    const parsed = executionContextDestroyedParamsSchema.safeParse(params);

    if (parsed.success) {
      frameIdByExecutionContext.delete(
        executionContextKey(sessionId, parsed.data.executionContextId)
      );

      if (
        sessionId === undefined &&
        isolatedWorld.executionContextId === parsed.data.executionContextId
      ) {
        isolatedWorld.executionContextId = undefined;
      }

      probeWorlds.invalidateContext(parsed.data.executionContextId, sessionId);
    }
  };

  const handleLogEntryAdded = (params: Record<string, unknown> | undefined): void => {
    const parsed = logEntryAddedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { entry } = parsed.data;
    // The entry names no frame, but a failed load names its request, and that belongs to one.
    const frameId =
      entry.networkRequestId === undefined
        ? undefined
        : networkById.get(entry.networkRequestId)?.frameId;

    pushConsoleMessage({
      ...(frameId === undefined ? {} : { frameId }),
      // The request is no longer known, so neither is the frame that made it.
      ...(entry.networkRequestId !== undefined && frameId === undefined
        ? { frameUnknown: true }
        : {}),
      level: entry.level ?? 'log',
      text: truncateText(entry.text),
      ...(entry.timestamp === undefined ? {} : { timestamp: entry.timestamp }),
      ...(entry.url === undefined ? {} : { url: entry.url }),
    });
  };

  const getOrCreateNetworkRequest = (requestId: string, url: string): MutableNetworkRequest => {
    const existing = networkById.get(requestId);

    if (existing !== undefined) {
      return existing;
    }

    const created: MutableNetworkRequest = { requestId, url };

    networkById.set(requestId, created);
    networkMetaById.set(requestId, {});

    while (networkById.size > MAX_BROWSER_TOOL_NETWORK_REQUESTS) {
      const oldestKey = networkById.keys().next().value;

      if (oldestKey === undefined) {
        break;
      }

      networkById.delete(oldestKey);
      networkMetaById.delete(oldestKey);
    }

    return created;
  };

  const rememberBoundedId = (ids: Set<string>, value: string): void => {
    ids.delete(value);
    ids.add(value);

    while (ids.size > MAX_BROWSER_TOOL_RETIRED_ID_COUNT) {
      const oldest = ids.values().next().value;

      if (oldest === undefined) {
        break;
      }

      ids.delete(oldest);
    }
  };

  const retireLoaderId = (loaderId: string | undefined): void => {
    if (loaderId !== undefined) {
      rememberBoundedId(retiredLoaderIds, loaderId);
    }
  };

  // Records a request's loader id without replacing the frame's committed loader: a pending navigation request may never commit.
  const rememberObservedFrameLoaderId = (frameId: string, loaderId: string): void => {
    let observed = observedFrameLoaderIds.get(frameId);

    if (observed === undefined) {
      observed = new Set<string>();
      observedFrameLoaderIds.set(frameId, observed);
    }

    rememberBoundedId(observed, loaderId);
  };

  const retireFrameLoaderIds = (frameId: string, keepLoaderId?: string): void => {
    const committed = frameLoaderIds.get(frameId);

    if (committed !== undefined && committed !== keepLoaderId) {
      retireLoaderId(committed);
    }

    frameLoaderIds.delete(frameId);

    const observed = observedFrameLoaderIds.get(frameId);

    if (observed !== undefined) {
      for (const loaderId of observed) {
        if (loaderId !== keepLoaderId) {
          retireLoaderId(loaderId);
        }
      }

      observedFrameLoaderIds.delete(frameId);
    }
  };

  // A committed navigation replaces a frame's own document loader ids; only then are the previous ones retired.
  const commitFrameLoaderId = (frameId: string, loaderId: string | undefined): void => {
    retireFrameLoaderIds(frameId, loaderId);

    if (loaderId === undefined) {
      return;
    }

    retiredLoaderIds.delete(loaderId);
    frameLoaderIds.set(frameId, loaderId);
  };

  /**
   * A child frame now shows another document. Unless that document has the
   * origin of the one before it, the frame's buffered entries go: a grant for
   * the new origin says nothing about what the old one logged and requested.
   * The requests that loaded the new document stay. A console entry that names
   * no frame is judged by its url's origin, so one that names either origin goes
   * as well, unless the tab's own document can have written it. The ones that
   * stay can still be this frame's, whatever url they name, so they are marked.
   */
  const replaceFrameDocument = (
    frameId: string,
    next: {
      readonly loaderId: string | undefined;
      readonly origin: string | undefined;
      readonly sameOrigin: boolean;
    }
  ): void => {
    for (const [requestId, request] of networkById) {
      if (request.frameId === frameId) {
        const meta = networkMetaById.get(requestId);

        if (meta !== undefined && next.loaderId !== undefined && meta.loaderId === next.loaderId) {
          meta.committed = true;
        } else if (!next.sameOrigin) {
          networkById.delete(requestId);
          networkMetaById.delete(requestId);
        }
      }
    }

    if (next.sameOrigin) {
      return;
    }

    const mainOrigin =
      mainDocumentOrigin ??
      normalizeDocumentOrigin(
        mainFrameId === undefined ? undefined : frameOrigins.get(mainFrameId)
      );
    const frameSpans = new Set([normalizeDocumentOrigin(frameOrigins.get(frameId)), next.origin]);
    const outlivesFrame = (message: BrowserConsoleMessage): boolean => {
      if (message.frameId !== undefined) {
        return message.frameId !== frameId;
      }

      const origin = toBrowserOrigin(message.url);

      return origin === undefined || origin === mainOrigin || !frameSpans.has(origin);
    };
    const survivorsOf = (
      messages: readonly BrowserConsoleMessage[]
    ): readonly BrowserConsoleMessage[] => {
      const survivors: BrowserConsoleMessage[] = [];

      for (const message of messages) {
        if (outlivesFrame(message)) {
          survivors.push(
            message.frameId === undefined ? { ...message, frameUnknown: true } : message
          );
        }
      }

      return survivors;
    };
    const earlier = consoleBuffer.length - readConsoleMessages().length;
    const keptEarlier = survivorsOf(consoleBuffer.slice(0, earlier));
    const keptSince = survivorsOf(consoleBuffer.slice(earlier));

    consoleBuffer.splice(0, consoleBuffer.length, ...keptEarlier, ...keptSince);
    consoleMessagesSinceNavigation = keptSince.length;
  };

  /**
   * The loader of a frame's newest document request no commit has claimed yet: the document a process swap brings in.
   * A newest request that names no loader leaves it unknown: an older request can be of a navigation that never landed.
   */
  const pendingFrameLoaderId = (frameId: string): string | undefined => {
    let pending: string | undefined = undefined;

    for (const [requestId, request] of networkById) {
      const meta = networkMetaById.get(requestId);

      if (
        request.frameId === frameId &&
        request.resourceType === 'Document' &&
        request.failure === undefined &&
        meta?.committed !== true
      ) {
        pending = meta?.loaderId;
      }
    }

    return pending;
  };

  // Loader ids are globally unique, so a retired loader is ignored regardless of which frame id accompanies a late event (including no frame id, an old frame after a swap, or a detached frame).
  const isRetiredLoader = (loaderId: string | undefined): boolean =>
    loaderId !== undefined && retiredLoaderIds.has(loaderId);

  const retireFrame = (frameId: string | undefined): void => {
    if (frameId === undefined) {
      return;
    }

    retireFrameLoaderIds(frameId);

    for (const [requestId, request] of networkById) {
      if (request.frameId === frameId) {
        retireLoaderId(networkMetaById.get(requestId)?.loaderId);
      }
    }

    // A main-frame detach belongs to the document being replaced; its loader retires above and the next frame navigation names the replacement.
    if (frameId !== mainFrameId) {
      rememberBoundedId(retiredFrameIds, frameId);
    }
  };

  const handleRequestWillBeSent = (params: Record<string, unknown> | undefined): void => {
    const parsed = requestWillBeSentParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { frameId, request, requestId, timestamp, type } = parsed.data;
    const loaderId = normalizeLoaderId(parsed.data.loaderId);

    if (frameId !== undefined && retiredFrameIds.has(frameId)) {
      return;
    }

    if (isRetiredLoader(loaderId)) {
      return;
    }

    const entry = getOrCreateNetworkRequest(requestId, request.url ?? '');

    if (loaderId !== undefined) {
      if (frameId !== undefined) {
        rememberObservedFrameLoaderId(frameId, loaderId);
      }

      const meta = networkMetaById.get(requestId);

      if (meta !== undefined) {
        meta.loaderId = loaderId;
      }
    }

    if (request.url !== undefined) {
      entry.url = request.url;
    }
    if (frameId !== undefined) {
      entry.frameId = frameId;
    }
    if (request.method !== undefined) {
      entry.method = request.method;
    }
    if (request.headers !== undefined) {
      entry.requestHeaders = toHeaderRecord(request.headers);
    }
    if (request.postData !== undefined) {
      entry.postData = truncateText(request.postData);
    }
    if (type !== undefined) {
      entry.resourceType = type;
    }
    if (timestamp !== undefined) {
      entry.startedAt = timestamp;
    }
  };

  const handleResponseReceived = (params: Record<string, unknown> | undefined): void => {
    const parsed = responseReceivedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { requestId, response, type } = parsed.data;
    const entry = networkById.get(requestId);

    if (entry === undefined) {
      return;
    }

    if (response.url !== undefined) {
      entry.url = response.url;
    }
    if (response.status !== undefined) {
      entry.status = response.status;
    }
    if (response.statusText !== undefined) {
      entry.statusText = response.statusText;
    }
    if (response.headers !== undefined) {
      entry.responseHeaders = toHeaderRecord(response.headers);
    }
    if (response.mimeType !== undefined) {
      entry.mimeType = response.mimeType;
    }
    if (type !== undefined) {
      entry.resourceType = type;
    }
  };

  const handleLoadingFinished = (params: Record<string, unknown> | undefined): void => {
    const parsed = loadingFinishedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { requestId, timestamp } = parsed.data;
    const entry = networkById.get(requestId);

    if (entry === undefined) {
      return;
    }

    if (timestamp !== undefined) {
      entry.finishedAt = timestamp;
    }
  };

  const handleLoadingFailed = (params: Record<string, unknown> | undefined): void => {
    const parsed = loadingFailedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { errorText, requestId, timestamp } = parsed.data;
    const entry = networkById.get(requestId);

    if (entry === undefined) {
      return;
    }

    if (errorText !== undefined) {
      entry.failure = errorText;
    }
    if (timestamp !== undefined) {
      entry.finishedAt = timestamp;
    }
  };

  /**
   * The last main-frame `Document` request starts the current page load. A
   * subframe's `Document` request (`frameId` differs from the main frame) never
   * moves the boundary, so a page with iframes keeps its main document and its
   * numbering. Before the first observed main-frame navigation the whole buffer
   * is the current load (the session attached mid-load).
   */
  const networkRequestsSinceLoad = (): BrowserNetworkRequest[] => {
    const requests = [...networkById.values()];

    if (mainFrameId === undefined) {
      return requests;
    }

    let startIndex = 0;

    for (const [index, request] of requests.entries()) {
      if (request.resourceType === 'Document' && request.frameId === mainFrameId) {
        startIndex = index;
      }
    }

    return requests.slice(startIndex);
  };

  /** One frame of a `Page.getFrameTree` answer: its id, its origin, and the frames it holds. */
  const recordFrameTree = (tree: z.infer<typeof frameTreeLevelSchema>): void => {
    if (tree.frame.securityOrigin !== undefined) {
      frameOrigins.set(tree.frame.id, tree.frame.securityOrigin);
    }

    for (const child of tree.childFrames ?? []) {
      const nested = frameTreeLevelSchema.safeParse(child);

      if (nested.success) {
        recordFrameTree(nested.data);
      }
    }
  };

  /** Records every frame's security origin from one `Page.getFrameTree` answer, at any depth. */
  const recordFrameOrigins = (
    answer: Record<string, unknown> | undefined,
    isTopLevel = false
  ): void => {
    const parsed = frameTreeResponseSchema.safeParse(answer);

    if (parsed.success) {
      // A child session's tree is rooted at the child frame; only the tab's own tree names the main frame.
      if (isTopLevel) {
        mainFrameId = parsed.data.frameTree.frame.id;
      }

      recordFrameTree(parsed.data.frameTree);

      if (isTopLevel) {
        const origin = normalizeDocumentOrigin(frameOrigins.get(parsed.data.frameTree.frame.id));

        if (origin !== undefined) {
          mainDocumentOrigin = origin;
        }
      }
    }
  };

  const handleDialogOpening = (params: Record<string, unknown> | undefined): void => {
    const parsed = javascriptDialogOpeningParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { defaultPrompt, frameId, message, type, url } = parsed.data;
    const origin = frameId === undefined ? undefined : frameOrigins.get(frameId);

    const opened: BrowserToolDialog = {
      // The page writes this text and every other bounded page text has the same cap: a dialog cannot flood the model.
      message: truncateText(message ?? ''),
      type: type ?? 'alert',
      ...(defaultPrompt === undefined ? {} : { defaultValue: truncateText(defaultPrompt) }),
      ...(frameId === undefined ? {} : { frameId }),
      ...(origin === undefined ? {} : { origin }),
      ...(url === undefined ? {} : { url }),
    };

    dialog = opened;

    for (const listener of dialogListeners) {
      listener(opened);
    }
  };

  // Only a main-frame navigation replaces the document; a subframe navigation leaves the main document's node ids valid and its network boundary untouched.
  const handleFrameNavigated = (
    params: Record<string, unknown> | undefined,
    sessionId: string | undefined
  ): void => {
    const parsed = frameNavigatedParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    const { frame } = parsed.data;
    const frameLoaderId = normalizeLoaderId(frame.loaderId);

    if (frame.id !== undefined) {
      retiredFrameIds.delete(frame.id);
    }

    // Read the outgoing document's origin before this event replaces the frame tree.
    const previousOrigin =
      mainDocumentOrigin ??
      normalizeDocumentOrigin(
        mainFrameId === undefined ? undefined : frameOrigins.get(mainFrameId)
      );

    if (frame.id !== undefined && (sessionId !== undefined || frame.parentId !== undefined)) {
      const origin = normalizeDocumentOrigin(frame.securityOrigin) ?? toBrowserOrigin(frame.url);

      replaceFrameDocument(frame.id, {
        loaderId: frameLoaderId,
        origin,
        sameOrigin: sameDocumentOrigin(normalizeDocumentOrigin(frameOrigins.get(frame.id)), origin),
      });
    }

    if (frame.id !== undefined) {
      if (frame.securityOrigin === undefined) {
        // The origin of the document that left says nothing about this one, and a url does not prove one: the next change counts as cross-origin.
        frameOrigins.delete(frame.id);
      } else {
        // The browser computes a frame's origin — an `about:blank` child of a cross-origin frame inherits that frame's — and reports it here.
        frameOrigins.set(frame.id, frame.securityOrigin);
      }
    }

    if (sessionId !== undefined) {
      // A child session's navigation replaces only its own documents; the tab's own document, refs and other sessions' worlds stay valid.
      if (frame.id !== undefined) {
        commitFrameLoaderId(frame.id, frameLoaderId);
      }

      probeWorlds.invalidate(undefined, sessionId);

      return;
    }

    if (frame.parentId !== undefined) {
      // A subframe navigation replaces only that frame's document; the tab's own document and other frames' worlds stay valid.
      if (frame.id !== undefined) {
        commitFrameLoaderId(frame.id, frameLoaderId);
        probeWorlds.invalidate(frame.id);
      }

      return;
    }

    const previousMainFrameId = mainFrameId;
    const previousMainFrameLoaderId =
      mainFrameLoaderId ??
      (mainFrameId === undefined ? undefined : frameLoaderIds.get(mainFrameId));

    if (frame.id !== undefined) {
      mainFrameId = frame.id;
    }

    // A main-frame commit replaces the document's network boundary: keep only uncommitted requests that belong to this navigation, and mark them committed so a later non-Document navigation cannot reuse them. A back/forward cache restore made no request, so it never retains anything.
    const isBackForwardCacheRestore = parsed.data.type === 'BackForwardCacheRestore';
    const incomingLoaderId = frameLoaderId;
    const incomingUrl = normalizeNetworkUrl(frame.url);
    const retained = new Map<
      string,
      {
        readonly meta: MutableNetworkRequestMeta | undefined;
        readonly request: MutableNetworkRequest;
      }
    >();
    const retiredCandidates = new Set<string>();
    const urlFallbackCandidates: string[] = [];

    for (const [requestId, request] of networkById) {
      const meta = networkMetaById.get(requestId);
      const isMainFrameRequest = request.frameId !== undefined && request.frameId === mainFrameId;
      const isUncommitted = meta?.committed !== true;
      const matchesLoaderId =
        !isBackForwardCacheRestore &&
        isUncommitted &&
        incomingLoaderId !== undefined &&
        meta?.loaderId === incomingLoaderId;

      if (matchesLoaderId) {
        retained.set(requestId, { meta, request });
      } else {
        if (
          !isBackForwardCacheRestore &&
          isUncommitted &&
          incomingLoaderId === undefined &&
          isMainFrameRequest &&
          request.resourceType === 'Document' &&
          request.failure === undefined &&
          incomingUrl !== undefined &&
          normalizeNetworkUrl(request.url) === incomingUrl &&
          (meta?.loaderId === undefined || meta.loaderId !== mainFrameLoaderId)
        ) {
          urlFallbackCandidates.push(requestId);
        }

        if (meta?.loaderId !== undefined) {
          retiredCandidates.add(meta.loaderId);
        }
      }
    }

    // Without a frame loader id, a single uncommitted, non-failed main-frame document for this URL is the only conservative URL match; ambiguous candidates are dropped.
    if (urlFallbackCandidates.length === 1) {
      const [requestId] = urlFallbackCandidates;

      if (requestId !== undefined) {
        const request = networkById.get(requestId);

        if (request !== undefined) {
          retained.set(requestId, { meta: networkMetaById.get(requestId), request });
        }
      }
    }

    let nextMainFrameLoaderId = incomingLoaderId;

    if (nextMainFrameLoaderId === undefined) {
      for (const { meta } of retained.values()) {
        if (meta?.loaderId !== undefined) {
          nextMainFrameLoaderId = meta.loaderId;
          break;
        }
      }
    }

    if (
      previousMainFrameLoaderId !== undefined &&
      previousMainFrameLoaderId !== nextMainFrameLoaderId
    ) {
      retiredCandidates.add(previousMainFrameLoaderId);

      for (const loaderId of retiredDocumentIds.get(previousMainFrameLoaderId)?.loaderIds ?? []) {
        retiredCandidates.add(loaderId);
      }
    }

    for (const loaderId of frameLoaderIds.values()) {
      retiredCandidates.add(loaderId);
    }

    for (const observed of observedFrameLoaderIds.values()) {
      for (const loaderId of observed) {
        retiredCandidates.add(loaderId);
      }
    }

    networkById.clear();
    networkMetaById.clear();

    for (const [requestId, { meta, request }] of retained) {
      networkById.set(requestId, request);
      networkMetaById.set(
        requestId,
        meta === undefined ? { committed: true } : { ...meta, committed: true }
      );
    }

    for (const candidate of retiredCandidates) {
      if (candidate !== nextMainFrameLoaderId) {
        retireLoaderId(candidate);
      }
    }

    // The new document owns only its own frame: frames the replaced document held retire their ids too, so late requests that carry an empty or unknown loader id cannot revive them.
    const previousDocumentFrameIds = new Set<string>();
    const retiredPreviousDocument =
      previousMainFrameLoaderId === undefined
        ? undefined
        : retiredDocumentIds.get(previousMainFrameLoaderId);

    for (const frameId of new Set([
      ...frameLoaderIds.keys(),
      ...observedFrameLoaderIds.keys(),
      ...frameOrigins.keys(),
      ...childFrames.keys(),
      ...(retiredPreviousDocument?.frameIds ?? []),
    ])) {
      if (frameId !== mainFrameId) {
        rememberBoundedId(previousDocumentFrameIds, frameId);
        rememberBoundedId(retiredFrameIds, frameId);
      }
    }

    if (previousMainFrameId !== undefined && previousMainFrameId !== mainFrameId) {
      rememberBoundedId(previousDocumentFrameIds, previousMainFrameId);
      rememberBoundedId(retiredFrameIds, previousMainFrameId);
    }

    // A restored document keeps its loaders, frames, and committed frame loaders active again, so its own late requests stay visible and a later subframe navigation or detach retires them.
    let restoredFrameLoaderIds: ReadonlyMap<string, string> | undefined = undefined;

    if (nextMainFrameLoaderId !== undefined) {
      const restoredDocument = retiredDocumentIds.get(nextMainFrameLoaderId);

      restoredFrameLoaderIds = restoredDocument?.frameLoaderIds;

      retiredLoaderIds.delete(nextMainFrameLoaderId);

      for (const loaderId of restoredDocument?.loaderIds ?? []) {
        retiredLoaderIds.delete(loaderId);
      }

      for (const frameId of restoredDocument?.frameIds ?? []) {
        retiredFrameIds.delete(frameId);
      }
    }

    if (
      previousMainFrameLoaderId !== undefined &&
      previousMainFrameLoaderId !== nextMainFrameLoaderId
    ) {
      const documentLoaderIds = new Set<string>();
      const previousDocumentFrameLoaderIds = new Map<string, string>();

      for (const candidate of retiredCandidates) {
        if (candidate !== nextMainFrameLoaderId) {
          rememberBoundedId(documentLoaderIds, candidate);
        }
      }

      for (const [frameId, loaderId] of frameLoaderIds) {
        if (frameId !== previousMainFrameId) {
          previousDocumentFrameLoaderIds.set(frameId, loaderId);
        }
      }

      retiredDocumentIds.delete(previousMainFrameLoaderId);
      retiredDocumentIds.set(previousMainFrameLoaderId, {
        frameIds: previousDocumentFrameIds,
        frameLoaderIds: previousDocumentFrameLoaderIds,
        loaderIds: documentLoaderIds,
      });

      while (retiredDocumentIds.size > MAX_BROWSER_TOOL_RETIRED_DOCUMENT_COUNT) {
        const oldestLoaderId = retiredDocumentIds.keys().next().value;

        if (oldestLoaderId === undefined) {
          break;
        }

        retiredDocumentIds.delete(oldestLoaderId);
      }
    }

    frameLoaderIds.clear();
    observedFrameLoaderIds.clear();

    for (const [frameId, loaderId] of restoredFrameLoaderIds ?? []) {
      frameLoaderIds.set(frameId, loaderId);
    }

    if (mainFrameId !== undefined && nextMainFrameLoaderId !== undefined) {
      frameLoaderIds.set(mainFrameId, nextMainFrameLoaderId);
    }

    mainFrameLoaderId = nextMainFrameLoaderId;

    const nextOrigin = normalizeDocumentOrigin(frame.securityOrigin) ?? toBrowserOrigin(frame.url);

    mainDocumentOrigin = nextOrigin;

    // A new top-level document replaces every frame the old one held: only its own origin is still known.
    frameOrigins.clear();

    if (frame.id !== undefined && frame.securityOrigin !== undefined) {
      frameOrigins.set(frame.id, frame.securityOrigin);
    }

    // Keep prior documents' console messages for `all: true` only across same-origin navigations; a cross-origin or unknown transition clears them.
    invalidateDocument({ clearConsole: !sameDocumentOrigin(previousOrigin, nextOrigin) });
  };

  const enableChildSessionDomains = (sessionId: string): void => {
    const api = debuggerApi;

    if (api === undefined) {
      return;
    }

    void (async (): Promise<void> => {
      for (const method of CHILD_SESSION_ENABLED_CDP_DOMAINS) {
        if (disposed) {
          return;
        }

        try {
          // eslint-disable-next-line no-await-in-loop -- domains must be enabled in order before events arrive
          await api.sendCommand({ ...target, sessionId }, method);
        } catch {
          // A child that detached before its domains enabled leaves nothing to invalidate.
          return;
        }
      }
    })();
  };

  // Flattened auto-attach reports every related target: the OOPIFs are the ones typed `iframe`. Their target id is their frame id.
  const handleAttachedToTarget = (params: Record<string, unknown> | undefined): void => {
    const parsed = attachedToTargetParamsSchema.safeParse(params);

    if (!parsed.success || parsed.data.targetInfo.type !== 'iframe') {
      return;
    }

    const { targetId } = parsed.data.targetInfo;

    // The frame moved to another renderer process, which only a document of another site makes it do.
    replaceFrameDocument(targetId, {
      loaderId: pendingFrameLoaderId(targetId),
      origin: toBrowserOrigin(parsed.data.targetInfo.url),
      sameOrigin: false,
    });
    retiredFrameIds.delete(targetId);
    childFrames.set(targetId, {
      sessionId: parsed.data.sessionId,
      url: parsed.data.targetInfo.url ?? '',
    });
    enableChildSessionDomains(parsed.data.sessionId);
  };

  const handleDetachedFromTarget = (params: Record<string, unknown> | undefined): void => {
    const parsed = detachedFromTargetParamsSchema.safeParse(params);

    if (!parsed.success) {
      return;
    }

    clearFrameExecutionContexts(parsed.data.sessionId);

    if (parsed.data.targetId !== undefined) {
      childFrames.delete(parsed.data.targetId);
      frameOrigins.delete(parsed.data.targetId);
      retireFrame(parsed.data.targetId);
      // The target's flattened session may hold nested in-process frames too.
      probeWorlds.invalidate(undefined, parsed.data.sessionId);
      return;
    }

    // An older protocol reports only the session; drop the frame that held it.
    for (const [frameId, frame] of childFrames) {
      if (frame.sessionId === parsed.data.sessionId) {
        childFrames.delete(frameId);
        frameOrigins.delete(frameId);
        retireFrame(frameId);
        probeWorlds.invalidate(undefined, parsed.data.sessionId);
        return;
      }
    }

    probeWorlds.invalidate(undefined, parsed.data.sessionId);
  };

  const handleEvent: ChromeDebuggerEventListener = (source, method, params) => {
    if (disposed || (source.tabId !== undefined && source.tabId !== tabId)) {
      return;
    }

    if (method === SCREENCAST_FRAME_EVENT) {
      // The frame a capture is waiting for; one nobody waits for any more is dropped.
      pendingScreencastFrame?.resolve(params);
      return;
    }

    if (method === 'Runtime.consoleAPICalled') {
      handleConsoleApiCalled(params, source.sessionId);
      return;
    }

    if (method === 'Runtime.executionContextCreated') {
      handleExecutionContextCreated(params, source.sessionId);
      return;
    }

    if (method === 'Runtime.executionContextDestroyed') {
      handleExecutionContextDestroyed(params, source.sessionId);
      return;
    }

    if (method === 'Runtime.executionContextsCleared') {
      clearFrameExecutionContexts(source.sessionId);

      if (source.sessionId === undefined) {
        isolatedWorld.executionContextId = undefined;
      }

      probeWorlds.invalidate(undefined, source.sessionId);
      return;
    }

    if (method === 'Log.entryAdded') {
      handleLogEntryAdded(params);
      return;
    }

    if (method === 'Network.requestWillBeSent') {
      handleRequestWillBeSent(params);
      return;
    }

    if (method === 'Network.responseReceived') {
      handleResponseReceived(params);
      return;
    }

    if (method === 'Network.loadingFinished') {
      handleLoadingFinished(params);
      return;
    }

    if (method === 'Network.loadingFailed') {
      handleLoadingFailed(params);
      return;
    }

    if (method === 'Page.javascriptDialogOpening') {
      handleDialogOpening(params);
      return;
    }

    if (method === 'Page.javascriptDialogClosed') {
      dialog = undefined;
      return;
    }

    if (method === 'Browser.downloadWillBegin' || method === 'Page.downloadWillBegin') {
      handleDownloadWillBegin(params);
      return;
    }

    if (method === 'Fetch.requestPaused') {
      // One interceptor at a time per tab: every listener answers, and an armed interceptor owns the tab's pauses.
      for (const listener of fetchPauseListeners) {
        listener(params);
      }

      return;
    }

    if (method === 'Page.loadEventFired') {
      if (source.sessionId === undefined) {
        emitPageLoad({
          kind: 'load',
          ...(mainFrameId === undefined ? {} : { mainFrameId }),
        });
      }

      return;
    }

    if (method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') {
      if (source.sessionId !== undefined) {
        return;
      }

      const parsed = frameLoadParamsSchema.safeParse(params);

      if (parsed.success) {
        emitPageLoad({
          ...(mainFrameId === undefined ? {} : { mainFrameId }),
          frameId: parsed.data.frameId,
          kind:
            method === 'Page.frameStartedLoading'
              ? 'frame-started-loading'
              : 'frame-stopped-loading',
        });
      }

      return;
    }

    if (method === 'Page.navigatedWithinDocument') {
      if (source.sessionId === undefined) {
        const parsed = frameLoadParamsSchema.safeParse(params);

        if (parsed.success) {
          emitPageLoad({
            ...(mainFrameId === undefined ? {} : { mainFrameId }),
            frameId: parsed.data.frameId,
            kind: 'navigated-within-document',
          });
        }
      }

      return;
    }

    if (method === 'Page.frameNavigated') {
      handleFrameNavigated(params, source.sessionId);
      return;
    }

    if (method === 'Target.attachedToTarget') {
      handleAttachedToTarget(params);
      return;
    }

    if (method === 'Target.detachedFromTarget') {
      handleDetachedFromTarget(params);
      return;
    }

    if (method === FRAME_DETACHED_METHOD) {
      // A same-process frame that went away: its id and origin are not reused, and keeping them would grow with every iframe the page loads.
      const detached = frameDetachedParamsSchema.safeParse(params);

      if (detached.success) {
        frameOrigins.delete(detached.data.frameId);
        retireFrame(detached.data.frameId);
        probeWorlds.invalidate(detached.data.frameId, source.sessionId);
      }

      return;
    }

    if (method === 'DOM.shadowRootPushed') {
      // A new closed root attached to an existing element escapes the in-page revision tracker.
      // Keep the isolated world, but drop its cached closed-root scan so the next snapshot rescans.
      probeWorlds.invalidateClosedRootScan(undefined, source.sessionId);
      return;
    }

    if (method === 'DOM.documentUpdated') {
      if (source.sessionId === undefined) {
        invalidateDocument();
      } else {
        probeWorlds.invalidate(undefined, source.sessionId);
      }
    }
  };

  const handleTabRemoved = (removedTabId: number): void => {
    if (removedTabId === tabId) {
      void dispose();
    }
  };

  // The scripting backend gets no document events: the tab starting a new load is the navigation that makes every ref stale.
  const handleScriptingTabUpdated = (
    updatedTabId: number,
    changeInfo: {
      readonly pendingUrl?: string;
      readonly status?: string;
      readonly url?: string;
    }
  ): void => {
    if (updatedTabId === tabId && changeInfo.status === 'loading') {
      const { clearConsole, nextOrigin } = resolveScriptingTabNavigation(
        mainDocumentOrigin,
        changeInfo
      );

      mainDocumentOrigin = nextOrigin;
      invalidateDocument({ clearConsole });
    }
  };

  const emitPageLoad = (event: BrowserToolPageLoadEvent): void => {
    for (const listener of pageLoadListeners) {
      listener(event);
    }
  };

  const handleDetach: ChromeDebuggerDetachListener = (source, reason) => {
    if (source.tabId !== undefined && source.tabId !== tabId) {
      return;
    }

    detachCount += 1;
    attached = false;
    focusEmulated = false;
    clearState();
    emitPageLoad({ kind: 'detached' });

    if (reason === DETACH_REASON_TARGET_CLOSED) {
      void dispose();
    }
  };

  const unsubscribe = (): void => {
    debuggerApi?.onDetach.removeListener(handleDetach);
    debuggerApi?.onEvent.removeListener(handleEvent);
    tabsApi.onRemoved?.removeListener(handleTabRemoved);
    tabsApi.onUpdated?.removeListener(handleScriptingTabUpdated);
  };

  const detachQuietly = async (): Promise<void> => {
    if (debuggerApi === undefined) {
      return;
    }

    try {
      await debuggerApi.detach(target);
    } catch {
      // The tab may already be gone; clearing the session state is what matters.
    }
  };

  const doDispose = async (): Promise<void> => {
    disposed = true;
    clearState();
    emitPageLoad({ kind: 'detached' });
    pageLoadListeners.clear();
    unsubscribe();

    // An attach already in flight finishes enabling domains after this call's first turn; wait for it so the debugger it acquired is released instead of leaking. `doAttach` detaches itself when it sees `disposed`.
    const pendingAttach = attachPromise;

    if (pendingAttach !== undefined) {
      try {
        await pendingAttach;
      } catch {
        // A failed attach released the debugger itself; there is nothing left to detach.
      }
    }

    // A background release may already be detaching the debugger; wait for it rather than returning with the target still attached.
    const pendingRelease = releasePromise;

    if (pendingRelease !== undefined) {
      await pendingRelease;
    }

    if (!attached) {
      return;
    }

    attached = false;

    await detachQuietly();
  };

  let disposePromise: Promise<void> | undefined = undefined;

  const dispose = (): Promise<void> => {
    disposePromise ??= doDispose();

    return disposePromise;
  };

  const doAttach = async (): Promise<void> => {
    // A tab this runtime opened for a session starts blank, and a blank url is unreadable without the `tabs` permission.
    // Its caller vouches for it until its first document commits, so the attach reports what it cannot reach.
    const resolution =
      ownedTab?.() === true
        ? ({ ok: true, tab: undefined } as const)
        : await getInspectableTab({ tabId, tabsApi });

    if (!resolution.ok) {
      throw new Error(resolution.error);
    }

    if (mainDocumentOrigin === undefined && resolution.tab?.url !== undefined) {
      mainDocumentOrigin = toBrowserOrigin(resolution.tab.url);
    }

    if (debuggerApi === undefined) {
      // Scripting backend: there is no protocol to attach. An inspectable tab is the whole handshake; refs and the console buffer were already cleared by dispose/navigation.
      if (disposed) {
        throw new Error(BROWSER_TOOL_SESSION_DISPOSED_ERROR);
      }

      attached = true;

      return;
    }

    // Counted before the attach request so a detach that lands while the domains are being enabled is not overwritten by `attached = true` below.
    const detachCountBeforeAttach = detachCount;

    try {
      await debuggerApi.attach(target, DEBUGGER_PROTOCOL_VERSION);
    } catch (error) {
      /*
       * Chrome keeps this extension's debugger on the tab when it stops the service worker, and refuses the new
       * worker's attach while it is there. That attachment is the extension's own: release it and attach again.
       * Another debugger's attachment cannot be released from here, so the second attach reports it as before.
       */
      const message = error instanceof Error ? error.message : '';

      if (!message.startsWith('Another debugger is already attached')) {
        throw error;
      }

      // Chrome sends no `onDetach` for the extension's own `detach` (only for a closed target or a cancelled infobar), so `detachCount` still counts browser detaches only.
      await detachQuietly();
      await debuggerApi.attach(target, DEBUGGER_PROTOCOL_VERSION);
    }

    try {
      for (const method of ENABLED_CDP_DOMAINS) {
        // eslint-disable-next-line no-await-in-loop -- domains must be enabled in order before any tool call reads their events
        await debuggerApi.sendCommand(target, method);
      }
      // A background tab reports no focus to the page; emulation keeps the page acting as if the user is looking at it.
      await debuggerApi.sendCommand(target, FOCUS_EMULATION_METHOD, { enabled: true });
      focusEmulated = true;
    } catch (error) {
      await detachQuietly();

      throw error;
    }

    if (disposed) {
      // Dispose() landed while the enables were in flight; release the debugger this attach acquired.
      await detachQuietly();

      throw new Error(BROWSER_TOOL_SESSION_DISPOSED_ERROR);
    }

    if (detachCount !== detachCountBeforeAttach) {
      // The browser detached (tab closing, DevTools, another consumer) while the enables were in flight; report the failure so the next call attaches again instead of claiming a session the browser no longer has. Nothing to release: the debugger is already detached.
      throw new Error(BROWSER_TOOL_SESSION_DETACHED_ERROR);
    }

    attached = true;
  };

  const attach = async (): Promise<void> => {
    if (disposed) {
      throw new Error(BROWSER_TOOL_SESSION_DISPOSED_ERROR);
    }

    const pendingRelease = releasePromise;

    if (pendingRelease !== undefined) {
      await pendingRelease;
    }

    if (disposed) {
      throw new Error(BROWSER_TOOL_SESSION_DISPOSED_ERROR);
    }

    if (attached) {
      return;
    }

    const pending = attachPromise ?? doAttach();

    attachPromise = pending;

    try {
      await pending;
    } catch (error) {
      attachPromise = undefined;

      throw error;
    }

    attachPromise = undefined;
  };

  const releaseAttachment = async (): Promise<void> => {
    if (releasePromise !== undefined) {
      await releasePromise;

      return;
    }

    if (disposed || !attached || activeOperations > 0 || attachPromise !== undefined) {
      return;
    }

    // Assigned before any disposal work starts, so a concurrent `attach()` waits for the whole release instead of racing it and attaching behind the detach.
    const { promise: releasing, resolve: finishRelease } = Promise.withResolvers<void>();
    releasePromise = releasing;

    try {
      // Start probe-world observer cleanup before the state reset; its commands run before the detach.
      probeWorlds.invalidate();
      await Promise.allSettled(pendingProbeWorldDisposals.values());

      // Re-check after the wait: a call started using the attachment, the session was disposed, or the browser detached it.
      if (disposed || !attached || activeOperations > 0 || attachPromise !== undefined) {
        return;
      }

      attached = false;
      focusEmulated = false;
      clearState();
      emitPageLoad({ kind: 'detached' });
      // Clearing the state may have discarded probe worlds created while the first batch was settling.
      await Promise.allSettled(pendingProbeWorldDisposals.values());
      await detachQuietly();
    } finally {
      if (releasePromise === releasing) {
        releasePromise = undefined;
      }
      finishRelease();
    }
  };

  /**
   * One command the page's renderer answers. It answers none while a
   * JavaScript dialog is open (see `browser-tool-dialog.ts`), so a command is
   * refused at once while one is open, and stops waiting when one opens before
   * it answered: its late answer is dropped.
   */
  // eslint-disable-next-line max-params -- an optional timeout bounds cleanup commands without duplicating the dialog guard
  const pageCommand = async (
    method: string,
    params?: Record<string, unknown>,
    commandTarget: ChromeDebuggerTarget = target,
    timeoutMs?: number
  ): Promise<Record<string, unknown> | undefined> => {
    if (debuggerApi === undefined) {
      throw new Error(`${method} is not available in Firefox: ${FIREFOX_PLATFORM_LIMIT}.`);
    }

    if (dialog !== undefined) {
      throw new BrowserToolDialogOpenError();
    }

    const { promise: dialogOpened, reject } = Promise.withResolvers<never>();
    const refuse = (): void => {
      reject(new BrowserToolDialogOpenError());
    };

    dialogListeners.add(refuse);
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;

    try {
      const answers: Promise<Record<string, unknown> | undefined>[] = [
        Promise.resolve(debuggerApi.sendCommand(commandTarget, method, params)),
        dialogOpened,
      ];

      if (timeoutMs !== undefined) {
        const { promise: timedOut, reject: timeout } = Promise.withResolvers<never>();
        timer = setTimeout(() => {
          timeout(new Error(`${method} did not answer within ${String(timeoutMs)}ms`));
        }, timeoutMs);
        answers.push(timedOut);
      }

      return await Promise.race(answers);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      dialogListeners.delete(refuse);
    }
  };

  const applyFocusEmulation = async (): Promise<void> => {
    if (debuggerApi === undefined) {
      return;
    }

    await pageCommand(FOCUS_EMULATION_METHOD, { enabled: true });
    focusEmulated = true;
  };

  const readVisibilityState = async (): Promise<string | undefined> => {
    if (debuggerApi === undefined) {
      return undefined;
    }

    const response = await pageCommand('Runtime.evaluate', {
      expression: 'document.visibilityState',
      returnByValue: true,
    });
    const parsed = visibilityStateSchema.safeParse(response);

    return parsed.success ? parsed.data.result?.value : undefined;
  };

  const stopScreencast = async (): Promise<void> => {
    try {
      await debuggerApi?.sendCommand(target, 'Page.stopScreencast');
    } catch {
      // A tab that is already gone has nothing left to stop.
    }
  };

  /** A cancelled call sends nothing more: the panel owns the tab from the moment it took over. */
  const assertCallLive = (guard: BrowserToolCallGuard | undefined): void => {
    if (guard?.cancelled() === true) {
      throw new Error(TAB_TAKEN_ERROR);
    }
  };

  /**
   * The screencast's next frame, asked for on this call: `Page.startScreencast`
   * makes the compositor produce one and the event brings it back. The waiter
   * is registered before the command goes out, so the answer cannot be missed,
   * and a frame that answers a capture nobody waits for any more is dropped.
   *
   * Each capture owns one attempt: its `finally` clears the waiter only if that
   * waiter is still its own, and stops the screencast only if it started it, so
   * two captures overlapping on one tab cannot answer or stop each other's.
   *
   * `undefined` when no frame arrives inside the bound — the caller falls back.
   */
  const readScreencastFrame = async (
    format: 'jpeg' | 'png',
    size: { readonly height: number; readonly width: number } | undefined,
    guard: BrowserToolCallGuard | undefined
  ): Promise<z.infer<typeof screencastFrameSchema> | undefined> => {
    if (debuggerApi === undefined) {
      return undefined;
    }

    const attempt = screencastAttempt + 1;
    screencastAttempt = attempt;

    const { promise, resolve } = Promise.withResolvers<Record<string, unknown> | undefined>();
    const timer = setTimeout(() => {
      // eslint-disable-next-line unicorn/no-useless-undefined -- an expired bound answers with no frame
      resolve(undefined);
    }, SCREENCAST_FRAME_TIMEOUT_MS);

    pendingScreencastFrame = { attempt, resolve };
    let started = false;

    try {
      assertCallLive(guard);
      await debuggerApi.sendCommand(target, 'Page.startScreencast', {
        everyNthFrame: 1,
        format,
        // The screencast itself renders the frame at the requested size: a CSS-pixel capture of a 2x tab is
        // Downscaled by the browser, which keeps the forced frame (and so the latency) the same at any ratio.
        ...(size === undefined ? {} : { maxHeight: size.height, maxWidth: size.width }),
      });
      started = true;
      screencastOwner = attempt;

      const parsed = screencastFrameSchema.safeParse(await promise);

      if (!parsed.success) {
        return undefined;
      }

      // A taken-over capture stops at once instead of acking a frame the panel's own capture now owns.
      assertCallLive(guard);
      await debuggerApi.sendCommand(target, 'Page.screencastFrameAck', {
        sessionId: parsed.data.sessionId,
      });

      return parsed.data;
    } catch {
      // A screencast this browser refuses leaves the ordinary capture in place.
      return undefined;
    } finally {
      clearTimeout(timer);

      if (pendingScreencastFrame?.attempt === attempt) {
        pendingScreencastFrame = undefined;
      }

      if (started && screencastOwner === attempt) {
        // Its own screencast only: a newer capture's frame must not be stopped by the one it replaced.
        screencastOwner = undefined;
        await stopScreencast();
      }
    }
  };

  const captureViewportImage = async (
    format: 'jpeg' | 'png' | 'webp',
    options?: { readonly size?: { readonly height: number; readonly width: number } | undefined },
    guard?: BrowserToolCallGuard
  ): Promise<string | undefined> => {
    const size = options?.size;
    // `Page.startScreencast` has no webp: the plain capture keeps the requested type truthful.
    if (debuggerApi === undefined || format === 'webp') {
      return undefined;
    }

    assertCallLive(guard);
    await attach();

    try {
      assertCallLive(guard);
      const metrics = layoutViewportSchema.safeParse(
        await debuggerApi.sendCommand(target, 'Page.getLayoutMetrics')
      );
      const layout = metrics.data?.layoutViewport;

      if (!metrics.success || layout === undefined) {
        return undefined;
      }

      // An inactive tab reports no damage to the compositor, so its first screencast frame would be
      // The stale frame the plain capture waits a second for; focus emulation makes the change paint.
      if (!focusEmulated) {
        assertCallLive(guard);
        await applyFocusEmulation();
      }

      assertCallLive(guard);
      const frame = await readScreencastFrame(format, size, guard);

      if (frame === undefined) {
        return undefined;
      }

      const frameSize = imagePixelSize(frame.data, format);
      // The frame must be exactly the image the caller asked for: a CSS-pixel capture downscales the compositor's
      // Frame to the viewport's CSS size, a device-pixel one is the viewport itself.
      const wanted = size ?? { height: layout.clientHeight, width: layout.clientWidth };

      // The mask geometry is laid over this image: it must be the pixel size a plain capture of this viewport is.
      // The screencast's own metadata is in device-independent pixels, so the encoded frame is what decides.
      return frameSize !== undefined &&
        frameSize.width === wanted.width &&
        frameSize.height === wanted.height
        ? frame.data
        : undefined;
    } catch {
      // A taken-over call sends nothing more, and a tab that cannot be measured is captured the ordinary way.
      return undefined;
    }
  };

  /**
   * Input goes through one guard: re-apply focus emulation when the tab is
   * hidden, then bound the command. A timeout fails the call with the observed
   * visibility and never retries — the queued command may still fire later.
   */
  const sendInputCommand = async (
    method: string,
    params?: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> => {
    if (debuggerApi === undefined) {
      return undefined;
    }

    if (!focusEmulated) {
      await applyFocusEmulation();
    }

    const visibility = await readVisibilityState();

    if (visibility === 'hidden') {
      await applyFocusEmulation();
    }

    const { promise: timedOut, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      reject(
        new Error(
          `${method} timed out after ${String(INPUT_COMMAND_TIMEOUT_MS)} ms with document.visibilityState = "${visibility ?? 'unknown'}". The tab may be in the background; bring it to the foreground before retrying.`
        )
      );
    }, INPUT_COMMAND_TIMEOUT_MS);

    try {
      return await Promise.race([debuggerApi.sendCommand(target, method, params), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * Every command but the dialog's own answer goes through the dialog guard. An
   * input command is refused while a dialog is open but left to finish once
   * sent, because abandoning a press would leave its release unsent; the call
   * that sent it races the dialog itself.
   */
  const send = async (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ): Promise<Record<string, unknown> | undefined> => {
    if (debuggerApi === undefined) {
      // Never a silent answer: without CDP the caller must use `callTool`, and a method that backs a tool Firefox cannot express fails by that tool's name.
      const tool = SCRIPTING_UNSUPPORTED_METHOD_TOOLS.get(method);

      throw new Error(
        tool === undefined
          ? `${method} is not available in Firefox: ${FIREFOX_PLATFORM_LIMIT}. Use session.callTool for the browser tools.`
          : getFirefoxUnsupportedToolError(tool)
      );
    }

    await attach();

    if (method === DIALOG_ANSWER_METHOD) {
      return debuggerApi.sendCommand(target, method, params);
    }

    // Arming or releasing the download interceptor is not page work: it answers with a dialog open, and the answer's own file must be held by it.
    if (method.startsWith(DIALOG_SAFE_COMMAND_PREFIX)) {
      return debuggerApi.sendCommand(target, method, params);
    }

    if (method.startsWith('Input.')) {
      // Checked after the attach: a dialog can open while it is awaited.
      if (dialog !== undefined) {
        throw new BrowserToolDialogOpenError();
      }

      return sendInputCommand(method, params);
    }

    // A child session runs in its own process, so the tab's input timing rules do not apply to it.
    const answer = await pageCommand(
      method,
      params,
      sessionId === undefined ? target : { ...target, sessionId }
    );

    if (method === FRAME_TREE_METHOD) {
      // Every frame read also refreshes the origins a dialog is judged by: the page cannot be asked again while one is open.
      recordFrameOrigins(answer, sessionId === undefined);
    }

    return answer;
  };

  const getDocumentNodeId = async (): Promise<number | undefined> => {
    if (documentNodeId !== undefined) {
      return documentNodeId;
    }

    if (debuggerApi === undefined) {
      return undefined;
    }

    const response = await pageCommand('DOM.getDocument', { depth: 0 });
    const parsed = domGetDocumentResponseSchema.safeParse(response);

    if (!parsed.success || parsed.data.root === undefined) {
      return undefined;
    }

    documentNodeId = parsed.data.root.nodeId;

    return documentNodeId;
  };

  /**
   * How many elements a selector matches on the scripting backend, where there is
   * no DOM node id. Runs through the shared injection helper, so it has the same
   * timeout as the other action injections and surfaces its real error.
   */
  const countScriptingSelectorMatches = async (
    selector: string,
    frameId: number | undefined
  ): Promise<
    | { readonly kind: 'count'; readonly matches: number }
    | { readonly kind: 'error'; readonly error: string }
  > => {
    if (scriptingApi === undefined) {
      return { error: 'Page scripting is unavailable in this browser.', kind: 'error' };
    }

    const result = await evalInTabWithScripting({
      code: `return document.querySelectorAll(${JSON.stringify(selector)}).length;`,
      ...(frameId === undefined ? {} : { frameId }),
      scriptingApi,
      tabId,
      timeoutMs: SCRIPTING_ACTION_TIMEOUT_MS,
      world: 'ISOLATED',
    });

    if (!result.ok) {
      return { error: result.error, kind: 'error' };
    }

    const parsed = injectedNumberSchema.safeParse(result.value);

    return parsed.success
      ? { kind: 'count', matches: parsed.data }
      : { error: 'The selector match count could not be read.', kind: 'error' };
  };

  const resolveSelector = async (
    selector: string,
    frameId?: number
  ): Promise<BrowserToolResolvedTarget | undefined> => {
    if (debuggerApi === undefined) {
      // The scripting path resolves a target by selector; there is no debugger node id, so the tool implementations in `callTool` use `selector` and never `nodeId`. The match count still has to be unique, in the document the selector belongs to.
      await attach();
      const counted = await countScriptingSelectorMatches(selector, frameId);

      if (counted.kind === 'error') {
        throw new Error(counted.error);
      }

      const { matches } = counted;

      if (matches === 0) {
        return undefined;
      }

      if (matches > 1) {
        return { kind: 'ambiguous', matches, selector };
      }

      return {
        kind: 'selector',
        nodeId: 0,
        selector,
        ...(frameId === undefined ? {} : { frameId }),
      };
    }

    await attach();

    const rootNodeId = await getDocumentNodeId();

    if (rootNodeId === undefined) {
      return undefined;
    }

    // A selector must name exactly one element: querySelector would silently take the first match, so an ambiguous selector would type into an arbitrary field.
    const response = await pageCommand('DOM.querySelectorAll', {
      nodeId: rootNodeId,
      selector,
    });
    const parsed = domQuerySelectorAllResponseSchema.safeParse(response);

    if (!parsed.success) {
      return undefined;
    }

    if (parsed.data.nodeIds.length > 1) {
      return { kind: 'ambiguous', matches: parsed.data.nodeIds.length, selector };
    }

    const [nodeId] = parsed.data.nodeIds;

    if (nodeId === undefined || nodeId === 0) {
      return undefined;
    }

    return { kind: 'selector', nodeId, selector };
  };

  const resolveTarget = async (
    targetText: string,
    refs: ReadonlyMap<string, BrowserToolRefEntry>
  ): Promise<BrowserToolResolvedTarget | undefined> => {
    const ref = parseRef(targetText);

    if (ref === undefined) {
      return resolveSelector(targetText);
    }

    const entry = refs.get(ref);

    if (entry === undefined) {
      return undefined;
    }

    if (entry.backendNodeId !== undefined) {
      return { backendNodeId: entry.backendNodeId, kind: 'ref', ref };
    }

    if (entry.selector === undefined) {
      return undefined;
    }

    const resolved = await resolveSelector(entry.selector, entry.frameId);

    return resolved;
  };

  const registerRefs = (
    refs: Map<string, BrowserToolRefEntry>,
    entries: readonly BrowserToolRefEntry[],
    options?: { readonly merge?: boolean }
  ): void => {
    // A full snapshot replaces the registry; a targeted one adds its refs so the refs of the previous full snapshot keep resolving.
    if (options?.merge !== true) {
      refs.clear();
    }

    for (const entry of entries) {
      refs.delete(entry.ref);
      refs.set(entry.ref, entry);
    }

    const current = new Set(entries.map(entry => entry.ref));

    // Merged refs never shrink by themselves: past the cap the oldest earlier refs go first, and resolving one is a stale ref. The refs this call hands back are never evicted.
    for (const ref of refs.keys()) {
      if (refs.size <= MAX_BROWSER_TOOL_REFS) {
        break;
      }

      if (!current.has(ref)) {
        refs.delete(ref);
      }
    }
  };

  /** The refs of a snapshot that its returned, possibly truncated, lines name. */
  const shownRefEntries = (
    entries: readonly BrowserToolRefEntry[],
    lines: readonly BrowserAriaSnapshotLine[]
  ): readonly BrowserToolRefEntry[] => {
    const shown = new Set(lines.flatMap(line => (line.ref === undefined ? [] : [line.ref])));

    return entries.filter(entry => shown.has(entry.ref));
  };

  const maskRenderedScriptingLine = (
    line: BrowserAriaSnapshotLine,
    mask: (text: string) => string
  ): BrowserAriaSnapshotLine => {
    const name = maskSnapshotLineName(line, mask);

    return {
      ...line,
      ...(line.attributes === undefined ? {} : { attributes: mask(line.attributes) }),
      ...(line.box === undefined ? {} : { box: mask(line.box) }),
      name,
      role: mask(line.role),
    };
  };

  const renderScriptingLines = (
    lines: readonly BrowserAriaSnapshotLine[],
    {
      mask,
      truncatedAt,
    }: {
      readonly mask?: ((text: string) => string) | undefined;
      /** The line cap the snapshot was cut at, when it was cut. */
      readonly truncatedAt: number | undefined;
    }
  ): readonly string[] => {
    const rendered = lines.map(line =>
      renderBrowserAriaSnapshotLine(
        mask === undefined ? line : maskRenderedScriptingLine(line, mask)
      )
    );

    if (truncatedAt !== undefined) {
      rendered.push(`... (snapshot truncated at ${String(truncatedAt)} lines)`);
    }

    return rendered;
  };

  const handleDownloadWillBegin = (params: Record<string, unknown> | undefined): void => {
    const parsed = downloadWillBeginSchema.safeParse(params ?? {});

    if (!parsed.success) {
      return;
    }

    const announced: BrowserToolDownload = {
      ...(parsed.data.guid === undefined ? {} : { guid: parsed.data.guid }),
      ...(parsed.data.suggestedFilename === undefined
        ? {}
        : { suggestedFilename: parsed.data.suggestedFilename }),
      ...(parsed.data.url === undefined ? {} : { url: parsed.data.url }),
      startedAt: Date.now(),
    };

    downloadBuffer.push(announced);

    if (downloadBuffer.length > MAX_BROWSER_TOOL_CONSOLE_MESSAGES) {
      downloadBuffer.shift();
    }

    // A guard that is still on duty for a late download learns about it now, not when the item exists.
    for (const listener of downloadListeners) {
      listener(announced);
    }
  };

  const watchDownloads = (listener: (download: BrowserToolDownload) => void): (() => void) => {
    downloadListeners.add(listener);

    return () => {
      downloadListeners.delete(listener);
    };
  };

  const watchFetchPauses = (
    listener: (params: Record<string, unknown> | undefined) => void
  ): (() => void) => {
    fetchPauseListeners.add(listener);

    return () => {
      fetchPauseListeners.delete(listener);
    };
  };

  const takeDownloads = (): readonly BrowserToolDownload[] => {
    const seen = [...downloadBuffer];

    downloadBuffer.length = 0;

    return seen;
  };

  const takeDialog = (): BrowserToolDialog | undefined => {
    const pending = dialog;

    dialog = undefined;

    return pending;
  };

  const watchDialogs = (listener: (opened: BrowserToolDialog) => void): (() => void) => {
    dialogListeners.add(listener);

    return () => {
      dialogListeners.delete(listener);
    };
  };

  const watchPageLoad = (listener: (event: BrowserToolPageLoadEvent) => void): (() => void) => {
    pageLoadListeners.add(listener);

    return () => {
      pageLoadListeners.delete(listener);
    };
  };

  /**
   * The origin of the document a granted script is about to run in, read in the
   * content-script world the page cannot forge, or `undefined` when the caller
   * holds no grant for it any more: the page can navigate after the gate read it.
   * An opaque origin is `undefined` too, even under a pattern that matches it:
   * two opaque documents look the same, so the script could not check its own.
   */
  const approvedDocumentOrigin = async (
    probe: IsolatedAgentProbe,
    scriptOrigins: readonly string[],
    frameId: number | undefined
  ): Promise<string | undefined> => {
    const { frames } = await readIsolatedFrames(probe);
    const origin = frames.find(frame => frame.id === String(frameId ?? MAIN_FRAME_ID))?.origin;

    return origin !== undefined &&
      toBrowserOrigin(origin) !== undefined &&
      scriptOrigins.some(pattern => originPatternMatches(pattern, origin))
      ? origin
      : undefined;
  };

  const runDocumentScript = async (
    script: string,
    options: {
      readonly frameId?: number | undefined;
      readonly scriptOrigins: readonly string[] | undefined;
      readonly timeoutMs?: number;
      readonly world?: TabEvalWorld;
    }
  ): Promise<BrowserToolCallResult> => {
    let expectedOrigin: string | undefined = undefined;

    try {
      await attach();

      if (options.scriptOrigins !== undefined && isolatedProbe !== undefined) {
        expectedOrigin = await approvedDocumentOrigin(
          isolatedProbe,
          options.scriptOrigins,
          options.frameId
        );

        if (expectedOrigin === undefined) {
          return { error: DOCUMENT_CHANGED_ERROR, ok: false };
        }
      }
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'The browser tool session is unavailable.',
        ok: false,
      };
    }

    return runScriptingPageScript({
      ...(expectedOrigin === undefined ? {} : { expectedOrigin }),
      ...(options.frameId === undefined ? {} : { frameId: options.frameId }),
      script,
      scriptingApi,
      tabId,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.world === undefined ? {} : { world: options.world }),
    });
  };

  /**
   * One scripting snapshot: the lines and refs of the top-level document, or of
   * the child frame `frameId` names for a target inside it, and for an agent
   * caller every child frame spliced in or withheld by its read grants. Every
   * ref outside the top-level document carries its frame id. `merge` keeps the
   * refs earlier snapshots registered (a targeted snapshot, a find).
   */
  const captureScriptingSnapshot = async (
    options: {
      readonly boxes: boolean;
      readonly depth: number | undefined;
      readonly frameId: number | undefined;
      readonly maxLines: number;
      readonly merge: boolean;
      readonly targetSelector: string | undefined;
    },
    call: ScriptingCallContext
  ): Promise<
    | { readonly lines: readonly string[]; readonly ok: true }
    | { readonly error: string; readonly ok: false }
  > => {
    const { boxes, depth, frameId, maxLines, merge, targetSelector } = options;
    const result = await runDocumentScript(
      buildSnapshotPageScript({
        boxes,
        depth,
        maxLines,
        refStart: scriptingRefCount,
        targetSelector,
      }),
      { frameId, scriptOrigins: call.scope?.scriptOrigins }
    );

    if (!result.ok) {
      return { error: result.error, ok: false };
    }

    const snapshot = parseScriptingSnapshotResult(result.value, maxLines);

    if (snapshot === undefined) {
      return { error: 'The page returned an invalid snapshot.', ok: false };
    }

    scriptingRefCount = snapshot.nextRef;

    const rootRefs: readonly BrowserToolRefEntry[] =
      frameId === undefined ? snapshot.refs : snapshot.refs.map(ref => ({ ...ref, frameId }));
    const { scope } = call;

    if (scope === undefined) {
      registerRefs(call.refs, shownRefEntries(rootRefs, snapshot.lines), { merge });

      return {
        lines: renderScriptingLines(snapshot.lines, {
          truncatedAt: snapshot.truncated ? maxLines : undefined,
        }),
        ok: true,
      };
    }

    // The page walker numbered each frame line by its own `querySelectorAll` over the live document, so the owners must be read after it, never from an inventory taken earlier: a frame added, removed or reordered in between would shift the indices and nest one frame's document under another's line.
    const frameTree = async (): Promise<IsolatedFrameTree | undefined> => {
      if (isolatedProbe === undefined) {
        return undefined;
      }

      const probed = await readIsolatedFrames(isolatedProbe);

      // Without the probe the inventory is the only frame list there is, and its owners cannot be re-read.
      if (probed.complete) {
        return probed;
      }

      const inventory = await scope.readFrames?.();

      return inventory?.owners === undefined
        ? undefined
        : { complete: inventory.complete, frames: inventory.frames, owners: inventory.owners };
    };

    const spliced = await spliceScriptingFrames(snapshot, depth, {
      allocateRef: () => {
        scriptingRefCount += 1;

        return `e${String(scriptingRefCount)}`;
      },
      frameTree,
      readFrame: async (childFrameId, maxDepth, timeoutMs) => {
        const frame = await runScriptingPageScript({
          frameId: childFrameId,
          script: buildSnapshotPageScript({
            boxes: false,
            depth: maxDepth,
            maxLines: MAX_BROWSER_TOOL_SNAPSHOT_LINES,
            refStart: 0,
            targetSelector: undefined,
          }),
          scriptingApi,
          tabId,
          timeoutMs,
        });
        const part = frame.ok
          ? parseScriptingSnapshotResult(frame.value, MAX_BROWSER_TOOL_SNAPSHOT_LINES)
          : undefined;

        if (part === undefined) {
          return;
        }

        // Normalize the executed document's origin as readIsolatedFrames does, so a child frame that navigated after the frame tree was probed cannot advance refs for content the caller cannot read.
        // A sandboxed document keeps its url but runs under an opaque origin, so the declared one decides first.
        const executedOrigin =
          part.origin === '' || part.origin === 'null'
            ? 'opaque:null'
            : (toBrowserOrigin(part.url) ?? part.origin);

        if (
          executedOrigin === undefined ||
          executedOrigin === '' ||
          !scope.readableOrigins.some(pattern => originPatternMatches(pattern, executedOrigin))
        ) {
          return;
        }

        return {
          frames: part.frames,
          lines: part.lines,
          origin: executedOrigin,
          refs: part.refs,
          truncated: part.truncated,
        };
      },
      readableOrigins: scope.readableOrigins,
      rootFrameId: frameId ?? MAIN_FRAME_ID,
    });
    const candidates = [
      ...new Set(spliced.lines.map(line => line.name.trim()).filter(name => name !== '')),
    ];
    const probes =
      isolatedProbe === undefined
        ? { hiddenText: new Set<string>(), sensitiveValues: [] }
        : await readIsolatedSnapshotProbes(isolatedProbe, spliced.readableFrameIds, candidates);
    const sensitiveValueSet = new Set(probes.sensitiveValues);
    const kept = spliced.lines.flatMap(line => {
      const applied = applyAgentSnapshotLine(line, {
        hiddenText: probes.hiddenText,
        sensitiveValues: sensitiveValueSet,
      });

      return applied === undefined ? [] : [applied];
    });
    const mask =
      probes.sensitiveValues.length === 0
        ? undefined
        : createSensitiveValueMasker(probes.sensitiveValues);
    const lines = renderScriptingLines(kept, {
      mask,
      truncatedAt: spliced.truncated ? MAX_BROWSER_TOOL_SNAPSHOT_LINES : undefined,
    });
    const dropped = new Set(spliced.readableFrameRefs);

    registerRefs(
      call.refs,
      shownRefEntries(
        [...rootRefs.filter(entry => !dropped.has(entry.ref)), ...spliced.refs],
        kept
      ),
      { merge }
    );

    return { lines, ok: true };
  };

  const resolveTargetArg = (
    refs: ReadonlyMap<string, BrowserToolRefEntry>,
    targetText: string
  ):
    | {
        readonly description: string;
        readonly frameId: number | undefined;
        readonly selector: string;
      }
    | { readonly error: string } => {
    const resolved = resolveScriptingTarget(refs, targetText);

    return resolved.kind === 'error' ? { error: resolved.error } : resolved;
  };

  /**
   * Starts a navigation and answers with the tab's title and url once the
   * browser reports the new document complete, like the debugger path does. A
   * same-document navigation (a fragment change) reports only its new url
   * while the tab keeps the previous document as its own, so the pre-navigation
   * url decides it: any other url-only update is a document still committing,
   * and a tab that reports complete before the new document commits is not done.
   * The wait is bounded: a page that never finishes loading answers with what
   * the tab shows then, and an action the browser never reports on at all
   * answers `nothingHappened` after a short grace instead of claiming a
   * navigation that did not run. A reported navigation keeps the full timeout.
   */
  const loadInTab = async (
    start: () => Promise<{ readonly error?: string }>,
    nothingHappened: string
  ): Promise<BrowserToolCallResult> => {
    const { onUpdated } = tabsApi;
    const getTab = tabsApi.get?.bind(tabsApi);

    if (onUpdated === undefined || getTab === undefined) {
      return { error: 'The browser tab API cannot report a page load.', ok: false };
    }

    const before = await readTabUrl(getTab, tabId);
    const loaded = Promise.withResolvers<void>();
    let loading = false;
    let quiet = false;
    let reported = false;
    let grace: ReturnType<typeof setTimeout> | undefined = undefined;
    const listener = (
      updatedTabId: number,
      changeInfo: {
        readonly pendingUrl?: string;
        readonly status?: string;
        readonly url?: string;
      }
    ): void => {
      if (updatedTabId !== tabId) {
        return;
      }

      loading ||= changeInfo.status === 'loading';

      // A load start, a pending url or a url change is the navigation this call started. A bare `complete` (a document the tab was already loading) and other tab state (a title, a favicon) belong to no navigation here.
      const navigated =
        changeInfo.status === 'loading' ||
        changeInfo.pendingUrl !== undefined ||
        changeInfo.url !== undefined;

      if (navigated) {
        reported = true;
        clearTimeout(grace);
      }

      if (loading && changeInfo.status === 'complete') {
        loaded.resolve();
        return;
      }

      // Only a fragment change on the document the tab already showed is a same-document navigation; any other url is a document still committing.
      if (
        !loading &&
        navigated &&
        changeInfo.url !== undefined &&
        before !== undefined &&
        before.split('#')[0] === changeInfo.url.split('#')[0]
      ) {
        loaded.resolve();
      }
    };
    const timer = setTimeout(loaded.resolve, SCRIPTING_NAVIGATION_TIMEOUT_MS);

    onUpdated.addListener(listener);

    try {
      const started = await start();

      if (started.error !== undefined) {
        return { error: started.error, ok: false };
      }

      // Nothing the browser reports arrives for an action that changed nothing (back with no history entry); a short grace ends that wait instead of the full timeout.
      grace = setTimeout(() => {
        if (!reported) {
          quiet = true;
          loaded.resolve();
        }
      }, SCRIPTING_NAVIGATION_QUIET_MS);
      await loaded.promise;
      clearTimeout(grace);
      const tab = await getTab(tabId);

      // A url the action left alone is no navigation: report it rather than a page the call never reached.
      if (quiet && (tab.url ?? '') === (before ?? '')) {
        return { error: nothingHappened, ok: false };
      }

      return { ok: true, value: { title: tab.title ?? '', url: tab.url ?? '' } };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'The navigation failed.',
        ok: false,
      };
    } finally {
      clearTimeout(timer);
      clearTimeout(grace);
      onUpdated.removeListener(listener);
    }
  };

  const navigateTab = async (
    url: string,
    scope?: BrowserToolCallScope
  ): Promise<BrowserToolCallResult> => {
    const update = tabsApi.update?.bind(tabsApi);
    const current = await tabsApi.get?.(tabId);
    let destination: URL | undefined = undefined;

    try {
      destination = new URL(url);
    } catch {
      try {
        destination = new URL(url, current?.url);
      } catch {
        return { error: `Invalid URL: ${url}`, ok: false };
      }
    }

    const navigateOrigins = scope?.navigateOrigins;
    const granted =
      navigateOrigins === undefined
        ? undefined
        : grantsNavigationOrigin(navigateOrigins, destination.href);

    if (granted === false) {
      return {
        error: `Navigating to ${url} needs a navigate grant for that origin (blocked).`,
        ok: false,
      };
    }

    if (
      !ALLOWED_NAVIGATION_PROTOCOLS.has(destination.protocol) &&
      !(granted === true && destination.protocol === 'file:')
    ) {
      const scheme = destination.protocol.slice(0, -1);
      return { error: `Refusing to navigate to a ${scheme}: URL.`, ok: false };
    }

    if (update === undefined) {
      return { error: 'The browser cannot navigate tabs through this API.', ok: false };
    }

    const { href } = destination;

    return loadInTab(async () => {
      await update(tabId, { url: href });

      return {};
    }, 'The page did not navigate.');
  };

  /**
   * The WebMCP tools the tab's top-level document registers, discovered once per
   * document and cached. `undefined` when the page cannot report them — no
   * scripting API, a failed discovery, or a malformed answer — so a caller
   * answers with its own "not available" error. Never throws: the agent gate
   * reads this before a call runs.
   */
  const discoverWebMcpTools = async (): Promise<readonly WebMcpToolDescriptor[] | undefined> => {
    if (webMcpDiscovery !== undefined) {
      return webMcpDiscovery.tools;
    }

    if (scriptingApi === undefined) {
      return undefined;
    }

    try {
      const discovery = await discoverWebMcpToolsInTab({ scriptingApi, tabId });

      if (!discovery.ok) {
        return undefined;
      }

      webMcpDiscovery = {
        documentId: discovery.value.documentId,
        tools: discovery.value.tools.filter(tool => isBoundedWebMcpTool(tool)),
      };

      return webMcpDiscovery.tools;
    } catch {
      return undefined;
    }
  };

  const runDebuggerOnlyTool = async (
    baseName: string,
    args: Record<string, unknown>
  ): Promise<BrowserToolCallResult> => {
    if (baseName === 'browser_console_messages') {
      const parsed = browserToolConsoleMessagesArgsSchema.safeParse(args);

      if (!parsed.success) {
        return { error: 'browser_console_messages arguments were invalid.', ok: false };
      }

      return {
        ok: true,
        value: formatConsoleMessages(
          readConsoleMessages({ all: parsed.data.all === true }),
          parsed.data.level ?? 'info'
        ),
      };
    }

    if (baseName === 'browser_network_requests') {
      return { ok: true, value: formatNetworkRequests([...networkById.values()]) };
    }

    if (baseName === 'browser_network_request') {
      const parsed = browserToolNetworkRequestArgsSchema.safeParse(args);

      if (!parsed.success) {
        return { error: 'browser_network_request arguments were invalid.', ok: false };
      }

      const requests = [...networkById.values()];
      const byNumber =
        parsed.data.number === undefined ? undefined : requests[parsed.data.number - 1];
      const byId =
        parsed.data.requestId === undefined ? undefined : networkById.get(parsed.data.requestId);
      const request = byId ?? byNumber;

      if (request === undefined) {
        return {
          error: 'No matching network request. List the network requests for the numbered list.',
          ok: false,
        };
      }

      let detail = formatNetworkRequestDetail(request);

      if (parsed.data.part === 'body') {
        try {
          const body = await send('Network.getResponseBody', { requestId: request.requestId });
          const parsedBody = networkBodySchema.safeParse(body);

          detail += parsedBody.success
            ? `\nresponse body: ${renderResponseBody(
                parsedBody.data.body,
                parsedBody.data.base64Encoded === true
              )}`
            : '\nresponse body: unavailable.';
        } catch (error) {
          detail += `\nresponse body: ${error instanceof Error ? error.message : 'unavailable'}`;
        }
      }

      return { ok: true, value: detail };
    }

    if (baseName === 'browser_handle_dialog') {
      const parsed = browserToolHandleDialogArgsSchema.safeParse(args);

      if (!parsed.success) {
        return { error: 'browser_handle_dialog needs an accept argument.', ok: false };
      }

      const pending = takeDialog();

      if (pending === undefined) {
        return { error: 'No dialog is currently open.', ok: false };
      }

      try {
        await send('Page.handleJavaScriptDialog', {
          accept: parsed.data.accept,
          ...(parsed.data.promptText === undefined ? {} : { promptText: parsed.data.promptText }),
        });
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : 'Answering the dialog failed.',
          ok: false,
        };
      }

      return {
        ok: true,
        value: parsed.data.accept ? 'Accepted the dialog.' : 'Dismissed the dialog.',
      };
    }

    return {
      error: `${toKiloBrowserToolName(baseName)} runs through the debugger tool handlers, not the scripting tool path.`,
      ok: false,
    };
  };

  const runCallTool = async (
    toolName: string,
    args: Record<string, unknown>,
    call: ScriptingCallContext
  ): Promise<BrowserToolCallResult> => {
    const { refs } = call;
    const runPageTool = (
      script: string,
      options: {
        readonly frameId?: number | undefined;
        readonly timeoutMs?: number;
        readonly world?: TabEvalWorld;
      } = {}
    ): Promise<BrowserToolCallResult> =>
      runDocumentScript(script, { ...options, scriptOrigins: call.scope?.scriptOrigins });
    const baseName = toolName.startsWith(KILO_BROWSER_TOOL_PREFIX)
      ? toolName.slice(KILO_BROWSER_TOOL_PREFIX.length)
      : toolName;
    const firefoxUnsupported = getFirefoxUnsupportedToolError(toolName);

    if (firefoxUnsupported !== undefined) {
      return backend === 'scripting'
        ? { error: firefoxUnsupported, ok: false }
        : runDebuggerOnlyTool(baseName, args);
    }

    switch (baseName) {
      case 'browser_click': {
        const parsed = browserToolClickArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_click needs a target and valid options.', ok: false };
        }

        const resolved = resolveTargetArg(refs, parsed.data.target);

        if ('error' in resolved) {
          return { error: resolved.error, ok: false };
        }

        return runPageTool(
          buildClickPageScript({
            button: parsed.data.button ?? 'left',
            description: parsed.data.element ?? resolved.description,
            doubleClick: parsed.data.doubleClick ?? false,
            guardPlain: requiresPlainTarget(call.scope, parsed.data.target),
            modifiers: parsed.data.modifiers ?? [],
            selector: resolved.selector,
          }),
          { frameId: resolved.frameId }
        );
      }

      case 'browser_drop': {
        const parsed = browserToolDropArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_drop needs a target and data or paths.', ok: false };
        }

        const resolved = resolveTargetArg(refs, parsed.data.target);

        if ('error' in resolved) {
          return { error: resolved.error, ok: false };
        }

        const paths = parsed.data.paths ?? [];

        if (paths.length > 0) {
          return { error: SCRIPTING_DROP_PATHS_UNAVAILABLE_ERROR, ok: false };
        }

        return runPageTool(
          buildDropPageScript({
            data: parsed.data.data ?? {},
            selector: resolved.selector,
          }),
          { frameId: resolved.frameId }
        );
      }

      case 'browser_evaluate': {
        const parsed = browserToolEvaluateArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_evaluate needs a function argument.', ok: false };
        }

        let selector: string | undefined = undefined;
        let frameId: number | undefined = undefined;

        if (parsed.data.target !== undefined) {
          const resolved = resolveTargetArg(refs, parsed.data.target);

          if ('error' in resolved) {
            return { error: resolved.error, ok: false };
          }

          ({ frameId, selector } = resolved);
        }

        // Model-authored code must run in MAIN world so it never reaches extension-privileged content-script APIs.
        return runPageTool(
          buildEvaluatePageScript({ functionText: parsed.data.function, selector }),
          { frameId, world: 'MAIN' }
        );
      }

      case 'browser_fill_form': {
        const parsed = browserToolFillFormArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_fill_form needs a fields array.', ok: false };
        }

        const fields: {
          readonly guardPlain: boolean;
          readonly name: string;
          readonly selector: string;
          readonly type: string;
          readonly value: string | boolean;
        }[] = [];
        const fieldFrameIds = new Set<number | undefined>();

        for (const field of parsed.data.fields) {
          const resolved = resolveTargetArg(refs, field.target);

          if ('error' in resolved) {
            return { error: resolved.error, ok: false };
          }

          fieldFrameIds.add(resolved.frameId);

          const value = field.value ?? '';
          const parsedBoolean = booleanValueSchema.safeParse(value);

          fields.push({
            guardPlain: requiresPlainTarget(call.scope, field.target),
            name: field.name,
            selector: resolved.selector,
            type: field.type,
            value: parsedBoolean.success ? parsedBoolean.data : String(value),
          });
        }

        if (fieldFrameIds.size > 1) {
          return {
            error:
              'browser_fill_form fields live in different frames: fill each frame with its own call.',
            ok: false,
          };
        }

        const [frameId] = fieldFrameIds;

        return runPageTool(buildFillFormPageScript({ fields }), { frameId });
      }

      case 'browser_find': {
        const parsed = browserToolFindArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_find arguments were invalid.', ok: false };
        }

        if ((parsed.data.text === undefined) === (parsed.data.regex === undefined)) {
          return { error: 'browser_find needs exactly one of "text" or "regex".', ok: false };
        }

        let targetSelector: string | undefined = undefined;
        let targetFrameId: number | undefined = undefined;

        if (parsed.data.target !== undefined) {
          const resolved = resolveTargetArg(refs, parsed.data.target);

          if ('error' in resolved) {
            return { error: resolved.error, ok: false };
          }

          ({ frameId: targetFrameId, selector: targetSelector } = resolved);
        }

        const needle = (parsed.data.text ?? '').toLowerCase();
        const pattern =
          parsed.data.regex === undefined
            ? undefined
            : compileSearchPattern(parsed.data.regex, 'iu');

        if (pattern?.ok === false) {
          return {
            error: `browser_find: /${parsed.data.regex ?? ''}/ ${
              pattern.unsafe ? UNSAFE_PATTERN_PROBLEM : 'is not a valid regular expression.'
            }`,
            ok: false,
          };
        }

        const matches = (line: string): boolean =>
          pattern === undefined ? line.toLowerCase().includes(needle) : pattern.test(line);

        // A find reads the same tree a snapshot does and only adds refs: the last snapshot's refs keep resolving.
        const captured = await captureScriptingSnapshot(
          {
            boxes: false,
            depth: parsed.data.depth,
            frameId: targetFrameId,
            maxLines: MAX_BROWSER_TOOL_FIND_LINES,
            merge: true,
            targetSelector,
          },
          call
        );

        if (!captured.ok) {
          return captured;
        }

        const { lines } = captured;
        const blocks = lines.flatMap((line, index) =>
          matches(line)
            ? [
                lines
                  .slice(Math.max(0, index - FIND_CONTEXT_LINES), index + FIND_CONTEXT_LINES + 1)
                  .join('\n'),
              ]
            : []
        );

        if (blocks.length === 0) {
          return {
            ok: true,
            value:
              parsed.data.text === undefined
                ? `No matches for /${parsed.data.regex ?? ''}/.`
                : `No matches for "${parsed.data.text}".`,
          };
        }

        return {
          ok: true,
          value: `Found ${String(blocks.length)} matching line(s):\n\n${blocks.join('\n--\n')}`,
        };
      }

      case 'browser_hover': {
        const parsed = browserToolTargetArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_hover needs a target.', ok: false };
        }

        const resolved = resolveTargetArg(refs, parsed.data.target);

        if ('error' in resolved) {
          return { error: resolved.error, ok: false };
        }

        return runPageTool(buildHoverPageScript({ selector: resolved.selector }), {
          frameId: resolved.frameId,
        });
      }

      case 'browser_navigate': {
        const parsed = browserToolNavigateArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_navigate needs a url.', ok: false };
        }

        return navigateTab(parsed.data.url, call.scope);
      }

      case 'browser_navigate_back': {
        // Only an agent call carries a scope, and its navigate grant needs a destination to check.
        if (call.scope !== undefined) {
          return { error: SCRIPTING_BACK_UNVERIFIABLE_ERROR, ok: false };
        }

        return loadInTab(async () => {
          const back = await runPageTool(buildNavigateBackPageScript());

          return back.ok ? {} : { error: back.error };
        }, 'The page has no history entry to go back to.');
      }

      case 'browser_press_key': {
        const parsed = browserToolPressKeyArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_press_key needs a key.', ok: false };
        }

        // The key goes to the document that holds the focus: the frame of the last successful type, else the tab's own.
        return runPageTool(
          buildPressKeyPageScript({
            guardPlain: requiresPlainTarget(call.scope),
            key: parsed.data.key,
          }),
          {
            frameId: callerFocus(call.callerKey).frameId,
          }
        );
      }

      case 'browser_resize': {
        const parsed = browserToolResizeArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_resize needs numeric width and height.', ok: false };
        }

        if (!Number.isFinite(parsed.data.width) || !Number.isFinite(parsed.data.height)) {
          return { error: 'browser_resize needs finite width and height.', ok: false };
        }

        if (parsed.data.width <= 0 || parsed.data.height <= 0) {
          return { error: 'browser_resize needs positive width and height.', ok: false };
        }

        return runPageTool(
          buildResizePageScript({ height: parsed.data.height, width: parsed.data.width })
        );
      }

      case 'browser_select_option': {
        const parsed = browserToolSelectOptionArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_select_option needs a target and values.', ok: false };
        }

        const resolved = resolveTargetArg(refs, parsed.data.target);

        if ('error' in resolved) {
          return { error: resolved.error, ok: false };
        }

        return runPageTool(
          buildSelectOptionPageScript({
            guardPlain: requiresPlainTarget(call.scope, parsed.data.target),
            selector: resolved.selector,
            values: parsed.data.values,
          }),
          { frameId: resolved.frameId }
        );
      }

      case 'browser_snapshot': {
        const parsed = browserToolSnapshotArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_snapshot arguments were invalid.', ok: false };
        }

        let targetSelector: string | undefined = undefined;
        let targetFrameId: number | undefined = undefined;

        if (parsed.data.target !== undefined) {
          const resolved = resolveTargetArg(refs, parsed.data.target);

          if ('error' in resolved) {
            return { error: resolved.error, ok: false };
          }

          ({ frameId: targetFrameId, selector: targetSelector } = resolved);
        }

        const captured = await captureScriptingSnapshot(
          {
            boxes: parsed.data.boxes ?? false,
            depth: parsed.data.depth,
            frameId: targetFrameId,
            maxLines: MAX_BROWSER_TOOL_SNAPSHOT_LINES,
            merge: targetSelector !== undefined,
            targetSelector,
          },
          call
        );

        if (!captured.ok) {
          return captured;
        }

        const note =
          parsed.data.filename === undefined
            ? ''
            : `\nFilename "${parsed.data.filename}" was not written: this extension has no workspace root, so the snapshot is returned inline.`;

        return { ok: true, value: `${captured.lines.join('\n')}${note}` };
      }

      case 'browser_take_screenshot': {
        const parsed = browserToolScreenshotArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_take_screenshot arguments were invalid.', ok: false };
        }

        const screenshot = await getViewportScreenshotWithTabsApi({ tabId, tabsApi });

        if (!screenshot.ok) {
          return { error: screenshot.error, ok: false };
        }

        const value = viewportScreenshotSchema.safeParse(screenshot.value);

        if (!value.success) {
          return { error: 'The screenshot API returned an invalid image.', ok: false };
        }

        const limitations: string[] = [];

        if (parsed.data.fullPage === true) {
          limitations.push('fullPage');
        }
        if (parsed.data.target !== undefined) {
          limitations.push('target (element clip)');
        }
        if (parsed.data.type !== undefined && parsed.data.type !== 'png') {
          limitations.push(`type=${parsed.data.type}`);
        }

        const note =
          limitations.length === 0
            ? 'Captured the visible viewport.'
            : `Captured the visible viewport; this browser cannot honour ${limitations.join(', ')} without a debugger protocol.`;

        return { ok: true, value: { ...value.data, note } };
      }

      case 'browser_type': {
        const parsed = browserToolTypeArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_type needs a target and text.', ok: false };
        }

        const resolved = resolveTargetArg(refs, parsed.data.target);

        if ('error' in resolved) {
          return { error: resolved.error, ok: false };
        }

        const typed = await runPageTool(
          buildTypePageScript({
            guardPlain: requiresPlainTarget(call.scope, parsed.data.target),
            selector: resolved.selector,
            slowly: parsed.data.slowly ?? false,
            submit: parsed.data.submit ?? false,
            text: parsed.data.text,
          }),
          { frameId: resolved.frameId }
        );

        // A following `browser_press_key` (Enter to submit, Tab to move on) belongs to this field's document, not the top one. A type that failed moved no focus, so the previous target stands.
        if (typed.ok) {
          callerFocus(call.callerKey).frameId = resolved.frameId;
        }

        return typed;
      }

      case 'browser_wait_for': {
        const parsed = browserToolWaitForArgsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: 'browser_wait_for arguments were invalid.', ok: false };
        }

        const requested = [parsed.data.text, parsed.data.textGone, parsed.data.time].filter(
          value => value !== undefined
        ).length;

        if (requested !== 1) {
          return {
            error: 'browser_wait_for needs exactly one of "time", "text" or "textGone".',
            ok: false,
          };
        }

        const waitMs =
          parsed.data.time === undefined
            ? MAX_BROWSER_TOOL_WAIT_MS
            : Math.min(Math.round(parsed.data.time * 1000), MAX_BROWSER_TOOL_WAIT_MS);

        return runPageTool(
          buildWaitForPageScript({
            text: parsed.data.text,
            textGone: parsed.data.textGone,
            waitMs,
          }),
          { timeoutMs: waitMs + 2000 }
        );
      }

      case 'browser_webmcp_call': {
        const parsed = webMcpCallArgumentsSchema.safeParse(args);

        if (!parsed.success) {
          return { error: webMcpCallArgumentError(parsed.error), ok: false };
        }

        if (scriptingApi === undefined) {
          return { error: 'WebMCP execution API is unavailable.', ok: false };
        }

        // Discovery and execution both happen in the tab's top-level document, so this handler requires a descriptor that names an origin and requires it to be the tab's own readable origin; the preflight makes the same decision for a CLI agent, and this check is what holds for a caller that has none.
        const tools = await discoverWebMcpTools();
        const discovery = webMcpDiscovery;

        if (tools === undefined || discovery === undefined) {
          return { error: 'WebMCP discovery returned an invalid result.', ok: false };
        }

        const tool = tools.find(candidate => candidate.name === parsed.data.name);

        if (tool === undefined) {
          return {
            error: `WebMCP tool "${parsed.data.name}" is not available. List the page's WebMCP tools first.`,
            ok: false,
          };
        }

        if (tool.origin === '') {
          return {
            error: `WebMCP tool "${parsed.data.name}" does not name the origin it belongs to, so the call was refused.`,
            ok: false,
          };
        }

        // The descriptor's origin is page-chosen and execution happens in the tab's own document: a call runs only when the tab's readable origin is the one the tool names.
        const getTab = tabsApi.get?.bind(tabsApi);
        const tabOrigin =
          getTab === undefined ? undefined : toBrowserOrigin(await readTabUrl(getTab, tabId));

        if (tabOrigin === undefined) {
          return {
            error: `WebMCP tool "${parsed.data.name}" reports origin ${tool.origin}, but the tab's own origin cannot be read, so the call was refused.`,
            ok: false,
          };
        }

        if (tabOrigin !== tool.origin) {
          return {
            error: `WebMCP tool "${parsed.data.name}" reports origin ${tool.origin} but runs in the tab's own document (${tabOrigin}), so the call was refused.`,
            ok: false,
          };
        }

        const signature = buildWebMcpDefinitionSignature(tool);
        const result = await executeWebMcpToolInTab({
          arguments: JSON.stringify(parsed.data.params ?? {}),
          definitionSignature: signature,
          documentId: discovery.documentId,
          scriptingApi,
          tabId,
          toolName: parsed.data.name,
        });

        return result.ok ? { ok: true, value: result.value } : { error: result.error, ok: false };
      }

      case 'browser_webmcp_list': {
        if (scriptingApi === undefined) {
          return { error: 'WebMCP discovery API is unavailable.', ok: false };
        }

        const tools = await discoverWebMcpTools();

        if (tools === undefined) {
          return { error: 'WebMCP discovery returned an invalid result.', ok: false };
        }

        const shown = readableWebMcpTools(tools, call.scope?.readableOrigins);

        if (shown.length === 0) {
          return { ok: true, value: 'No WebMCP tools are available on this page.' };
        }

        return {
          ok: true,
          value: shown
            .map(
              tool =>
                `- ${tool.name}: ${tool.title}${tool.description === '' ? '' : ` — ${tool.description}`}`
            )
            .join('\n'),
        };
      }

      default: {
        return { error: `${toolName} is not a browser tool this session can run.`, ok: false };
      }
    }
  };

  const evaluateInTab = async (
    code: string,
    timeoutMs?: number,
    expectedOrigin?: string
  ): Promise<EvalTabResult> => {
    if (disposed) {
      return { error: BROWSER_TOOL_SESSION_DISPOSED_ERROR, ok: false };
    }

    // Page code answers nothing while a dialog is open: refusing here fails at once instead of sitting out the eval's timeout.
    if (dialog !== undefined) {
      return { error: BROWSER_TOOL_DIALOG_OPEN_ERROR, ok: false };
    }

    try {
      await attach();
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : 'The browser tool session is unavailable.',
        ok: false,
      };
    }

    if (debuggerApi === undefined) {
      if (scriptingApi === undefined) {
        return { error: 'Tab evaluation API is unavailable.', ok: false };
      }

      return evalInTabWithScripting({
        code,
        scriptingApi,
        tabId,
        ...(expectedOrigin === undefined ? {} : { expectedOrigin }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    }

    return evaluateTabCode({
      code,
      ...(expectedOrigin === undefined ? {} : { expectedOrigin }),
      isolatedWorld,
      send: (method, params) => Promise.resolve(debuggerApi.sendCommand(target, method, params)),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  };

  const getToolUnavailableError = (tool: string): string | undefined =>
    backend === 'scripting' ? getFirefoxUnsupportedToolError(tool) : undefined;

  const isolatedProbe: IsolatedAgentProbe | undefined =
    backend === 'scripting' && scriptingApi !== undefined
      ? async (request, frameIds) => {
          const results = await scriptingApi.executeScript({
            args: [request.kind, request.selector ?? ''],
            func: runIsolatedAgentProbe,
            target:
              frameIds === undefined
                ? { allFrames: true, tabId }
                : { frameIds: [...frameIds], tabId },
            world: 'ISOLATED',
          });

          return results.flatMap(entry =>
            entry.frameId === undefined || entry.error !== undefined
              ? []
              : [{ frameId: entry.frameId, result: entry.result }]
          );
        }
      : undefined;
  const isolatedProbeMember = isolatedProbe === undefined ? {} : { isolatedProbe };
  const trackedAttach: BrowserToolSession['attach'] = () => trackOperation(attach);
  const trackedCaptureViewportImage: BrowserToolSession['captureViewportImage'] = (
    format,
    options,
    guard
  ) => trackOperation(() => captureViewportImage(format, options, guard));
  const trackedEvaluateInTab: BrowserToolSession['evaluateInTab'] = (
    code,
    timeoutMs,
    expectedOrigin
  ) => trackOperation(() => evaluateInTab(code, timeoutMs, expectedOrigin));
  const trackedResolveTarget = (
    targetText: string,
    refs: ReadonlyMap<string, BrowserToolRefEntry>
  ): Promise<BrowserToolResolvedTarget | undefined> =>
    trackOperation(() => resolveTarget(targetText, refs));
  const trackedSend: BrowserToolSession['send'] = (method, params, sessionId) =>
    trackOperation(() => send(method, params, sessionId));

  const createCallerView = (
    callerKey: string,
    refs: Map<string, BrowserToolRefEntry>,
    guard?: BrowserToolCallGuard
  ): BrowserToolSession => {
    const throwIfCancelled = (): void => {
      if (guard?.cancelled() === true) {
        throw new Error(TAB_TAKEN_ERROR);
      }
    };

    return {
      attach: trackedAttach,
      backend,
      ...isolatedProbeMember,
      bindCaller: nextKey => createCallerView(nextKey, callerRefs(nextKey), guard),
      callTool: (toolName, args, scope) => {
        throwIfCancelled();

        return trackOperation(() => runCallTool(toolName, args ?? {}, { callerKey, refs, scope }));
      },
      captureViewportImage: (format, options, callGuard) => {
        throwIfCancelled();
        // The capture checks the same guard before each command it sends, so a take-over mid-capture stops it.
        return trackedCaptureViewportImage(format, options, callGuard ?? guard);
      },
      childFrames: () => new Map(childFrames),
      consoleMessages: readConsoleMessages,
      discoverWebMcpTools,
      // A caller view owns only its ref registry: disposing it must not detach the tab's shared attachment.
      dispose: () => {
        refs.clear();
        refsByCaller.delete(callerKey);
        focusedFrames.delete(callerKey);
        return Promise.resolve();
      },
      disposeCaller: key => {
        refsByCaller.get(key)?.clear();
        refsByCaller.delete(key);
        focusedFrames.delete(key);
      },
      downloads: () => [...downloadBuffer],
      evaluateInTab: trackedEvaluateInTab,
      getToolUnavailableError,
      isAttached: () => attached,
      networkRequests: () => [...networkById.values()],
      networkRequestsSinceLoad,
      pendingDialog: () => dialog,
      probeWorlds,
      registerRefs: (entries, options) => {
        registerRefs(refs, entries, options);
      },
      releaseAttachment,
      resolveTarget: targetText => {
        throwIfCancelled();
        return trackedResolveTarget(targetText, refs);
      },
      send: (method, params, sessionId) => {
        throwIfCancelled();
        return trackedSend(method, params, sessionId);
      },
      takeDialog,
      takeDownloads,
      viewportState,
      watchDialogs,
      watchDownloads,
      watchFetchPauses,
      watchPageLoad,
    };
  };

  // Subscribe before any attach so a detach that lands during attach is not missed.
  debuggerApi?.onDetach.addListener(handleDetach);
  debuggerApi?.onEvent.addListener(handleEvent);
  tabsApi.onRemoved?.addListener(handleTabRemoved);

  if (backend === 'scripting') {
    tabsApi.onUpdated?.addListener(handleScriptingTabUpdated);
  }

  return {
    attach: trackedAttach,
    backend,
    ...isolatedProbeMember,
    bindCaller: (callerKey, guard) => createCallerView(callerKey, callerRefs(callerKey), guard),
    callTool: (toolName, args, scope) =>
      trackOperation(() =>
        runCallTool(toolName, args ?? {}, {
          callerKey: UNBOUND_CALLER_KEY,
          refs: defaultRefs,
          scope,
        })
      ),
    captureViewportImage: trackedCaptureViewportImage,
    childFrames: () => new Map(childFrames),
    consoleMessages: readConsoleMessages,
    discoverWebMcpTools,
    dispose,
    disposeCaller: callerKey => {
      refsByCaller.get(callerKey)?.clear();
      refsByCaller.delete(callerKey);
      focusedFrames.delete(callerKey);
    },
    downloads: () => [...downloadBuffer],
    evaluateInTab: trackedEvaluateInTab,
    getToolUnavailableError,
    isAttached: () => attached,
    networkRequests: () => [...networkById.values()],
    networkRequestsSinceLoad,
    pendingDialog: () => dialog,
    probeWorlds,
    registerRefs: (entries, options) => {
      registerRefs(defaultRefs, entries, options);
    },
    releaseAttachment,
    resolveTarget: targetText => trackedResolveTarget(targetText, defaultRefs),
    send: trackedSend,
    takeDialog,
    takeDownloads,
    viewportState,
    watchDialogs,
    watchDownloads,
    watchFetchPauses,
    watchPageLoad,
  };
};
