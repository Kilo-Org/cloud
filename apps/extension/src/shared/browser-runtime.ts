/* eslint-disable import/max-dependencies, max-lines -- One runtime owns the serial chain, leases, tab groups and the agent gate; splitting it would scatter the per-tab ordering contract. */
import { z } from 'zod';
import {
  AGENT_TAB_OUTSIDE_GROUP_ERROR,
  alsoStoppedDownloadsText,
  canStartDownload,
  createStepTokenStore,
  DOWNLOAD_PERMISSION_MISSING_ERROR,
  DOWNLOAD_PERMISSION_REQUIRED_ERROR,
  DOWNLOAD_BLOCKED_BY_BROWSER_ERROR,
  DOWNLOAD_STEP_TAB_GONE_ERROR,
  downloadsStoppedWithoutPermissionError,
  downloadTierOf,
  hashBrowserToolArguments,
  hashStepTokenArguments,
  isOriginGranted,
  NEEDS_PERMISSION_ERROR,
  ORIGIN_CHANGED_ERROR,
  parseToolArguments,
  SENSITIVE_REASON,
  STEP_TOKEN_TTL_MS,
  toBrowserOrigin,
} from './browser-agent-checks';
import type {
  BrowserGrant,
  BrowserOriginChanged,
  BrowserPermissionItem,
  DownloadTier,
  StepTokenBinding,
  StepTokenNeed,
  StepTokenStore,
} from './browser-agent-checks';
import { postAgentNavigate, preflightAgentCall, takeStartedDownloads } from './browser-agent-gate';
import type { BrowserSensitiveStep } from './browser-agent-gate';
import { ATTRIBUTION_WAIT_MS, DOWNLOAD_PATH_SEPARATOR, targetOf } from './browser-download-hold';
import type {
  DownloadHold,
  DownloadHoldNavigation,
  DownloadHoldReport,
  DownloadSettle,
  DownloadSign,
  DownloadStep,
  DownloadTarget,
} from './browser-download-hold';
import {
  dispositionOf,
  DOWNLOAD_FAIL_REASON,
  DOWNLOAD_RESPONSE_PATTERNS,
  downloadResponseName,
  downloadResponsePause,
  INTERCEPT_IDLE_DISARM_MS,
  isDownloadResponse,
  needsBodySniff,
} from './browser-download-intercept';
import { isDownloadBody } from './browser-download-body-sniff';
import type { DownloadResponsePause } from './browser-download-intercept';
import {
  INTERCEPT_POLL_MS,
  INTERCEPT_START_GRACE_MS,
  INTERCEPT_WAIT_MS,
  interceptWait,
} from './browser-download-intercept-wait';
import type { InterceptWaitReading, InterceptWaitState } from './browser-download-intercept-wait';
import type {
  InterceptedStop,
  PersistedResponseInterceptState,
  ResponseInterceptPersistence,
} from './browser-download-intercept-state';
import {
  createAgentFrameReader,
  enableAgentFrameAutoAttach,
  withheldFramesOf,
} from './browser-agent-frames';
import type { AgentFrameInventory } from './browser-agent-frames';
import { createBrowserTabGroupController } from './browser-tab-groups';
import type {
  BrowserOpenSessionInput,
  BrowserSessionRef,
  BrowserShareTabInput,
  BrowserShareTabResult,
  BrowserTabGroupController,
  BrowserTabGroupAdoptResult,
  BrowserTabGroupOpenResult,
  BrowserTabGroupSessionSummary,
} from './browser-tab-groups';
import { browserCallerKey, TAB_BUSY_ERROR, TAB_TAKEN_ERROR } from './browser-caller';
import type { BrowserCaller } from './browser-caller';
import { clearBrowserToolResize } from './browser-tool-page-actions';
import {
  BrowserToolDialogOpenError,
  dialogRefusalText,
  isHandleDialogTool,
  modalStateText,
  watchForDialog,
  withModalState,
} from './browser-tool-dialog';
import { runKiloBrowserTool, toUpstreamToolName } from './browser-tool-dispatch';
import type { BrowserToolDispatchOptions } from './browser-tool-dispatch';
import { createBrowserToolSession } from './browser-tool-session';
import type {
  BrowserToolDialog,
  BrowserToolDownload,
  BrowserToolSession,
  BrowserToolTabsApi,
} from './browser-tool-session';
import { AGENT_TAB_WAIT_MS } from './browser-tab-leases';
import type { TabLeaseRegistry, TabSessionOwner } from './browser-tab-leases';
import { executeWebMcpToolInTab, getInspectableTab, isInspectablePageUrl } from './tab-debugger';
import type {
  BrowserScriptingApi,
  BrowserTabsApi,
  ChromeDebuggerApi,
  EvalTabResult,
} from './tab-debugger';
import { webMcpDispatchHooks } from './web-mcp-tools';

/** The grant pairs and step tokens one CLI agent call carries (SPEC "Protocol v1" `tools.call`). */
export interface BrowserAgentCallContext {
  readonly authorized: readonly BrowserGrant[];
  readonly sensitive?: readonly string[] | undefined;
}

export interface BrowserToolRunInput {
  /** Present only for an `agent` caller: the CLI's grants for this call. */
  readonly agent?: BrowserAgentCallContext | undefined;
  readonly arguments: unknown;
  readonly caller: BrowserCaller;
  readonly options?: Pick<BrowserToolDispatchOptions, 'now'> | undefined;
  /**
   * The call the model made, when the transport runs an equivalent one for it
   * (`browser_tabs new` becomes a navigate on the tab it opened). The step a
   * download is reported against, and the token binds, is this call.
   */
  readonly step?: { readonly arguments: unknown; readonly toolName: string } | undefined;
  readonly tabId: number;
  /** A panel sets this only after its take-over confirmation. */
  readonly takeOver?: boolean;
  /**
   * The caller's mode, when it has one: safe mode exposes only the read-only
   * tools, so a modal state must not name an answer it cannot call. Absent for a
   * CLI agent, whose tool set always has `browser_handle_dialog`.
   */
  readonly safeMode?: boolean;
  readonly title?: string;
  readonly toolName: string;
}

export type BrowserToolRunOutcome =
  | {
      readonly kind: 'needs_take_over';
      readonly owner: TabSessionOwner;
    }
  | {
      readonly kind: 'result';
      readonly result: EvalTabResult;
      /** Origins whose frames the agent could not read this call; the bridge puts them in `_meta`. */
      readonly withheldFrames?: readonly string[];
    }
  // The transport maps these onto JSON-RPC -32010 / -32012; the result carries the model-visible tool error.
  | {
      /** The page ran before the refusal: the CLI must not auto-retry, only a human may. */
      readonly afterAction?: boolean;
      readonly items: readonly BrowserPermissionItem[];
      readonly kind: 'needs_permission';
      readonly result: EvalTabResult;
      /** The step the approval is for, when this call is not the step that started the download. */
      readonly step?: { readonly argumentsHash: string; readonly tool: string } | undefined;
      readonly stepToken?: string | undefined;
    }
  | {
      readonly from: string;
      readonly kind: 'origin_changed';
      readonly result: EvalTabResult;
      readonly to: string;
    }
  // The transport maps this onto JSON-RPC -32005: this browser has no way to run the tool at all.
  | {
      readonly kind: 'unsupported';
      readonly result: EvalTabResult;
    };

export interface BrowserEvalRunInput {
  readonly caller: BrowserCaller;
  readonly code: string;
  readonly expectedOrigin: string;
  readonly tabId: number;
  readonly timeoutMs?: number;
}

export interface BrowserWebMcpExecuteRunInput {
  readonly arguments: string;
  readonly caller: BrowserCaller;
  readonly definitionSignature: string;
  readonly documentId: string;
  readonly tabId: number;
  /** A panel sets this only after its take-over confirmation. */
  readonly takeOver?: boolean;
  readonly toolName: string;
}

/** One tab a session opens for itself, after the gate allowed the call that needed it. */
export interface BrowserSessionTabInput {
  readonly sessionHandle: string;
}

export interface BrowserSessionTabResult {
  readonly groupId?: number | undefined;
  readonly tabId: number;
  readonly title: string;
  readonly url: string;
}

/** One download the browser created, as `chrome.downloads.onCreated` reports it. */
export interface BrowserDownloadItem {
  readonly filename?: string;
  readonly finalUrl?: string;
  /** ISO-8601 start time, used to tell this call's download from an older one at the same url. */
  readonly startTime?: string;
  readonly id: number;
  /** `chrome.downloads` lifecycle state; `complete` means `cancel` is too late and the file must be removed. */
  readonly state?: string;
  /** The page that started it; the only attribution a browser without `tabId` offers. */
  readonly referrer?: string;
  readonly tabId?: number;
  readonly url?: string;
}

/** The slice of `chrome.downloads` the agent's download guard uses. */
export interface BrowserDownloadsApi {
  readonly cancel: (downloadId: number) => Promise<void>;
  /** Drops the item from the download history; it does not delete a file. */
  readonly erase?: (query: { readonly id: number }) => Promise<void> | undefined;
  /** Deletes the file of a download `cancel` was too late to stop. */
  readonly removeFile?: (downloadId: number) => Promise<void> | undefined;
  /** Finds a download the browser created after the listener's window, by the url the call asked for, or one item by id. */
  readonly search?: (query: {
    readonly id?: number;
    /** ISO-8601, as `chrome.downloads.DownloadQuery.startedAfter` requires; a number is rejected. */
    readonly startedAfter?: string;
    readonly url?: string;
  }) => Promise<readonly BrowserDownloadItem[]> | undefined;
  readonly onCreated: {
    readonly addListener: (listener: (item: BrowserDownloadItem) => void) => void;
    readonly removeListener: (listener: (item: BrowserDownloadItem) => void) => void;
  };
}

/**
 * Short bounded windows for a test that runs on real timers. Production leaves
 * this unset and pays the module constants; a function resolves per use so a
 * test may switch to fake timers and keep the production windows it advances.
 */
export interface BrowserRuntimeTimings {
  readonly actionRendererSettleMs?: number;
  readonly announceGraceMs?: number;
  readonly announcePollMs?: number;
  readonly announcePolls?: number;
  readonly attributionWaitMs?: number;
  readonly bodySniffMs?: number;
  readonly guardLingerMs?: number;
  readonly holdSettleMs?: number;
  readonly interceptIdleDisarmMs?: number;
  readonly interceptPollMs?: number;
  readonly interceptStartGraceMs?: number;
  readonly interceptWaitMs?: number;
  readonly itemWaitMs?: number;
  readonly keptDownloadPollMs?: number;
  readonly keptDownloadPolls?: number;
  readonly navigateDownloadPollMs?: number;
  readonly navigateDownloadPolls?: number;
  readonly observePollMs?: number;
  readonly observePolls?: number;
  readonly settlePollMs?: number;
  readonly settlePolls?: number;
  readonly startGraceMs?: number;
}

export interface BrowserRuntimeDeps {
  readonly debuggerApi: ChromeDebuggerApi | undefined;
  /**
   * `chrome.downloads`, resolved per call: the optional permission can be
   * granted or revoked while this worker lives, so it is read at call time
   * rather than captured when the runtime was built.
   */
  readonly downloadsApi?: (() => BrowserDownloadsApi | undefined) | undefined;
  /**
   * The hold that decides a download before its file exists, where the browser
   * has `onDeterminingFilename`. Absent on Firefox, which has no event that
   * holds a download: there the legacy guard cancels a file after it starts.
   */
  readonly downloadHold?: DownloadHold | undefined;
  readonly leases: TabLeaseRegistry;
  /** Keeps armed interceptors and delayed stops across service-worker restarts. */
  readonly responseInterceptPersistence?: ResponseInterceptPersistence | undefined;
  /** The clock sensitive step tokens expire against; defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
  readonly scriptingApi: BrowserScriptingApi | undefined;
  /** The session's sensitive approvals; one store per background runtime. */
  readonly stepTokens?: StepTokenStore | undefined;
  /** Short bounded windows for a test on real timers; production leaves this unset. */
  readonly timings?: (() => BrowserRuntimeTimings | undefined) | undefined;
  /**
   * The tab groups agent sessions live in. Optional so a test can inject its
   * own; the runtime otherwise builds one from `tabsApi`, so the D9 boundary
   * and the session lifecycle are wired for every caller. Group titles still
   * need the transport that opens sessions and shares tabs (C3 item).
   */
  readonly tabGroups?: BrowserTabGroupController | undefined;
  readonly tabsApi: BrowserTabsApi & BrowserToolTabsApi;
}

export interface BrowserTabClaimInput {
  readonly caller: BrowserCaller;
  /**
   * The caller handing its lease over — a conversation's panel lease, so a run
   * can take the tab its own conversation holds instead of queueing behind the
   * turn that is waiting for it.
   */
  readonly from?: BrowserCaller;
  readonly tabId: number;
}

export interface BrowserRuntime {
  /** Gives a session its tab group back after it ended (`/browser adopt`). */
  readonly adoptEnded: (input: BrowserSessionRef) => Promise<BrowserTabGroupAdoptResult>;
  /**
   * Takes the tab's lease before the caller's first command, so a workflow run
   * navigates under the lease rather than rewriting the page under its holder.
   */
  readonly claimTab: (input: BrowserTabClaimInput) => Promise<boolean>;
  /** Ends a session: its group collapses, turns grey and becomes `Kilo · ended`. */
  readonly closeSession: (input: BrowserSessionRef) => Promise<void>;
  /** Records a tab the browser opened from one of a session's tabs, so the session may use it. */
  readonly noteTabCreated: (tabId: number, openerTabId: number | undefined) => Promise<void>;
  /** Revokes the session's access to tabs whose group was dissolved. */
  readonly noteTabGroupRemoved: (groupId: number) => Promise<void>;
  /** Revokes the session's access to a tab that left its group for another id (`-1` when ungrouped). */
  readonly noteTabGroupUpdated: (tabId: number, groupId: number) => Promise<void>;
  /** Drops the caller's ref registries for good; the tab sessions and leases stay alive for others. */
  readonly disposeCaller: (caller: BrowserCaller) => number;
  /** Tab closed or left the extension's reach: drop the session, its lease and its override. */
  readonly disposeTab: (tabId: number) => Promise<void>;
  /** Runs workflow `page` scripts through the tab's one attachment. */
  readonly evalInTab: (input: BrowserEvalRunInput) => Promise<EvalTabResult>;
  /** Runs one page-registered WebMCP tool under the caller's tab lease. */
  readonly executeWebMcpTool: (
    input: BrowserWebMcpExecuteRunInput
  ) => Promise<BrowserToolRunOutcome>;
  /** The sessions the group controller knows, for the settings UI. */
  readonly listSessions: () => BrowserTabGroupSessionSummary[];
  /** Creates the session's group `Kilo · <title>` (or tracks tabs without one). */
  readonly openSession: (input: BrowserOpenSessionInput) => Promise<BrowserTabGroupOpenResult>;
  /**
   * A session's own tab: created inactive in the last focused window and put in
   * its group, so an agent never takes the tab the user is looking at. Undefined
   * when this browser cannot create tabs.
   */
  readonly openSessionTab: (
    input: BrowserSessionTabInput
  ) => Promise<BrowserSessionTabResult | undefined>;
  /** One tab's current title and url, for the payload an opened tab reports. */
  readonly tabInfo: (
    tabId: number
  ) => Promise<{ readonly title: string; readonly url: string } | undefined>;
  /** Ends the caller's tab leases. Its refs survive, so the next turn can click by an earlier ref. */
  readonly releaseCaller: (caller: BrowserCaller) => number;
  /**
   * Brings back the sessions an earlier service worker stored, once, without
   * the tabs that closed while no worker ran. Agent calls await it first.
   */
  readonly restoreSessions: () => Promise<void>;
  /** Drops this caller's lease on one tab only: one finished call must not free its session's other tabs. */
  readonly releaseTab: (input: { readonly caller: BrowserCaller; readonly tabId: number }) => void;
  readonly runTool: (input: BrowserToolRunInput) => Promise<BrowserToolRunOutcome>;
  /** Moves the active tab (or the named one) into the session's group (`/browser share`). */
  readonly shareActiveTab: (input: BrowserShareTabInput) => Promise<BrowserShareTabResult>;
  /** Releases every armed response interceptor before the worker goes idle or unloads. */
  readonly suspend: () => Promise<void>;
}

/** How long a session waits for a tab it opened to commit, and how often it re-reads the tab while it waits. */
const TAB_COMMIT_TIMEOUT_MS = 10_000;
const TAB_COMMIT_POLL_MS = 50;

/**
 * How long the guard keeps listening after a call that started no download.
 * A click or a page load whose response headers arrive a moment later still
 * gets its file deleted, but the call itself does not wait for a download it
 * never started. Only a browser without `onDeterminingFilename` runs this
 * guard: where the hold exists it decides every item before its file exists.
 */
const DOWNLOAD_GUARD_LINGER_MS = 2000;

/**
 * How many calls may find an overdue stop still unknowable before its record
 * names the file as kept: a browser that cannot answer must not leave the
 * record waiting forever, and a file nobody could look for is reported, never
 * passed off as stopped.
 */
const OVERDUE_STOP_ATTEMPTS = 3;

/** How long an approved navigate waits for the browser to name the file it kept. */
const KEPT_DOWNLOAD_POLLS = 60;
const KEPT_DOWNLOAD_POLL_MS = 50;

/** How long a navigate that did not land on its destination waits for the download the browser owes it. */
const NAVIGATE_DOWNLOAD_POLL_MS = 20;
const NAVIGATE_DOWNLOAD_POLLS = 15;

/**
 * How many ended session handles the runtime remembers: enough that a guard
 * which outlives its session by a moment never opens a record nobody can
 * report, and bounded so a long-lived browser cannot grow it.
 */
const CLOSED_SESSION_LIMIT = 64;

/**
 * How many idle session handles the runtime keeps incarnation ids for: enough that a handle
 * reused right after closing still starts from a fresh id, and bounded so a long-lived
 * browser does not retain every handle it has seen.
 */
const SESSION_INCARNATION_LIMIT = 64;

/**
 * How long a refused `browser_tabs new` step remembers the tab it opened, and
 * how many such tabs are remembered at once: the approved repeat redeems its
 * token promptly, and an expired entry is memory.
 */
const STEP_TAB_TTL_MS = 2 * 60_000;
const STEP_TAB_LIMIT = 32;

/**
 * How long the guard waits for a download it stopped to reach `complete` or
 * `interrupted`. `cancel` resolves on an item that already finished, so the
 * only proof that no file exists is the item's own terminal state.
 */
const DOWNLOAD_SETTLE_POLL_MS = 100;
const DOWNLOAD_SETTLE_POLLS = 20;

/**
 * How long an act call looks for the download its own command started. The
 * browser creates the item a moment after the command returns, so a guard that
 * only listened would leave a file nobody was told about. A call pays the full
 * bounded poll window only when it saw a sign of a download; a call that saw no
 * sign spends one search, and observation stops at the first item it finds.
 */
const DOWNLOAD_OBSERVE_POLL_MS = 10;
const DOWNLOAD_OBSERVE_POLLS = 10;

/**
 * How long an act call waits for a download its own command started. A click
 * that started no navigation pays only the start grace: no document can turn
 * into a file. A navigation holds the call open while it is unanswered, and an
 * announced download for a short grace while the browser names the item,
 * because a file the model was never told about must not appear. All of it is
 * bounded.
 */
const DOWNLOAD_START_GRACE_MS = 40;
/**
 * How long a call that saw a sign of a download waits for the browser to create the item it announced. Chrome
 * creates it a moment after the announcement, and a loaded machine can take a few hundred milliseconds.
 */
const DOWNLOAD_ITEM_WAIT_MS = 1500;
const DOWNLOAD_ANNOUNCE_GRACE_MS = 250;
const DOWNLOAD_ANNOUNCE_POLL_MS = 10;
const DOWNLOAD_ANNOUNCE_POLLS = 120;

/**
 * How long a call waits for the hold's decision on its own download. The item is
 * created a moment after the command returns, and its decision is a cancel and
 * one read: this covers both, and stays far inside Chrome's 15 s hold release.
 */
const DOWNLOAD_HOLD_SETTLE_MS = 2000;

/**
 * How long an act call waits for the renderer to finish handling its gesture
 * before a guard reads what it started. A click's navigation and attachment
 * response are created asynchronously in the page, so the network events that
 * name the download can land after the input command itself has answered.
 */
const ACTION_RENDERER_SETTLE_MS = 250;

/** How long a response that names no media type may take to hand over its body before it is stopped unread. */
const INTERCEPT_BODY_SNIFF_MS = 1000;

type ResolvedRuntimeTimings = Required<BrowserRuntimeTimings>;

/** The windows every runtime pays unless a test passes shorter ones. */
const PRODUCTION_TIMINGS: ResolvedRuntimeTimings = {
  actionRendererSettleMs: ACTION_RENDERER_SETTLE_MS,
  announceGraceMs: DOWNLOAD_ANNOUNCE_GRACE_MS,
  announcePollMs: DOWNLOAD_ANNOUNCE_POLL_MS,
  announcePolls: DOWNLOAD_ANNOUNCE_POLLS,
  attributionWaitMs: ATTRIBUTION_WAIT_MS,
  bodySniffMs: INTERCEPT_BODY_SNIFF_MS,
  guardLingerMs: DOWNLOAD_GUARD_LINGER_MS,
  holdSettleMs: DOWNLOAD_HOLD_SETTLE_MS,
  interceptIdleDisarmMs: INTERCEPT_IDLE_DISARM_MS,
  interceptPollMs: INTERCEPT_POLL_MS,
  interceptStartGraceMs: INTERCEPT_START_GRACE_MS,
  interceptWaitMs: INTERCEPT_WAIT_MS,
  itemWaitMs: DOWNLOAD_ITEM_WAIT_MS,
  keptDownloadPollMs: KEPT_DOWNLOAD_POLL_MS,
  keptDownloadPolls: KEPT_DOWNLOAD_POLLS,
  navigateDownloadPollMs: NAVIGATE_DOWNLOAD_POLL_MS,
  navigateDownloadPolls: NAVIGATE_DOWNLOAD_POLLS,
  observePollMs: DOWNLOAD_OBSERVE_POLL_MS,
  observePolls: DOWNLOAD_OBSERVE_POLLS,
  settlePollMs: DOWNLOAD_SETTLE_POLL_MS,
  settlePolls: DOWNLOAD_SETTLE_POLLS,
  startGraceMs: DOWNLOAD_START_GRACE_MS,
};

const resolveRuntimeTimings = (
  overrides: BrowserRuntimeTimings | undefined
): ResolvedRuntimeTimings =>
  overrides === undefined
    ? PRODUCTION_TIMINGS
    : {
        actionRendererSettleMs:
          overrides.actionRendererSettleMs ?? PRODUCTION_TIMINGS.actionRendererSettleMs,
        announceGraceMs: overrides.announceGraceMs ?? PRODUCTION_TIMINGS.announceGraceMs,
        announcePollMs: overrides.announcePollMs ?? PRODUCTION_TIMINGS.announcePollMs,
        announcePolls: overrides.announcePolls ?? PRODUCTION_TIMINGS.announcePolls,
        attributionWaitMs: overrides.attributionWaitMs ?? PRODUCTION_TIMINGS.attributionWaitMs,
        bodySniffMs: overrides.bodySniffMs ?? PRODUCTION_TIMINGS.bodySniffMs,
        guardLingerMs: overrides.guardLingerMs ?? PRODUCTION_TIMINGS.guardLingerMs,
        holdSettleMs: overrides.holdSettleMs ?? PRODUCTION_TIMINGS.holdSettleMs,
        interceptIdleDisarmMs:
          overrides.interceptIdleDisarmMs ?? PRODUCTION_TIMINGS.interceptIdleDisarmMs,
        interceptPollMs: overrides.interceptPollMs ?? PRODUCTION_TIMINGS.interceptPollMs,
        interceptStartGraceMs:
          overrides.interceptStartGraceMs ?? PRODUCTION_TIMINGS.interceptStartGraceMs,
        interceptWaitMs: overrides.interceptWaitMs ?? PRODUCTION_TIMINGS.interceptWaitMs,
        itemWaitMs: overrides.itemWaitMs ?? PRODUCTION_TIMINGS.itemWaitMs,
        keptDownloadPollMs: overrides.keptDownloadPollMs ?? PRODUCTION_TIMINGS.keptDownloadPollMs,
        keptDownloadPolls: overrides.keptDownloadPolls ?? PRODUCTION_TIMINGS.keptDownloadPolls,
        navigateDownloadPollMs:
          overrides.navigateDownloadPollMs ?? PRODUCTION_TIMINGS.navigateDownloadPollMs,
        navigateDownloadPolls:
          overrides.navigateDownloadPolls ?? PRODUCTION_TIMINGS.navigateDownloadPolls,
        observePollMs: overrides.observePollMs ?? PRODUCTION_TIMINGS.observePollMs,
        observePolls: overrides.observePolls ?? PRODUCTION_TIMINGS.observePolls,
        settlePollMs: overrides.settlePollMs ?? PRODUCTION_TIMINGS.settlePollMs,
        settlePolls: overrides.settlePolls ?? PRODUCTION_TIMINGS.settlePolls,
        startGraceMs: overrides.startGraceMs ?? PRODUCTION_TIMINGS.startGraceMs,
      };

/**
 * One download this call stopped: its file is gone, still being written, or
 * kept under a name. Every outcome names the file, because a report that
 * arrives after its call has answered can only tell the model what it is.
 */
type DiscardOutcome =
  | { readonly kind: 'kept'; readonly filename: string }
  /** The cancel landed on an item the browser was still writing: the file that lands is deleted off the call's path. */
  | { readonly kind: 'pending'; readonly filename: string }
  | { readonly kind: 'removed'; readonly filename: string };

/** One download a guard stopped, by the tab and url that name the file it would have opened, and its file name. */
interface StoppedDownload {
  readonly filename?: string | undefined;
  readonly tabId?: number | undefined;
  readonly url?: string | undefined;
}

/** What a guard stopped: files it could not delete, the downloads it stopped, and the file each one was. */
interface GuardSettlement {
  readonly kept: readonly string[];
  readonly stopped: number;
  /** Every download this guard stopped or announced, in order: the first names the file an approval buys. */
  readonly stoppedItems?: readonly StoppedDownload[] | undefined;
  /**
   * The files the approval let through: the one file it bought. Empty when the call was not an approved repeat,
   * and empty for an approved repeat the browser never created an item for — Chrome's own limiter can refuse it.
   */
  readonly allowed?: readonly string[] | undefined;
}

/**
 * The guard for a browser without the optional `downloads` permission. A tab
 * cannot refuse a download itself — chrome.debugger blocks the download domain
 * — but it can intercept the response that would become one: a navigation whose
 * response carries `Content-Disposition: attachment` is aborted before its body
 * is delivered, so no file is ever created. Every other response is continued,
 * so an ordinary click pays one round trip. `undefined` when the target cannot
 * intercept, so the caller can refuse instead.
 */
/** One guard a call runs: `settle` reports which of the call's own downloads it stopped. */
interface DownloadGuard {
  readonly settle: () => Promise<GuardSettlement>;
}

/**
 * What a call redeemed, and what it buys: nothing, the step alone, the one file an approval names, or an approval
 * whose refusal named no url.
 */
type RedeemedApproval =
  | { readonly kind: 'none' }
  /** A step approval buys the step alone: it exempts no file, so the call runs one guard. */
  | { readonly kind: 'step' }
  | { readonly kind: 'file'; readonly need: StepTokenNeed }
  /** An approval whose refusal named no url: it exempts the one file its step starts. */
  | { readonly kind: 'unbounded' };

/**
 * The text an approved navigate reports when the file it started was kept.
 * Chrome answers such a navigation with `ERR_ABORTED` — there is no page to
 * load — so without this the model would read a kept file as a failure. The
 * item may still be in progress when it is found, so the name falls back to the
 * requested url until the browser fills the path in.
 */
const keptDownloadText = async (
  api: BrowserDownloadsApi | undefined,
  {
    destination,
    startedAt,
    timings,
  }: {
    readonly destination: string;
    readonly startedAt: number;
    readonly timings: ResolvedRuntimeTimings;
  }
): Promise<string | undefined> => {
  if (api?.search === undefined) {
    return undefined;
  }

  const requested = requestedFileName(destination);
  /** Whether the browser created a download at all: a navigate that started none keeps its own error. */
  let created = false;

  for (let attempt = 0; attempt < timings.keptDownloadPolls; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- the browser creates the download on its own schedule
      const found = await api.search({ url: destination });
      // `startedAfter` in the query misses items the browser has not finished naming, so the time filter is applied here.
      const item = (found ?? []).find(
        candidate =>
          candidate.startTime === undefined ||
          Number.isNaN(Date.parse(candidate.startTime)) ||
          Date.parse(candidate.startTime) >= startedAt
      );

      if (item !== undefined) {
        created = true;
        // An item the browser is still writing carries its target directory as the filename, not a file name: keep
        // Polling until the browser names the file it wrote, so the model is told a name it can look for.
        const name = item.filename?.split(DOWNLOAD_PATH_SEPARATOR).at(-1);

        if (name !== undefined && name !== '') {
          return `${name}: The file was downloaded; the page did not change.`;
        }
      }
    } catch {
      return undefined;
    }

    // eslint-disable-next-line no-await-in-loop -- bounded wait for the browser to name the item
    await after(timings.keptDownloadPollMs);
  }

  if (!created) {
    return undefined;
  }

  // The item never named itself inside the window: the file it kept is still the one the navigate asked for.
  return requested === undefined || requested === ''
    ? 'The file was downloaded; the page did not change.'
    : `${requested}: The file was downloaded; the page did not change.`;
};

/** A string argument of a tool call, or `undefined` when it is absent or empty. */
const argumentText = (value: unknown): string | undefined => {
  const parsed = NON_EMPTY_STRING.safeParse(value);

  return parsed.success ? parsed.data : undefined;
};

/**
 * The origin a dialog's answer is judged by, and whose grant decides whether
 * its message is readable: the frame's own recorded origin, which the browser
 * computes (so an `about:blank` child of a cross-origin frame carries that
 * frame's origin, not the tab's). A dialog whose frame the browser never named
 * or whose origin was never reported names none, and no grant can cover it.
 */
const dialogOriginOf = (dialog: BrowserToolDialog): string =>
  dialog.origin === undefined ? 'opaque:null' : (toBrowserOrigin(dialog.origin) ?? 'opaque:null');

/**
 * Whether a caller may read a dialog's message. A panel reads every page; an
 * agent reads the message only from an origin it holds a `read` grant for, as a
 * snapshot shows only those frames — judged by the same origin its answer acts in.
 */
const dialogMessageReadable = (
  dialog: BrowserToolDialog,
  agent: BrowserAgentCallContext | undefined
): boolean =>
  agent === undefined || isOriginGranted(agent.authorized, 'read', dialogOriginOf(dialog));

/** The tab a guard attributes a download to: its id and the page url a referrer is compared with. */
const guardTabOf = async (
  tabsApi: BrowserRuntimeDeps['tabsApi'],
  tabId: number
): Promise<{ readonly tabId: number; readonly url: string }> => {
  const tab = await tabsApi.get?.(tabId);

  return { tabId, url: tab?.url ?? '' };
};

const NON_EMPTY_STRING = z.string().min(1);

/** The one field of `Page.getFrameTree` this runtime reads: the main frame's document url. */
const FRAME_TREE_URL = z.object({
  frameTree: z.object({ frame: z.object({ url: z.string().optional() }).optional() }),
});

/** `origin` + `pathname`: the page identity a download's referrer is compared against. */
const pageOf = (url: string | undefined): string | undefined => {
  try {
    const parsed = new URL(url ?? '');

    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
};

/**
 * Whether this call started the download. The browser ties a download to a tab
 * (`tabId`) or, where it reports no tab, to the page that started it
 * (`referrer`); a download from a tab this call opened counts as the call's
 * own, and one with neither tie is the user's and is left alone, because
 * deleting someone else's file is worse than missing one.
 */
const startedByThisCall = (
  item: BrowserDownloadItem,
  tab: { readonly tabId: number; readonly url: string },
  tabIds: readonly number[]
): boolean => {
  if (item.tabId !== undefined) {
    return item.tabId === tab.tabId || tabIds.includes(item.tabId);
  }

  const referrer = pageOf(item.referrer);
  const page = pageOf(tab.url);

  return referrer !== undefined && page !== undefined && referrer === page;
};

/**
 * Stops one download of this call. The cancel is the call's own business; the
 * file the browser had already finished is deleted here too, because one read
 * of the item says whether there is one. An item the browser is still writing
 * is left to `finishDownload`: a call may not wait for a file nobody reads.
 */
const discardDownload = async (
  api: BrowserDownloadsApi,
  item: BrowserDownloadItem,
  timings: ResolvedRuntimeTimings
): Promise<DiscardOutcome> => {
  let cancelled = true;

  try {
    await api.cancel(item.id);
  } catch {
    // Too late for the cancel: the item's own state below says whether a file exists.
    cancelled = false;
  }

  // One read, never a poll: the item's state now is what the browser knows about its file.
  const current = await readDownload(api, item.id);
  const reached = current ?? item;

  // `interrupted` is the browser's own proof that no file exists.
  if (reached.state === 'interrupted') {
    return { filename: fileNameOf(reached), kind: 'removed' };
  }

  if (api.removeFile === undefined) {
    // Nothing can delete a file the browser wrote, so an uncancelled item is a file the user keeps.
    return cancelled
      ? { filename: fileNameOf(reached), kind: 'removed' }
      : { filename: fileNameOf(reached), kind: 'kept' };
  }

  if (reached.state === 'complete') {
    try {
      await api.removeFile(item.id);
      await api.erase?.({ id: item.id });

      return { filename: fileNameOf(reached), kind: 'removed' };
    } catch {
      return { filename: fileNameOf(reached), kind: 'kept' };
    }
  }

  // Still in progress: the call reports the download now, and whatever file lands is deleted off its path.
  void finishDownload(api, item.id, timings);

  return cancelled
    ? { filename: fileNameOf(reached), kind: 'removed' }
    : { filename: fileNameOf(reached), kind: 'pending' };
};

/** One read of a download's own state; `undefined` when the browser has no such item. */
const readDownload = async (
  api: BrowserDownloadsApi,
  id: number
): Promise<BrowserDownloadItem | undefined> => {
  try {
    const found = await api.search?.({ id });

    return found?.find(candidate => candidate.id === id);
  } catch {
    return undefined;
  }
};

/**
 * What one look for a download's own item found. `unknown` is not "nothing there": a browser with no search, or a
 * search that threw, has said nothing about the file, and a record may not claim that file is gone on that answer.
 */
type DownloadLookup =
  | { readonly item: BrowserDownloadItem; readonly kind: 'found' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unknown' };

/** One search for a download's own item, keeping a failed or missing search apart from an empty one. */
const lookUpDownload = async (api: BrowserDownloadsApi, id: number): Promise<DownloadLookup> => {
  if (api.search === undefined) {
    return { kind: 'unknown' };
  }

  try {
    const found = (await api.search({ id })) ?? [];
    const item = found.find(candidate => candidate.id === id);

    return item === undefined ? { kind: 'missing' } : { item, kind: 'found' };
  } catch {
    return { kind: 'unknown' };
  }
};

/**
 * Deletes the file of a download the call could not settle, after the call has
 * answered: the browser may need a moment to finish writing it, and the tab
 * must not wait for a file the model does not read.
 */
const finishDownload = async (
  api: BrowserDownloadsApi,
  id: number,
  timings: ResolvedRuntimeTimings
): Promise<void> => {
  await settledDownload(api, id, timings);

  try {
    await api.removeFile?.(id);
    await api.erase?.({ id });
  } catch {
    // No file was written, or this browser will not delete it; there is no caller left to tell.
  }
};

/** The name of the file a download wrote, for a refusal that has to name it. */
const fileNameOf = (item: BrowserDownloadItem): string => {
  const name =
    item.filename?.split(DOWNLOAD_PATH_SEPARATOR).pop() ??
    item.finalUrl?.split('/').pop() ??
    item.url?.split('/').pop();

  return name === undefined || name === '' ? 'the downloaded file' : name;
};

/**
 * The item's terminal state: `complete` or `interrupted`, or the item as the
 * browser still reports it when the bounded wait runs out. A missing item may
 * mean no item was reported or no usable search; `finishDownload` still asks
 * the browser to remove any file by id.
 */
const settledDownload = async (
  api: BrowserDownloadsApi,
  id: number,
  timings: ResolvedRuntimeTimings
): Promise<BrowserDownloadItem | undefined> => {
  for (let attempt = 0; attempt < timings.settlePolls; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- bounded wait for the browser to finish the item
    const item = await readDownload(api, id);

    if (item === undefined || item.state === 'complete' || item.state === 'interrupted') {
      return item;
    }

    // eslint-disable-next-line no-await-in-loop -- see above
    await after(timings.settlePollMs);
  }

  return readDownload(api, id);
};

/**
 * The download a navigate started, polled because the browser creates it on its
 * own schedule: a navigation that became a download never reaches its
 * destination, so this only runs for that case.
 */
const findNavigateDownloads = async ({
  api,
  navigation,
  owned,
  startedAt,
  timings,
}: {
  readonly api: BrowserDownloadsApi;
  readonly navigation: { readonly destination: string };
  readonly owned: (item: BrowserDownloadItem) => boolean;
  readonly startedAt: number;
  readonly timings: ResolvedRuntimeTimings;
}): Promise<readonly BrowserDownloadItem[]> => {
  for (let attempt = 0; attempt < timings.navigateDownloadPolls; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one search per bounded attempt
      const found = await api.search?.({
        // Chrome validates this as an ISO-8601 string; a number is a rejected query, not a wider window.
        startedAfter: new Date(startedAt).toISOString(),
        url: navigation.destination,
      });
      // The search matches by url alone, so the same file another tab started is not this navigate's.
      const mine = (found ?? []).filter(item => owned(item));

      if (mine.length > 0) {
        return mine;
      }
    } catch {
      // A search that fails leaves the listener's own window as the only evidence.
    }

    // eslint-disable-next-line no-await-in-loop -- bounded wait for the browser to create it
    await after(timings.navigateDownloadPollMs);
  }

  return [];
};

interface DownloadAttribution {
  /** A navigate's destination and a reader for the tab's url now: a navigation that became a download never reaches it. */
  readonly navigation?:
    | { readonly destination: string; readonly landed: () => Promise<boolean> }
    | undefined;
  /**
   * The step that owns this guard: the tool, arguments, session and tab that ran.
   * A download it stops is reported against that step, so the model repeats the
   * call that started the file rather than the call that carried the news.
   */
  readonly step?: DownloadStep | undefined;
  readonly tab: { readonly tabId: number; readonly url: string };
  /** Tabs this call owns, including one it opened. */
  readonly tabIds: () => readonly number[];
  /** What the tab says about the download this call started; absent when there is nothing to watch. */
  readonly witness?: DownloadWitness | undefined;
}

/**
 * How a refused download names the step that started it, so the model repeats
 * that step instead of the call that happened to carry the report.
 */
const downloadStepText = (toolName: string, args: Record<string, unknown>) => {
  if (toolName === 'browser_click') {
    const element =
      argumentText(args['element']) ??
      argumentText(args['target']) ??
      argumentText(args['selector']);

    return element === undefined
      ? { description: 'click', noun: 'click' }
      : { description: `click on '${element}'`, noun: 'click' };
  }

  if (toolName === 'browser_navigate') {
    const url = argumentText(args['url']);

    return url === undefined
      ? { description: 'navigation', noun: 'navigation' }
      : { description: `navigation to ${url}`, noun: 'navigation' };
  }

  return { description: `${toolName} call`, noun: 'call' };
};

/**
 * What the tab shows about the download a call's own command started: the
 * browser announces a download (`Browser.downloadWillBegin`) and records the
 * navigation that produced it. A call that started no navigation can still
 * produce a download. With a witness, settling pays the bounded start grace
 * (`DOWNLOAD_START_GRACE_MS`) until a sign appears. Once an announced download
 * or attachment response is seen, it waits up to `DOWNLOAD_ANNOUNCE_GRACE_MS`
 * for the browser to name the item; an otherwise unanswered document navigation
 * holds the call open until it is answered or the bounded poll budget
 * (`DOWNLOAD_ANNOUNCE_POLLS` × `DOWNLOAD_ANNOUNCE_POLL_MS`) runs out.
 */
interface DownloadWitness {
  /** The downloads the tab announced since the last read, drained so each is claimed exactly once. */
  readonly takeAnnounced: () => readonly BrowserToolDownload[];
  /**
   * Navigations this call started that the browser has not answered yet. Only a
   * document can turn into a download; an ordinary click's `fetch` must not
   * hold the call open.
   */
  readonly pendingNavigation: () => number;
  /** Whether a response this call received was served as an attachment, which is a download on its way. */
  readonly attachmentResponse: () => boolean;
  /**
   * The announcement itself, as it happens: a guard that stays on duty for a
   * late download has to know the browser named one before the item exists,
   * because the call that comes next may already be reading the report.
   */
  readonly watchAnnounced?:
    | ((listener: (download: BrowserToolDownload) => void) => () => void)
    | undefined;
}

/**
 * Where a call's linger goes. A guard that started no download stays armed
 * briefly for a late one, but it outlives its call: the runtime keeps the
 * linger per tab and the next download-capable call on that tab ends it first,
 * so an already answered guard never cancels a download a later call — an
 * approved repeat above all — started. The linger only stops files: what the
 * model is told about them belongs to the download ledger, which outlives it.
 */
interface LingerSink {
  /** A linger is now armed for this tab: `end` stops it acting on any download that starts later, and `since` is the call's own start. */
  readonly armed: (arm: { readonly end: () => void; readonly since: number }) => void;
  /** The linger ended, by its own window or by the runtime: the tab no longer holds one. */
  readonly ended: () => void;
}

/**
 * One download the runtime still owes a report for, from the browser's
 * announcement to the call that names it. It is keyed by the browser's own
 * identity — the announcement's guid, or the url it named, then the item's id
 * once it exists — so a file is stopped and reported exactly once whatever
 * order the events arrive in.
 */
interface DownloadRecord {
  /** `guid:<guid>`, `url:<url>` for an announcement without one, or `item:<id>` for an item nothing announced. */
  readonly id: string;
  /** The session that owns the download: only a call of that session reports it, and only that session can redeem its token. */
  readonly session: string;
  /** The guard attempt that started it: a guard counts only the downloads its own attempt owns. */
  readonly attempt: string;
  readonly tabId: number;
  /** The step that started the file, which the report asks the model to repeat. */
  readonly step: DownloadStep | undefined;
  /** The announced url, which names the item before the browser creates it. */
  readonly url: string | undefined;
  /** When the browser named it: the window a later search looks for its item in. */
  readonly since: number;
  /** The browser's item once it exists: the same file is never stopped twice. */
  readonly itemId: number | undefined;
  readonly filename: string;
  /**
   * Where the download stands. `announced`: the browser named it and no item is
   * linked yet. `stopping`: its item is being cancelled and deleted. `stopped`:
   * no file survived the cancel. `kept`: the browser had already written the
   * file and would not delete it. `reported`: the call that started it already
   * told the model, so no later call may report it again.
   */
  readonly kind: 'announced' | 'stopping' | 'stopped' | 'kept' | 'reported';
  /**
   * How many calls found this stop overdue and still unknowable — the browser would not search, or the search threw.
   * Bounded by the runtime: once the attempts are spent the report names the file as kept instead of waiting on it.
   */
  readonly attempts?: number;
}

/** One download as a later call reports it: the file it was, whether it survived, and the step that started it. */
interface DownloadReport {
  readonly filename: string;
  /** The browser would not delete the file, so the human keeps it where it landed. */
  readonly kept: boolean;
  readonly step: DownloadStep | undefined;
  /** The tab the download belongs to: for a `browser_tabs new` step, the tab that step opened. */
  readonly tabId: number;
  /** The url the browser named it by: the file the approval for this report buys, before it has an item again. */
  readonly url: string | undefined;
}

/** A download as a guard sees it: what the ledger needs to open or find its one record. */
interface DownloadSighting {
  readonly attempt: string;
  readonly filename: string;
  readonly guid: string | undefined;
  readonly session: string;
  readonly step: DownloadStep | undefined;
  readonly tabId: number;
  readonly url: string | undefined;
}

/** What a guard's item means for its own settlement: count it, and whether the file still needs stopping. */
type DownloadClaim =
  /** A record this attempt opened: the call stops the file and reports it. */
  | 'own'
  /** This attempt announced it before the item existed: the call still reports it, already counted once. */
  | 'linked'
  /** The model was already told, or an earlier attempt owns it: stop the file, count and report nothing here. */
  | 'silent'
  /** The item is already being stopped by whoever owns it: nothing left for this guard to do. */
  | 'handled';

/** What the response interceptor stopped: the file's name, and where it was going. */
interface InterceptSettlement {
  /** The downloads this call failed before any byte was written, in the order they were paused. */
  readonly stopped: readonly { readonly filename: string; readonly url: string }[];
}

/** How many answered request ids the tab's interceptor remembers before forgetting the oldest. */
const INTERCEPT_ANSWERED_LIMIT = 1024;
const pausedBodySchema = z.object({
  base64Encoded: z.boolean().default(false),
  body: z.string().default(''),
});
/** How many delayed stops one session's interceptor queues before dropping the oldest. */
const LATE_INTERCEPTED_LIMIT = 64;

/**
 * One tab's response interceptor. It lives across calls while the tab has no optional `downloads` permission: the
 * response that would become a file can arrive long after the call that started it answered, and an interceptor that
 * disarmed with the call would continue that response and let the file land. Every pause it answers is failed for a
 * download and continued for every other Document, and it is disarmed explicitly when the agent's interception ends.
 */
interface ResponseInterceptor {
  /**
   * Arms (or re-arms after a debugger re-attach) Fetch interception. `active` opens this call's stopped-response
   * ledger; a restore or dormant wake leaves pauses for the late queue instead.
   */
  readonly arm: (
    ownerSession: string | undefined,
    active: boolean,
    ownerIncarnation: number
  ) => Promise<boolean>;
  /** Stops watching, awaits answers already in flight, and sends Fetch.disable only while the tab is still attached. */
  readonly disarm: () => Promise<void>;
  /** Detaches the active call's stopped-response ledger if the call throws before its settle. */
  readonly endCall: () => void;
  /** Whether this interceptor was last armed for `session`. */
  readonly ownedBy: (session: string) => boolean;
  /** The session this interceptor was last armed for, if any. */
  readonly ownerSession: () => string | undefined;
  /** The session incarnation this interceptor was last armed for, so a deferred disarm cannot release a later one. */
  readonly armIncarnation: () => number;
  /**
   * The settle's own wait: `settle` owns which pauses it has answered, and the caller only says what the tab started.
   */
  readonly settle: (
    reading: () => Omit<InterceptWaitReading, 'answeredIds'>
  ) => Promise<InterceptSettlement>;
}

/** Holds the interceptor a running call armed, so its finally block can end that call's ledger. */
interface ActiveResponseInterceptor {
  current: ResponseInterceptor | undefined;
}

/**
 * The guard a Chrome call runs when the optional `downloads` permission is not
 * granted: `onDeterminingFilename` does not exist, so the item cannot be held
 * or cancelled, but the response that would become a file can still be failed.
 *
 * The pattern is `Document` only. Every stoppable download measured on real
 * Chrome is a document load — a navigate, a link click, or a hidden iframe —
 * and a catch-all would pause every image, script and font on the tab, which
 * costs a user who declined the permission the speed of every page.
 *
 * A pause nobody answers holds the page forever, so every paused response is
 * answered: `failRequest` for a download, `continueResponse` for everything
 * else. A download paused while no intercept call is active is reported to its
 * live agent session through `onLateStopped`, so the next call names the file
 * before the model acts again.
 */
const createTabResponseInterceptor = (
  session: BrowserToolSession,
  hooks: {
    readonly onActivity: () => void;
    readonly onLateStopped: (ownerSession: string | undefined, stop: InterceptedStop) => void;
    readonly timings: ResolvedRuntimeTimings;
  }
): ResponseInterceptor => {
  const { onActivity, onLateStopped, timings } = hooks;
  let ownerSession: string | undefined = undefined;
  let ownedArmIncarnation = 0;
  let activeStopped: InterceptedStop[] | undefined = undefined;
  /** How often this interceptor was armed: request ids from before the last arm mean nothing after it. */
  let arms = 0;
  let disarmed = false;
  let disarmPromise: Promise<void> | undefined = undefined;
  const disarmSignal = Promise.withResolvers<void>();
  /** The bounded ledger of answered pause ids; both Fetch and Network ids are recorded so Documents match. */
  const answeredIds = new Set<string>();
  /**
   * Fetch request ids already answered, kept apart from the Network-id matching set: a redirect reuses one
   * `networkId` across pauses with distinct `requestId`s, so deduplicating on `networkId` would hang the redirect.
   */
  const answeredPauseIds = new Set<string>();
  /** Request ids whose answer is still being sent, so a repeated pause is answered once. */
  const inFlightIds = new Set<string>();
  /** Every answer promise currently in flight, awaited before Fetch.disable is sent. */
  const inFlightAnswers = new Set<Promise<void>>();
  const rememberIn = (ids: Set<string>, values: readonly string[]): void => {
    for (const id of values) {
      ids.delete(id);
      ids.add(id);
    }

    while (ids.size > INTERCEPT_ANSWERED_LIMIT) {
      const oldest = ids.values().next().value;

      if (oldest === undefined) {
        break;
      }

      ids.delete(oldest);
    }
  };
  const pauseIds = (pause: DownloadResponsePause): readonly string[] =>
    pause.networkId === undefined ? [pause.requestId] : [pause.requestId, pause.networkId];

  /**
   * Whether the body of a response that names no media type would be saved. A body the browser cannot hand over in
   * time stays unproven, so it is stopped like a file: a page that streams without naming its type is the rare case.
   */
  const bodyIsDownload = async (pause: DownloadResponsePause): Promise<boolean> => {
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(late.resolve, timings.bodySniffMs);

    try {
      const answered = await Promise.race([
        session.send('Fetch.getResponseBody', { requestId: pause.requestId }),
        late.promise,
      ]);

      if (answered === undefined) {
        return true;
      }

      const { base64Encoded, body } = pausedBodySchema.parse(answered);

      return isDownloadBody(body, base64Encoded);
    } catch {
      return true;
    } finally {
      clearTimeout(timer);
    }
  };

  const answer = async (pause: DownloadResponsePause): Promise<void> => {
    const sniffed = needsBodySniff(pause);
    // The call this pause belongs to: reading the body can outlast it, and the next call has a ledger of its own.
    const armedAs = arms;
    const ledger = activeStopped;
    const owner = ownerSession;
    // A redirect's headers describe the hop, not the followed response: only a terminal response can be a file.
    const failed = sniffed
      ? await bodyIsDownload(pause)
      : pause.redirect !== true && isDownloadResponse(pause);

    // The settle reads this set to know a Document was decided, so a sniffed one joins only once it is.
    if (sniffed && armedAs === arms) {
      rememberIn(answeredIds, pauseIds(pause));
    }

    if (failed) {
      const stop = { filename: downloadResponseName(pause), url: pause.url };

      if (ledger === undefined || ledger !== activeStopped) {
        onLateStopped(owner, stop);
      } else {
        ledger.push(stop);
      }
    }

    try {
      await session.send(failed ? 'Fetch.failRequest' : 'Fetch.continueResponse', {
        requestId: pause.requestId,
        ...(failed ? { errorReason: DOWNLOAD_FAIL_REASON } : {}),
      });
    } catch {
      // The response is already gone — its tab closed, its load cancelled — so there is nothing left to answer.
    }
  };

  const trackAnswer = async (pause: DownloadResponsePause): Promise<void> => {
    const pending = Promise.withResolvers<void>();

    inFlightAnswers.add(pending.promise);

    try {
      await answer(pause);
    } finally {
      inFlightIds.delete(pause.requestId);
      inFlightAnswers.delete(pending.promise);
      pending.resolve();
    }
  };

  const stopWatching = session.watchFetchPauses(params => {
    const pause = downloadResponsePause(params);

    if (pause === undefined) {
      return;
    }

    if (answeredPauseIds.has(pause.requestId) || inFlightIds.has(pause.requestId)) {
      return;
    }

    onActivity();
    inFlightIds.add(pause.requestId);
    rememberIn(answeredPauseIds, [pause.requestId]);
    // A redirect reuses its network id for the followed request: only a terminal answer settles the Document.
    const terminal = pause.redirect !== true;

    if (!needsBodySniff(pause)) {
      rememberIn(answeredIds, terminal ? pauseIds(pause) : [pause.requestId]);
    }

    void trackAnswer(pause);
  });

  const answerPending = async (): Promise<void> => {
    while (inFlightAnswers.size > 0) {
      // Every pause already seen is answered before the protocol domain is released, so none is left hanging.
      // eslint-disable-next-line no-await-in-loop -- a pause that arrived while the previous answer was sent joins this round
      await Promise.all(inFlightAnswers);
    }
  };

  const disarm = (): Promise<void> => {
    if (disarmPromise !== undefined) {
      return disarmPromise;
    }

    disarmed = true;
    disarmSignal.resolve();

    disarmPromise = (async () => {
      try {
        await answerPending();

        // A detached debugger has no Fetch domain left to disable; sending would attach the tab again behind the panel.
        if (session.isAttached()) {
          try {
            await session.send('Fetch.disable');
          } catch {
            // A target that is gone has nothing left to release.
          }
        }

        // The watcher stayed active through Fetch.disable so a pause delivered in that window is still answered.
        await answerPending();
      } finally {
        stopWatching();
      }
    })();

    return disarmPromise;
  };

  return {
    arm: async (owner, active, incarnation) => {
      if (disarmed) {
        return false;
      }

      arms += 1;
      ownerSession = owner;
      ownedArmIncarnation = incarnation;
      activeStopped = active ? [] : undefined;
      // Chromium's Fetch request ids restart after a debugger detach and re-attach: a re-armed interceptor must not
      // Mistake a reused id for a pause it already answered and leave the response unanswered.
      answeredPauseIds.clear();
      answeredIds.clear();

      try {
        await session.send('Fetch.enable', { patterns: [...DOWNLOAD_RESPONSE_PATTERNS] });
      } catch {
        await disarm();
        return false;
      }

      if (disarmed) {
        // A disarm that landed while Fetch.enable was in flight must release the domain it just enabled:
        // Otherwise Fetch pauses every Document with no watcher left to answer it.
        await disarm();
        return false;
      }

      return true;
    },
    armIncarnation: () => ownedArmIncarnation,
    disarm,
    endCall: () => {
      const stopped = activeStopped;
      activeStopped = undefined;

      if (stopped !== undefined) {
        // A call that threw before its settle still stopped these files: queue them for the session's next call.
        for (const stop of stopped) {
          onLateStopped(ownerSession, stop);
        }
      }
    },
    ownedBy: sessionHandle => ownerSession === sessionHandle,
    ownerSession: () => ownerSession,
    settle: async readingSupplier => {
      activeStopped ??= [];
      const stopped = activeStopped;
      let state: InterceptWaitState = { kind: 'entered', since: Date.now() };

      for (;;) {
        if (disarmed) {
          break;
        }

        // eslint-disable-next-line no-await-in-loop -- one bounded poll, then the state decides again
        const reading = readingSupplier();
        const next = interceptWait(
          state,
          { ...reading, answeredIds },
          { startGraceMs: timings.interceptStartGraceMs, waitMs: timings.interceptWaitMs }
        );

        if (next.step === 'keep_armed') {
          break;
        }

        ({ state } = next);

        // eslint-disable-next-line no-await-in-loop -- one bounded poll for the pause this call is owed
        await Promise.race([after(timings.interceptPollMs), disarmSignal.promise]);
      }

      if (activeStopped === stopped) {
        activeStopped = undefined;
      }

      // The tab's interceptor stays armed after the call; only an explicit disarm releases the Fetch domain.
      return { stopped: [...stopped] };
    },
  };
};

/** What a guard tells the runtime about the downloads it sees, and what the runtime says back. */
interface DownloadLedger {
  /** The browser announced a download before creating it: open its record, or leave the one an earlier attempt opened to that attempt. */
  readonly announced: (sighting: DownloadSighting) => 'own' | 'earlier';
  /** The browser created the item: link it to its record, or open one, and say who reports it. */
  readonly stopping: (sighting: DownloadSighting & { readonly itemId: number }) => DownloadClaim;
  /** The stop settled: the record keeps the file's own outcome, so a later report never invents one. */
  readonly settled: (session: string, itemId: number, outcome: DiscardOutcome) => void;
  /** The call that started these downloads reported them itself: no later call may name them again. */
  readonly answered: (session: string, attempt: string) => void;
}

/** The window one guarded call left open on a tab: what a later call searches for, and the step a file it finds belongs to. */
interface OpenWatch {
  readonly attempt: string;
  readonly since: number;
  readonly session: string;
  readonly step: DownloadStep | undefined;
  readonly tabId: number;
}

/** A download's url, or `undefined` when the browser reports none: the identity its announcement is matched by. */
const downloadUrlOf = (item: { readonly url?: string | undefined }): string | undefined =>
  item.url === undefined || item.url === '' ? undefined : item.url;

/**
 * Whether a url names the file a need names. A page that repeats its step can regenerate the query — a counter, a
 * signed link — so the file is identified by its page (origin and pathname), which is what the human approved.
 */
const sameFileUrl = (needUrl: string, url: string | undefined): boolean =>
  url !== undefined && (url === needUrl || pageOf(url) === pageOf(needUrl));

/** Whether the browser created this item at or after `since`; an item with no readable time is taken as new. */
const startedSince = (item: BrowserDownloadItem, since: number): boolean => {
  if (item.startTime === undefined) {
    return true;
  }

  const created = Date.parse(item.startTime);

  return Number.isNaN(created) || created >= since;
};

/** When the browser created this item, for the record whose window has to cover that moment: now if unreadable. */
const itemStartOf = (item: BrowserDownloadItem): number => {
  const created = item.startTime === undefined ? Number.NaN : Date.parse(item.startTime);

  return Number.isNaN(created) ? Date.now() : created;
};

/** The file name a url asks for: its path's last non-empty segment, decoded, without the query. */
const requestedFileName = (url: string): string | undefined => {
  try {
    const last = new URL(url).pathname.split('/').findLast(Boolean);

    return last === undefined || last === '' ? undefined : decodeURIComponent(last);
  } catch {
    return undefined;
  }
};

/**
 * What a late report says: the step that started the file, what became of it,
 * and the step to repeat — never the call that happened to carry the news. The
 * grant that follows adds its own "Approved." line, so this text only says that
 * the file was stopped for want of approval and that the repeat receives it.
 */
const lateDownloadError = (files: readonly DownloadReport[]): string => {
  const names = [...new Set(files.map(file => file.filename))].join(', ');
  const step = files.findLast(file => file.step !== undefined)?.step;
  const head = step === undefined ? 'A browser action' : `The ${step.description}`;
  const repeat =
    step === undefined
      ? 'Repeat that step after the download is approved to receive the file.'
      : `Repeat that ${step.noun} after the download is approved to receive the file.`;
  // A file the browser had already written was not deleted; the refusal must not read as "nothing was written".
  const saved = files.some(file => file.kept)
    ? ` The browser had already saved ${names} before the download could be stopped.`
    : '';

  return `${head} started a download of ${names}, which was stopped: downloading a file needs your approval. ${repeat}${saved}`;
};

/**
 * The file a refusal is about: the step's own download — the one whose page this call asked the browser for first —
 * and never whichever file the browser stopped first. A gesture that starts two downloads stops them in the
 * browser's own order: in the measured two-download click the script's `second.txt` was refused 8 ms before the
 * link's `report.txt`, so a refusal built from that order promised the human one file and then kept the other.
 *
 * `asked` is the pages of this call's own requests, in the order it made them: the click's own link navigation is
 * issued first, and the files a page script starts beside it follow. Both files of the measured gesture are
 * `Document` requests, so the set they form says nothing about which one the step named; the order does.
 *
 * `scope` is what the approval may cover. A file this call's requests named is the step's own, so its page is what the
 * repeat buys — a page that regenerates its link on every click downloads the same file. No request named any stopped
 * file (a `blob:`, or a file Chrome named only once it was saved), so the step's own file is unknown: the first
 * stopped file stands for it, every file is named, and only that exact url may pass on the repeat.
 */
const ownDownloadOf = <File extends { readonly url?: string | undefined }>(
  files: readonly File[],
  asked: readonly string[]
): { readonly file: File; readonly scope: 'exact' | 'page' } | undefined => {
  // The step's own file is the one whose page this call asked for first; a file no request named ranks -1.
  const ranked = files
    .map(file => {
      const page = pageOf(file.url);

      return { file, rank: page === undefined ? -1 : asked.indexOf(page) };
    })
    .filter(entry => entry.rank >= 0)
    .toSorted((left, right) => left.rank - right.rank);
  const [own] = ranked;

  if (own !== undefined) {
    return { file: own.file, scope: 'page' };
  }

  const [first] = files;

  if (first === undefined) {
    return undefined;
  }

  // One file alone is the step's own by being the only one it started: a page that regenerates its link on the
  // Repeat (`?click=2`) still downloads it. Only among siblings is the step's own file unknown, and then only the
  // File the browser named may pass.
  return { file: first, scope: files.length === 1 ? 'page' : 'exact' };
};

/** Every stopped file but the one a refusal is about: each is named as a file the approval does not cover. */
const otherFilesOf = <File extends { readonly url?: string | undefined }>(
  files: readonly File[],
  own: File
): readonly File[] => {
  let skipped = false;

  return files.filter(file => {
    if (!skipped && file === own) {
      skipped = true;

      return false;
    }

    return true;
  });
};

/**
 * The downloads an act call started that the stream has not named yet, searched
 * for because the browser creates the item a moment after the call's own
 * command returns. A guard that only listened would leave the linger deleting a
 * file the model was never told about.
 */
const observeDownloads = async ({
  api,
  mine,
  polls,
  pollMs,
  startedAt,
}: {
  readonly api: BrowserDownloadsApi;
  /** Whether an item is this call's own, by the same attribution the stream uses. */
  readonly mine: (item: BrowserDownloadItem) => boolean;
  /** How many searches to spend: one for a call that saw no sign, the bounded window for one that did. */
  readonly polls: number;
  readonly pollMs: number;
  readonly startedAt: number;
}): Promise<readonly BrowserDownloadItem[]> => {
  for (let attempt = 0; attempt < polls; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one search per bounded attempt
      const found = await api.search?.({ startedAfter: new Date(startedAt).toISOString() });
      const started = (found ?? []).filter(item => mine(item));

      if (started.length > 0) {
        return started;
      }
    } catch {
      // A search that fails leaves the listener's own window as the only evidence.
      return [];
    }

    // eslint-disable-next-line no-await-in-loop -- bounded wait for the browser to create it
    await after(pollMs);
  }

  return [];
};

/** Whether a response was served as an attachment: the one answer that becomes a download instead of a page. */
export const isAttachment = (request: {
  readonly responseHeaders?: Record<string, string>;
}): boolean =>
  Object.entries(request.responseHeaders ?? {}).some(
    ([name, value]) =>
      name.toLowerCase() === 'content-disposition' && dispositionOf(value) === 'attachment'
  );

/**
 * Holds an act call open just long enough for the download its own command
 * started to show up. A call that started no navigation pays only the start
 * grace: no document can turn into a file. A navigation keeps the call open
 * while it is unanswered, and an announced download for a short grace while
 * the browser names the item. Returns how many downloads the tab announced, so
 * a call that stopped none still reports what it caused, and whether it saw any
 * sign of a download at all — an ordinary click sees none and pays no more.
 */
const awaitStartedDownload = async ({
  announced,
  attachmentResponse,
  pendingNavigation,
  stopped,
  timings,
}: {
  readonly announced: () => number;
  readonly attachmentResponse: () => boolean;
  readonly pendingNavigation: () => number;
  /** Whether the guard already has a download of its own: the item was named while waiting. */
  readonly stopped: () => boolean;
  readonly timings: ResolvedRuntimeTimings;
}): Promise<{ readonly announced: number; readonly signalled: boolean }> => {
  const start = Date.now();
  let count = 0;
  let started = false;
  let idleAt = start;

  for (let attempt = 0; attempt < timings.announcePolls; attempt += 1) {
    count += announced();

    if (stopped()) {
      return { announced: count, signalled: true };
    }

    const now = Date.now();
    const pending = pendingNavigation();

    if (!started && (count > 0 || pending > 0 || attachmentResponse())) {
      started = true;
      // The grace starts at the first sign of a download and is never restarted by that same sign: an announced
      // Download the browser has not named yet would otherwise hold the call open for the whole bound.
      idleAt = now;
    }

    // A call that started no navigation cannot have started a download: the start grace is all it pays.
    if (!started) {
      if (now - start >= timings.startGraceMs) {
        return { announced: count, signalled: false };
      }
    } else if (count === 0 && pending === 0 && now - idleAt >= timings.announceGraceMs) {
      // Its navigation answered with a page, and no download was announced in the grace: nothing is coming.
      return { announced: count, signalled: true };
    } else if (count > 0 && now - idleAt >= timings.announceGraceMs) {
      // The tab announced a download: the browser names the item a moment later, then the wait is over.
      return { announced: count, signalled: true };
    }

    // eslint-disable-next-line no-await-in-loop -- one live-state poll per bounded attempt
    await after(timings.announcePollMs);
  }

  return { announced: count, signalled: started };
};

/**
 * The guard that uses the optional `downloads` permission: the browser names a
 * download when it creates it, and every item this call started is cancelled
 * and its file deleted. It is the only guard: it sees `blob:` and `data:`
 * downloads, which issue no network request at all.
 *
 * Everything it waits for is bounded and cheap — a cancel, one state read, a
 * short search for a download that lands after the command returned — because
 * the next call on the tab waits behind this one. A file the browser is still
 * writing is deleted after the call has answered.
 */
const armDownloadGuard = (
  api: BrowserDownloadsApi,
  attribution: DownloadAttribution,
  hooks: {
    /** This guard's own name: a record is counted by the attempt that opened it, never by a later one. */
    readonly attempt: string;
    readonly ledger: DownloadLedger;
    readonly linger: LingerSink | undefined;
    /** The one file an approval bought: the approved call keeps it, so no stop of that call cancels it. */
    readonly exempt?: ((item: BrowserDownloadItem) => boolean) | undefined;
    /** The same file before the browser names it: an announcement of its url is its own, and never a stop's. */
    readonly exemptUrl?: ((url: string, tabId: number) => boolean) | undefined;
    readonly timings: ResolvedRuntimeTimings;
  }
): DownloadGuard => {
  const { exempt, exemptUrl, ledger, linger, timings } = hooks;
  const { attempt } = hooks;
  const { navigation, step, tab, tabIds } = attribution;
  const session = step?.session ?? '';
  const startedAt = Date.now();
  /** One stop per download: the stream and the searches name the same item, and it is stopped once. */
  const stops = new Map<number, Promise<DiscardOutcome>>();
  /**
   * Whether the tab created this item before this guard existed. Such a file is
   * another call's — an approved step's late download above all — and this guard
   * must not cancel it: the approval it bought dies at the next guarded call, not
   * at the file it started.
   */
  const notThisCalls = (item: BrowserDownloadItem): boolean => {
    if (item.startTime === undefined) {
      return false;
    }

    const created = Date.parse(item.startTime);

    return !Number.isNaN(created) && created < startedAt;
  };
  const owned = (item: BrowserDownloadItem): boolean =>
    (item.tabId === undefined || tabIds().includes(item.tabId)) && !notThisCalls(item);
  /** The announcement subscription: only a linger keeps one, and it ends with the linger. */
  let stopWatching: (() => void) | undefined = undefined;
  let created = false;
  let listening = true;
  let lingering = false;
  /** The call answered: a stop from here on belongs to the record alone, and nothing may add to its report. */
  let closed = false;
  /** Downloads this attempt announced that no item is linked to yet: this call reports them, the linger stops them. */
  let announced = 0;
  /** Every download this guard stopped or announced: the first with a url names the file an approval would buy. */
  const stoppedSeen: StoppedDownload[] = [];
  /** The files the approval let through: exactly the one item it bought, named as the browser wrote it. */
  const allowed: string[] = [];
  /** Remembers the approved file once: the announcement and the item are the same file, and it is named once. */
  const noteAllowed = (filename: string): void => {
    if (allowed.length === 0) {
      allowed.push(filename);
    }
  };

  /** What the ledger needs to open or find this guard's one record for a download. */
  const sighting = (input: {
    readonly filename: string;
    readonly guid?: string | undefined;
    readonly itemId?: number | undefined;
    readonly url: string | undefined;
  }): DownloadSighting & { readonly itemId: number } => ({
    attempt,
    filename: input.filename,
    guid: input.guid,
    itemId: input.itemId ?? -1,
    // A guard only exists for an agent call, so its step is always the one a report repeats.
    session,
    step,
    tabId: tab.tabId,
    url: input.url,
  });

  /**
   * Claims an announcement for this attempt. The tab also names downloads an
   * earlier guard is still watching, and those are that attempt's: counting one
   * here would refuse a call that started nothing and bury the earlier report.
   */
  const noteAnnouncement = (download: BrowserToolDownload): void => {
    const url = download.url === undefined || download.url === '' ? undefined : download.url;

    // The approved call's own file is announced too, and it is nobody's stop: the human already approved it.
    // The announcement names the file before its item exists, and it is the name both the refusal and the
    // Success use, so the model is told one name for the one file it may look for.
    if (url !== undefined && exemptUrl?.(url, tab.tabId) === true) {
      noteAllowed(download.suggestedFilename ?? url.split('/').pop() ?? 'the downloaded file');

      return;
    }

    const filename = download.suggestedFilename ?? url?.split('/').pop() ?? 'the downloaded file';

    if (ledger.announced(sighting({ filename, guid: download.guid, url })) === 'own') {
      announced += 1;
      stoppedSeen.push({ filename, tabId: tab.tabId, url });
    }
  };

  /** The downloads the tab announced since the last read, claimed once each, returning this attempt's new ones. */
  const takeAnnouncements = (): number => {
    const seen = attribution.witness?.takeAnnounced() ?? [];
    const before = announced;

    for (const download of seen) {
      noteAnnouncement(download);
    }

    return announced - before;
  };

  const stop = (item: BrowserDownloadItem): void => {
    // The file the human approved is the approved call's: it is the only download of that call left alone.
    if (exempt !== undefined && exempt(item)) {
      // The approval bought exactly this item: its name is what the success text names.
      noteAllowed(fileNameOf(item));

      return;
    }

    if (stops.has(item.id)) {
      return;
    }

    const url = item.url === undefined || item.url === '' ? undefined : item.url;
    const claim = ledger.stopping(sighting({ filename: fileNameOf(item), itemId: item.id, url }));

    if (claim === 'handled') {
      return;
    }

    created = true;

    const discarded = discardDownload(api, item, timings);

    if (!closed && (claim === 'own' || claim === 'linked')) {
      // Exactly the stops this call reports: an item another record owns, or one after the report, is not its file.
      stoppedSeen.push({ filename: fileNameOf(item), tabId: item.tabId, url });
      stops.set(item.id, discarded);
    }

    if (!closed && claim === 'linked') {
      // The announcement already made this download the call's own: the stop only finishes it.
      announced -= 1;
    }

    void (async (): Promise<void> => {
      // The record keeps the file's own outcome, so a later report never claims a surviving file was deleted.
      ledger.settled(session, item.id, await discarded);
    })();
  };

  const listener = (item: BrowserDownloadItem): void => {
    // A file the tab created before this guard existed, or inside an approval's window, is another step's.
    if (notThisCalls(item)) {
      return;
    }

    // A navigate answers with the file it asked for even when the browser reports no tab for it.
    // An item the browser ties to another tab is that tab's download, so the same url in a second tab is left alone.
    const requested =
      navigation !== undefined &&
      item.tabId === undefined &&
      (pageOf(item.url) === pageOf(navigation.destination) ||
        pageOf(item.finalUrl) === pageOf(navigation.destination));

    // Another tab's download, or the user's own: not this call's business.
    if (!requested && !startedByThisCall(item, tab, tabIds())) {
      return;
    }

    stop(item);
  };

  const disarm = (): void => {
    if (listening) {
      listening = false;
      api.onCreated.removeListener(listener);
    }
  };

  const listen = (): void => {
    if (!listening) {
      listening = true;
      api.onCreated.addListener(listener);
    }
  };

  const report = async (): Promise<GuardSettlement> => {
    const outcomes = await Promise.all(stops.values());

    return {
      allowed: [...allowed],
      kept: outcomes.flatMap(outcome => (outcome.kind === 'kept' ? [outcome.filename] : [])),
      // A download whose file is still being written counts as stopped too: the guard is deleting whatever lands.
      stopped: outcomes.filter(outcome => outcome.kind !== 'kept').length,
      // A copy: a linger that stays armed keeps adding to the live list, and this report is already the model's.
      stoppedItems: [...stoppedSeen],
    };
  };

  api.onCreated.addListener(listener);

  return {
    settle: async () => {
      if (navigation !== undefined && api.search !== undefined) {
        // A navigate that became a download never reaches its destination, so the tab answers at once.
        const landed = created || (await navigation.landed().catch(() => true));

        if (!landed) {
          for (const item of await findNavigateDownloads({
            api,
            navigation,
            owned,
            startedAt,
            timings,
          })) {
            stop(item);
          }
        }

        // A navigate is announced too, and its item may land after the search gives up: the claim is what the
        // Call reports, and the linger still stops the file.
        takeAnnouncements();
      }

      // An act call's download is created a moment after its own command returns, so the guard waits for it.
      // The wait follows the navigation it started while that navigation is unanswered, then looks for the item.
      // Without this the linger would delete a file the model was never told about.
      let signalled = false;

      if (navigation === undefined && attribution.witness !== undefined) {
        const waited = await awaitStartedDownload({
          announced: takeAnnouncements,
          attachmentResponse: attribution.witness.attachmentResponse,
          pendingNavigation: attribution.witness.pendingNavigation,
          stopped: () => stops.size > 0,
          timings,
        });

        ({ signalled } = waited);
      }

      // One search always: the browser can create an item without announcing it, and the model must be told about
      // A file this call started. Only a call that saw a sign of a download waits for it — an ordinary click pays
      // One round trip, and a file that lands later is the next call's to find and report.
      if (!created && navigation === undefined) {
        for (const item of await observeDownloads({
          api,
          mine: candidate =>
            !notThisCalls(candidate) && startedByThisCall(candidate, tab, tabIds()),
          pollMs: timings.observePollMs,
          polls: signalled ? timings.observePolls : 1,
          startedAt,
        })) {
          stop(item);
        }
      }

      /** Keeps the guard listening for a late item, and hands the runtime a way to end it at the next guarded call. */
      const lingerOn = (): void => {
        // Nothing of this call's was stopped, so the call does not pay for a window it may never need. The listener
        // Stays armed so a download whose headers arrive late is deleted too; the runtime ends it at the tab's next
        // Download-capable call, which is why an approved repeat's file is never cancelled by the guard that asked.
        const end = (): void => {
          if (!lingering) {
            return;
          }

          lingering = false;
          disarm();
          stopWatching?.();
          stopWatching = undefined;
          linger?.ended();
        };

        lingering = true;
        listen();
        // The browser names a download before the item exists: the record opens now, so the very next call —
        // Whichever tool it is — can report it without waiting for the item to appear.
        stopWatching = attribution.witness?.watchAnnounced?.(download => {
          if (lingering) {
            noteAnnouncement(download);
          }
        });
        linger?.armed({ end, since: startedAt });
        void (async (): Promise<void> => {
          await after(timings.guardLingerMs);
          end();
        })();
      };

      // An announcement that arrived while the guard searched belongs to this call too, before anything is reported.
      takeAnnouncements();

      if (stops.size === 0 && announced === 0) {
        lingerOn();

        return { allowed: [...allowed], kept: [], stopped: 0 };
      }

      const settlement = await report();

      // Every file this call reports is the model's now: no later call may name it again, and the record that
      // Still has to finish stopping an unapproved file stays silent.
      ledger.answered(session, attempt);
      closed = true;

      if (settlement.stopped === 0) {
        // The tab announced a download the browser has not named yet: this call reports it now, and the linger
        // Still deletes whatever lands, so no file is kept unapproved and none vanishes unreported.
        lingerOn();

        return { ...settlement, stopped: announced };
      }

      disarm();

      // A download the tab announced but did not yet hand over belongs to this call too: the model is told about it.
      return announced === 0
        ? settlement
        : { ...settlement, stopped: settlement.stopped + announced };
    },
  };
};

const after = (milliseconds: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, milliseconds);

  return promise;
};

/**
 * Yields one renderer task after an act command, so a navigation or request the
 * gesture started is recorded before a guard settles on what the call saw. Boxed
 * by {@link ACTION_RENDERER_SETTLE_MS} so a dialog or a busy page cannot hold the
 * call open; a page that navigated away needs no extra wait.
 */
const settleActionEffects = async (
  session: BrowserToolSession,
  rendererSettleMs: number
): Promise<void> => {
  if (session.backend !== 'debugger' || session.pendingDialog() !== undefined) {
    return;
  }

  const { promise: deadline, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, rendererSettleMs);

  try {
    await Promise.race([
      session.send('Runtime.evaluate', {
        awaitPromise: true,
        expression:
          'new Promise(resolve => { const channel = new MessageChannel(); channel.port1.onmessage = () => resolve(0); channel.port2.postMessage(0); })',
        returnByValue: true,
      }),
      deadline,
    ]);
  } catch {
    // A page that navigated or closed while the gesture ran has no task left to wait for.
  } finally {
    clearTimeout(timer);
  }
};

const disposeBrowserToolSession = async (
  sessions: Map<number, BrowserToolSession>,
  tabId: number
): Promise<void> => {
  const session = sessions.get(tabId);

  if (session === undefined) {
    return;
  }

  sessions.delete(tabId);
  // Clear a browser_resize override before the debugger detaches, so a tab that stays open but leaves the extension's reach does not keep the resized viewport.
  await clearBrowserToolResize(session);
  await session.dispose();
};

/**
 * Tracks in-flight session calls so closing a session aborts each one, while a stale duplicate unregister from an
 * earlier call cannot drop a newer call's registration.
 */
export const createSessionAbortRegistry = () => {
  const abortsBySession = new Map<string, Set<() => void>>();

  return {
    abortAll: (session: string) => {
      const aborts = abortsBySession.get(session);

      if (aborts === undefined) {
        return;
      }

      for (const abort of aborts) {
        abort();
      }
    },
    has: (session: string): boolean => (abortsBySession.get(session)?.size ?? 0) > 0,
    register: (session: string, abort: () => void) => {
      const aborts = abortsBySession.get(session) ?? new Set<() => void>();

      aborts.add(abort);
      abortsBySession.set(session, aborts);

      let unregistered = false;

      return () => {
        if (unregistered) {
          return;
        }

        unregistered = true;
        aborts.delete(abort);

        if (aborts.size === 0 && abortsBySession.get(session) === aborts) {
          abortsBySession.delete(session);
        }
      };
    },
  };
};

/**
 * Tracks session tabs whose interceptor was released in this worker. A hydration still restoring the record, or a
 * call that started before the change, must not arm a new one until the session has the tab again.
 */
export const createReleasedInterceptorTabs = (
  isTabAllowed: (session: string, tabId: number) => boolean
) => {
  const released = new Map<string, Set<number>>();

  return {
    /** Drops the session's entries when it closes or its caller is disposed. */
    forgetSession: (session: string): void => {
      released.delete(session);
    },
    /** Drops the tab from every session when the tab is disposed. */
    forgetTab: (tabId: number): void => {
      for (const [session, tabs] of released) {
        if (tabs.delete(tabId) && tabs.size === 0) {
          released.delete(session);
        }
      }
    },
    isReleased: (session: string | undefined, tabId: number): boolean => {
      if (session === undefined) {
        return false;
      }

      const tabs = released.get(session);

      if (tabs?.has(tabId) !== true) {
        return false;
      }

      if (isTabAllowed(session, tabId)) {
        tabs.delete(tabId);

        if (tabs.size === 0) {
          released.delete(session);
        }

        return false;
      }

      return true;
    },
    release: (session: string, tabId: number): void => {
      const tabs = released.get(session) ?? new Set<number>();

      tabs.add(tabId);
      released.set(session, tabs);
    },
  };
};

/**
 * Tracks each session handle's current incarnation, rotated when the handle closes or a caller is disposed,
 * so a deferred sweep releases only guards armed for the incarnation it observed. Idle handles are forgotten
 * beyond `limit`: a fresh handle starts at 0, leaving 0 to the record restored from a previous worker.
 */
export const createSessionIncarnationRegistry = (
  canForget: (session: string) => boolean,
  limit = SESSION_INCARNATION_LIMIT
) => {
  let nextIncarnation = 0;
  const incarnations = new Map<string, number>();

  /** Forgets the oldest handles that have nothing left to distinguish, until `limit` entries remain. */
  const prune = (): void => {
    if (incarnations.size <= limit) {
      return;
    }

    for (const session of incarnations.keys()) {
      if (incarnations.size <= limit) {
        break;
      }

      if (canForget(session)) {
        incarnations.delete(session);
      }
    }
  };

  return {
    /** The handle's current incarnation; 0 until a close or dispose ends its first one. */
    current: (session: string): number => incarnations.get(session) ?? 0,
    /** Whether the handle has begun a later incarnation. */
    has: (session: string): boolean => incarnations.has(session),
    prune,
    /** Starts a new incarnation for the handle and returns the one that ended. */
    rotate: (session: string): number => {
      const ended = incarnations.get(session) ?? 0;

      nextIncarnation += 1;
      incarnations.delete(session);
      incarnations.set(session, nextIncarnation);
      prune();

      return ended;
    },
  };
};

/**
 * The background's one browser runtime. Every caller — a side-panel
 * conversation, a workflow run, or a CLI agent — reaches a tab through here:
 * the lease decides who may use the tab, the serial chain keeps one call in
 * flight per tab, and the tab's session owns the single debugger attachment
 * and one ref registry per caller.
 */
export const createBrowserRuntime = ({
  debuggerApi,
  downloadHold,
  downloadsApi,
  leases,
  now,
  responseInterceptPersistence,
  scriptingApi,
  stepTokens,
  tabGroups,
  tabsApi,
  timings: timingOverrides,
}: BrowserRuntimeDeps): BrowserRuntime => {
  const tokens = stepTokens ?? createStepTokenStore(now === undefined ? {} : { now });
  /** The bounded windows this runtime pays: a test may shorten them while it runs on real timers. */
  const currentTimings = (): ResolvedRuntimeTimings => resolveRuntimeTimings(timingOverrides?.());
  // One WebMCP discovery/execution pair for every caller of this runtime: a CLI agent's call carries no options of its own, and reaches the page the way the panel's does.
  const runtimeWebMcpHooks = webMcpDispatchHooks(scriptingApi);
  const groups =
    tabGroups ??
    createBrowserTabGroupController({
      api: {
        tabQuery: async query => {
          const tabs = await tabsApi.query(query);

          return tabs.map(tab =>
            tab.active === undefined ? { id: tab.id } : { active: tab.active, id: tab.id }
          );
        },
      },
    });
  const sessions = new Map<number, BrowserToolSession>();
  /** Each tab's persistent response interceptor while the optional `downloads` permission is not granted. */
  const tabInterceptors = new Map<number, ResponseInterceptor>();
  /**
   * Tabs whose interceptor was disarmed before the worker went idle, with the session each still belongs to. The
   * record keeps them so the next call, or a woken worker, arms the watcher again before the session continues.
   */
  const dormantInterceptors = new Map<
    number,
    { readonly ownerSession: string | undefined; readonly incarnation: number }
  >();
  /** Per-tab serialization of interceptor arm/disarm transitions, so Fetch.disable cannot overtake Fetch.enable. */
  const tabInterceptorTransitions = new Map<number, Promise<void>>();
  /**
   * Downloads the still-armed response interceptor failed while no intercept call was active, queued per live agent
   * session for its next call to report. Never queued for a closed session.
   */
  const lateInterceptedDownloads = new Map<string, InterceptedStop[]>();
  /** Whether the persisted interceptor record has been read and its tabs restored. */
  let interceptStateHydrated = false;
  /** Whether hydration failed, so no partial snapshot may replace the record the next worker restores. */
  let interceptHydrationFailed = false;
  /** Tabs explicitly disarmed before the record was read, so a late restore cannot arm them again. */
  const disarmedTabsBeforeHydration = new Set<number>();
  const interceptHydration = Promise.withResolvers<void>();
  /**
   * At most one whole-record write is in flight; changes that arrive while it or hydration is pending coalesce into
   * the next snapshot, so a woken worker's later state is the last one stored.
   */
  let interceptWriteDirty = false;
  let interceptWriteActive = false;
  let interceptWriteTail: Promise<void> = Promise.resolve();
  const releasedInterceptorTabs = createReleasedInterceptorTabs((session, tabId) =>
    groups.isTabAllowed(session, tabId)
  );
  // Tabs this runtime opened for an agent session. They start blank, and a blank url is unreadable without the
  // `tabs` permission, so the inspectability precheck cannot judge them; the debugger attach does.
  const sessionOwnedTabs = new Set<number>();
  /** The opened tabs whose session is still being worked out. Disposing the tab drops its entry, so nothing is set up for it later. */
  const openingTabs = new Set<{ readonly tabId: number }>();
  /** Sessions opened in this worker. Any other one comes from storage, and its tabs are proven only once {@link restoreSessions} checked them. */
  const sessionsOpenedHere = new Set<string>();
  let storedTabsChecked = false;
  // Tabs whose flattened frame auto-attach is on, so out-of-process iframes are reachable for scoping.
  const autoAttachedTabs = new Set<number>();
  /** A tab's commit progress: `status`/`pendingUrl` say whether a navigation is still in flight. */
  interface TabProgress {
    readonly pendingUrl?: string;
    readonly status?: string;
    readonly url?: string;
  }
  type TabUpdateListener = (tabId: number, changeInfo: TabProgress, tab?: TabProgress) => void;
  /** Session handles that ended: no call can report for one again, so a lingering guard must not open a record for it. */
  const closedSessions = new Set<string>();
  /**
   * Each live agent tab's persistent `Browser.downloadWillBegin` watch, so an announcement that lands after a call
   * settled still reaches the hold. Stopped when the tab or its session ends.
   */
  const tabDownloadWatches = new Map<
    number,
    { readonly session: string; readonly stop: () => void }
  >();
  /** The latest download-capable step each tab ran, inherited by tabs it opens. */
  const tabDownloadSteps = new Map<number, DownloadStep>();
  /**
   * The hold registration of each live agent tab: its session, its last known page, the step that ran there, and
   * the generation that lets a late lookup enrich only the registration it read for. Disposal, a session close, or
   * a new call's registration retires it.
   */
  let nextTabDownloadRegistration = 0;
  const tabDownloadRegistrations = new Map<
    number,
    {
      readonly generation: number;
      readonly page: string;
      readonly session: string;
      readonly step: DownloadStep | undefined;
    }
  >();
  /** Tears down each tab's page enrichment listener; kept apart so every teardown forgets it too. */
  const tabDownloadPageStops = new Map<number, () => void>();

  const stopDownloadPageWatch = (tabId: number): void => {
    tabDownloadPageStops.get(tabId)?.();
    tabDownloadPageStops.delete(tabId);
  };

  const forgetDownloadTab = (tabId: number): void => {
    stopDownloadPageWatch(tabId);
    tabDownloadRegistrations.delete(tabId);
  };

  const forgetSessionDownloadTabs = (session: string): void => {
    for (const [tabId, registration] of tabDownloadRegistrations) {
      if (registration.session === session) {
        forgetDownloadTab(tabId);
      }
    }
  };

  /**
   * Follows one tab's page until its registration or the tab ends, re-reading on `tabs.onUpdated` so a popup created
   * blank is enriched when its document commits instead of staying empty or `about:blank`. `undefined` and
   * `about:blank` are never final pages: a tab Chrome created for a navigation reports those until it commits.
   */
  const watchDownloadTabPage = (session: string, tabId: number, generation: number): void => {
    stopDownloadPageWatch(tabId);

    let stopped = false;
    // Every lookup and update takes a sequence: only the latest one may write the page, so an older lookup that
    // Resolves after a newer URL was applied cannot restore the stale page.
    let latestSequence = 0;
    const apply = (url: string | undefined, sequence: number): void => {
      if (
        stopped ||
        sequence !== latestSequence ||
        url === undefined ||
        url === '' ||
        url === 'about:blank'
      ) {
        return;
      }

      const current = tabDownloadRegistrations.get(tabId);

      if (
        current === undefined ||
        current.generation !== generation ||
        current.session !== session ||
        current.page === url ||
        closedSessions.has(session) ||
        downloadHold === undefined
      ) {
        return;
      }

      tabDownloadRegistrations.set(tabId, { ...current, page: url });
      downloadHold.tab({ page: url, session, step: current.step, tabId });
    };
    const read = (): void => {
      if (stopped) {
        return;
      }

      try {
        const info = tabsApi.get?.(tabId);

        if (info === undefined) {
          return;
        }

        const sequence = ++latestSequence;

        if ('then' in info) {
          void (async (): Promise<void> => {
            try {
              const tab = await info;

              apply(tab?.url, sequence);
            } catch {
              // The page url is an enrichment; the tab stays registered without it.
            }
          })();
        } else {
          apply(info.url, sequence);
        }
      } catch {
        // The page url is an enrichment; the tab stays registered without it.
      }
    };
    const updated = tabsApi.onUpdated;
    const listener: TabUpdateListener = (changedTabId, changeInfo, tab) => {
      if (stopped || changedTabId !== tabId) {
        return;
      }

      const url = [changeInfo.url, tab?.url].find(
        candidate => candidate !== undefined && candidate !== '' && candidate !== 'about:blank'
      );

      if (url !== undefined) {
        apply(url, ++latestSequence);
        return;
      }

      if (changeInfo.status === 'complete' || changeInfo.url !== undefined) {
        read();
      }
    };

    updated?.addListener(listener);
    tabDownloadPageStops.set(tabId, () => {
      stopped = true;
      updated?.removeListener(listener);
    });
    read();
  };

  /**
   * Writes one tab's hold registration and starts its page follow-up. A fresh generation retires any older page read
   * for the tab; the caller has already decided the tab is live and its session is not closed.
   */
  const setDownloadTab = (input: {
    readonly page: string;
    readonly session: string;
    readonly step: DownloadStep | undefined;
    readonly tabId: number;
  }): void => {
    const { page, session, step, tabId } = input;

    if (downloadHold === undefined || closedSessions.has(session)) {
      return;
    }

    const generation = ++nextTabDownloadRegistration;
    const registeredPage = page === 'about:blank' ? '' : page;

    stopDownloadPageWatch(tabId);
    tabDownloadRegistrations.set(tabId, { generation, page: registeredPage, session, step });
    downloadHold.tab({ page: registeredPage, session, step, tabId });
    watchDownloadTabPage(session, tabId, generation);
  };

  /** Announcement objects already forwarded to the hold, so a start-of-call drain never announces one twice. */
  const forwardedAnnouncements = new WeakSet<BrowserToolDownload>();
  // One tail promise per tab: calls run in the order they were admitted.
  const chains = new Map<number, Promise<void>>();
  // The abort hook of the call currently running in the tab, keyed by tab.
  const inFlight = new Map<number, () => void>();
  // The hook that owns each active call's tab and the session it belongs to, so closing a session keeps its tab's
  // Interceptor until that call ends.
  const activeCallSessions = new Map<
    number,
    { readonly hook: () => void; readonly session: string | undefined }
  >();
  // In-flight agent calls by session, aborted when the session closes so none dispatches a tool or keeps guarding after.
  const {
    abortAll: abortSessionCalls,
    has: hasActiveSessionCall,
    register: registerSessionCallAbort,
  } = createSessionAbortRegistry();
  // Agent calls waiting on or running in one session's tab, keyed by session and tab, cancelled when that tab leaves.
  const tabCallAborts = new Map<string, Set<() => void>>();
  const tabCallKey = (session: string, tabId: number): string => JSON.stringify([session, tabId]);
  const registerTabCallAbort = (
    session: string,
    tabId: number,
    abort: () => void
  ): (() => void) => {
    const key = tabCallKey(session, tabId);
    const aborts = tabCallAborts.get(key) ?? new Set<() => void>();

    aborts.add(abort);
    tabCallAborts.set(key, aborts);

    let unregistered = false;

    return () => {
      if (unregistered) {
        return;
      }

      unregistered = true;
      aborts.delete(abort);

      if (aborts.size === 0 && tabCallAborts.get(key) === aborts) {
        tabCallAborts.delete(key);
      }
    };
  };
  const abortTabCalls = (session: string, tabId: number): void => {
    const aborts = tabCallAborts.get(tabCallKey(session, tabId));

    if (aborts === undefined) {
      return;
    }

    for (const abort of aborts) {
      abort();
    }
  };
  /** Cleanups still running for a session handle: its close, its caller disposals, and its interceptor sweeps. */
  const activeSessionCleanups = new Map<string, number>();
  const beginSessionCleanup = (session: string): void => {
    activeSessionCleanups.set(session, (activeSessionCleanups.get(session) ?? 0) + 1);
  };
  const endSessionCleanup = (session: string): void => {
    const remaining = (activeSessionCleanups.get(session) ?? 1) - 1;

    if (remaining <= 0) {
      activeSessionCleanups.delete(session);
    } else {
      activeSessionCleanups.set(session, remaining);
    }
  };
  const sessionOwnsGuard = (session: string): boolean => {
    for (const interceptor of tabInterceptors.values()) {
      if (interceptor.ownerSession() === session) {
        return true;
      }
    }

    for (const dormant of dormantInterceptors.values()) {
      if (dormant.ownerSession === session) {
        return true;
      }
    }

    return false;
  };
  /**
   * Monotonic ids separating each session handle's incarnations, so a deferred sweep releases only guards armed for
   * the incarnation it observed. Ids start at 1, leaving 0 to the record restored from a previous worker.
   */
  const {
    current: sessionIncarnation,
    has: sessionHasIncarnation,
    prune: pruneSessionIncarnations,
    rotate: rotateSessionIncarnation,
  } = createSessionIncarnationRegistry(
    session =>
      interceptStateHydrated &&
      !hasActiveSessionCall(session) &&
      !sessionOwnsGuard(session) &&
      (activeSessionCleanups.get(session) ?? 0) === 0
  );
  // The linger a finished call left armed on a tab: the next download-capable call on that tab ends it before it
  // Can act on what that call starts. A read leaves it on duty, and the records below survive it either way.
  const lingers = new Map<number, () => void>();
  /**
   * The window a guard left open, per tab: the item it never saw is searched for by the next call of its own
   * session, so a download that lands after its call answered is stopped and reported even when the browser named
   * it after the linger had ended.
   */
  const openWatches = new Map<number, OpenWatch>();
  /** One record per download a session still owes a report for: the only bookkeeping a file that outlived its call has. */
  const downloadRecords = new Map<string, Map<string, DownloadRecord>>();
  /**
   * Downloads the browser announced where nothing could hold or cancel them — no optional `downloads`
   * permission, so no `onDeterminingFilename` — queued per session as possibly saved. Each is reported
   * once, by the next call of its own session.
   */
  const unguardedDownloads = new Map<string, DownloadReport[]>();
  /** Names one guard attempt; a record is counted by the attempt that opened it and by no other. */
  let attempts = 0;
  /**
   * The one file an approval buys, per session: the refused step's tab and the url its download had. The approval
   * covers that file alone — a second download during the approved call, on another tab or another url, is
   * Guarded as usual — so the need is bound to the first item the browser creates for that tab and url.
   */
  const approvedNeeds = new Map<string, StepTokenNeed & { itemId: number | undefined }>();

  /** Adds a delayed stop to one session's bounded queue, deduplicating the same file and url. */
  const queueLateStop = (session: string, stop: InterceptedStop): boolean => {
    const existing = lateInterceptedDownloads.get(session) ?? [];

    if (existing.some(entry => entry.filename === stop.filename && entry.url === stop.url)) {
      return false;
    }

    const next = [...existing, stop];

    while (next.length > LATE_INTERCEPTED_LIMIT) {
      next.shift();
    }

    lateInterceptedDownloads.set(session, next);

    return true;
  };

  /** The whole record a woken worker restores: live and dormant tabs, plus every delayed stop still owed. */
  const snapshotInterceptState = (): PersistedResponseInterceptState => {
    const armed = new Map<number, string | undefined>();

    for (const [tabId, interceptor] of tabInterceptors) {
      armed.set(tabId, interceptor.ownerSession());
    }

    for (const [tabId, dormant] of dormantInterceptors) {
      if (!armed.has(tabId)) {
        armed.set(tabId, dormant.ownerSession);
      }
    }

    const late: Record<string, InterceptedStop[]> = {};

    for (const [session, stops] of lateInterceptedDownloads) {
      late[session] = stops.map(stop => ({ filename: stop.filename, url: stop.url }));
    }

    return {
      armed: [...armed].map(([tabId, ownerSession]) =>
        ownerSession === undefined ? { tabId } : { ownerSession, tabId }
      ),
      late,
    };
  };

  /** Queues one whole-record write after hydration, so a write never replaces a record this worker has not read. */
  const persistInterceptState = (): void => {
    if (responseInterceptPersistence === undefined || interceptHydrationFailed) {
      return;
    }

    interceptWriteDirty = true;

    if (interceptWriteActive) {
      return;
    }

    interceptWriteActive = true;
    const tail = Promise.withResolvers<void>();

    interceptWriteTail = tail.promise;
    void (async (): Promise<void> => {
      try {
        await interceptHydration.promise;

        while (interceptWriteDirty) {
          interceptWriteDirty = false;

          if (interceptHydrationFailed) {
            break;
          }

          try {
            // eslint-disable-next-line no-await-in-loop -- each retry saves the latest snapshot after the last settled
            await responseInterceptPersistence.write(snapshotInterceptState());
          } catch {
            // A write that fails leaves the previous record: a later change retries the whole record.
          }
        }
      } finally {
        interceptWriteDirty = false;
        interceptWriteActive = false;
        tail.resolve();
      }
    })();
  };

  /** Whether this item is the one file the session's approval bought; the first item for its tab and url is it. */
  const approvedItem = (
    session: string,
    item: { readonly id: number; readonly tabId?: number | undefined; readonly url?: string }
  ): boolean => {
    const need = approvedNeeds.get(session);

    if (need === undefined) {
      return false;
    }

    if (need.itemId !== undefined) {
      return need.itemId === item.id;
    }

    const named = need.kind === 'exact' ? item.url === need.url : sameFileUrl(need.url, item.url);

    if ((item.tabId !== undefined && item.tabId !== need.tabId) || !named) {
      return false;
    }

    need.itemId = item.id;

    return true;
  };

  /**
   * When each session last bought an approval: a reported record may still link the file it announced, but not one
   * The browser started after an approval, which is that approved call's own.
   */
  const lastApprovedAt = new Map<string, number>();

  /**
   * Whether this url on this tab is the file an approval bought before the browser names its item: the announcement
   * a guard sees for an approved download carries the url and nothing else.
   */
  const approvedNeedUrl = (session: string, url: string, tabId: number): boolean => {
    const need = approvedNeeds.get(session);

    if (need === undefined || need.tabId !== tabId) {
      return false;
    }

    return need.kind === 'exact' ? url === need.url : sameFileUrl(need.url, url);
  };

  /**
   * The tab a refused download step opened, keyed by the step itself. Its approved repeat navigates that tab: a
   * `browser_tabs new` sent again would open a second tab and download the file twice.
   */
  const stepTabs = new Map<string, { readonly tabId: number; readonly since: number }>();

  /**
   * The step alone identifies its tab: the repeat may arrive on the caller's tab or on the one the step opened, and
   * both are the same approval.
   */
  const stepTabKey = (binding: {
    readonly argumentHash: string;
    readonly session: string;
    readonly toolName: string;
  }): string => [binding.session, binding.toolName, binding.argumentHash].join('|');

  /**
   * A download approval belongs to one step on one tab, so that is what its record is filed under. Each tab's
   * approval stays available for that tab's own retry.
   */
  const stepBindingKey = (binding: {
    readonly argumentHash: string;
    readonly session: string;
    readonly tabId: number;
    readonly toolName: string;
  }): string =>
    [binding.session, binding.toolName, binding.argumentHash, String(binding.tabId)].join('|');

  /** Remembers the tab a refused `browser_tabs new` step opened, for the one repeat its token buys. */
  const rememberStepTab = (step: DownloadStep): void => {
    if (step.toolName !== 'browser_tabs') {
      return;
    }

    const at = Date.now();

    for (const [key, entry] of stepTabs) {
      if (entry.since + STEP_TAB_TTL_MS < at) {
        stepTabs.delete(key);
      }
    }

    // The step's own tab is the one it opened, and the token issued for this step binds the same id.
    stepTabs.set(stepTabKey(step), { since: at, tabId: step.tabId });

    // Bounded: only a token that is about to be redeemed can still read one, and an expired entry is memory.
    while (stepTabs.size > STEP_TAB_LIMIT) {
      const oldest = stepTabs.keys().next().value;

      if (oldest === undefined) {
        break;
      }

      stepTabs.delete(oldest);
    }
  };

  /** The tab a refused step opened, while its entry is live: the repeat redeems its token against this tab. */
  const peekStepTab = (binding: {
    readonly argumentHash: string;
    readonly session: string;
    readonly toolName: string;
  }): number | undefined => {
    const entry = stepTabs.get(stepTabKey(binding));

    return entry === undefined || entry.since + STEP_TAB_TTL_MS < Date.now()
      ? undefined
      : entry.tabId;
  };

  /** Closes a tab this call opened and then cannot use: a refusal must not leave it in the session's group. */
  const closeOpenedTab = async (tabId: number): Promise<void> => {
    try {
      await tabsApi.remove?.(tabId);
    } catch {
      // The browser would not close it; the refusal is still the caller's answer.
    }
  };

  /** The tab's id while the browser still has it: a step whose tab was closed cannot run anywhere. */
  const liveTabOrUndefined = async (tabId: number): Promise<number | undefined> => {
    try {
      const tab = await tabsApi.get?.(tabId);

      return tab === undefined || tab.id === undefined ? undefined : tab.id;
    } catch {
      return undefined;
    }
  };

  /** The tab a refused step opened, taken once: the repeat that redeems the token is the only call that may have it. */
  const takeStepTab = (binding: {
    readonly argumentHash: string;
    readonly session: string;
    readonly toolName: string;
  }): number | undefined => {
    const tabId = peekStepTab(binding);

    stepTabs.delete(stepTabKey(binding));

    return tabId;
  };

  /**
   * The binding each download approval was issued under, filed under the step it belongs to and the tab that approval
   * was issued for. A refusal's retry is not re-classified as sensitive — post-action, the gate sees a file it never
   * asked about — so the retry has no sensitive element of its own: the token still has to match the call it was
   * issued for.
   */
  const approvedStepBindings = new Map<
    string,
    {
      readonly binding: {
        readonly element?: string | undefined;
        readonly origin: string;
        readonly tabId: number;
      };
      readonly since: number;
    }
  >();

  /** Remembers the binding a download token was issued under, for the one repeat its token buys. */
  const rememberApprovedBinding = (
    step: {
      readonly argumentHash: string;
      readonly session: string;
      readonly toolName: string;
    },
    binding: {
      readonly element?: string | undefined;
      readonly origin: string;
      readonly tabId: number;
    }
  ): void => {
    const at = Date.now();

    for (const [key, entry] of approvedStepBindings) {
      if (entry.since + STEP_TAB_TTL_MS < at) {
        approvedStepBindings.delete(key);
      }
    }

    approvedStepBindings.set(stepBindingKey({ ...step, tabId: binding.tabId }), {
      binding,
      since: at,
    });

    // Bounded the same way the step tabs are: only a token that is about to be redeemed can still read one.
    while (approvedStepBindings.size > STEP_TAB_LIMIT) {
      const oldest = approvedStepBindings.keys().next().value;

      if (oldest === undefined) {
        break;
      }

      approvedStepBindings.delete(oldest);
    }
  };

  /** The binding a download approval for this step on this tab was issued under, while its entry is live. */
  const peekApprovedBinding = (
    step: {
      readonly argumentHash: string;
      readonly session: string;
      readonly toolName: string;
    },
    tabId: number
  ):
    | {
        readonly element?: string | undefined;
        readonly origin: string;
        readonly tabId: number;
      }
    | undefined => {
    const entry = approvedStepBindings.get(stepBindingKey({ ...step, tabId }));

    return entry === undefined || entry.since + STEP_TAB_TTL_MS < Date.now()
      ? undefined
      : entry.binding;
  };

  /**
   * Issues the token a download refusal buys, and remembers the binding under it in the same step: the retry
   * presents this token against a call the gate may no longer classify as sensitive, so the record is what it has.
   */
  const issueDownloadToken = (
    binding: {
      readonly element?: string | undefined;
      readonly origin: string;
      readonly tabId: number;
    },
    step: {
      readonly argumentHash: string;
      readonly session: string;
      readonly toolName: string;
    },
    need?: StepTokenNeed
  ): string => {
    const token = tokens.issue({
      argumentHash: step.argumentHash,
      element: binding.element,
      ...(need === undefined ? {} : { need }),
      origin: binding.origin,
      reason: SENSITIVE_REASON.download,
      session: step.session,
      tabId: binding.tabId,
      toolName: step.toolName,
    });

    rememberApprovedBinding(step, binding);

    return token;
  };

  /** Drops everything a session's downloads left behind: its records, its steps and its approvals. */
  const clearSessionRecords = (session: string): void => {
    // The session's released tabs go with its records so a long-lived worker does not retain them.
    releasedInterceptorTabs.forgetSession(session);
    tokens.clearSession(session);
    downloadRecords.delete(session);

    if (lateInterceptedDownloads.delete(session)) {
      persistInterceptState();
    }

    unguardedDownloads.delete(session);
    approvedNeeds.delete(session);
    lastApprovedAt.delete(session);

    // The session's steps are over with it: no later call may resolve one of their tabs.
    for (const key of stepTabs.keys()) {
      if (key.startsWith(`${session}|`)) {
        stepTabs.delete(key);
      }
    }

    // Nor may it redeem an approval for one of them: the token is burnt with the session that would present it.
    for (const key of approvedStepBindings.keys()) {
      if (key.startsWith(`${session}|`)) {
        approvedStepBindings.delete(key);
      }
    }
  };

  /** A session that ends owes no approval, and its stopped files stay unreported: there is no model left to tell. */
  const closeSessionRecords = (session: string): void => {
    clearSessionRecords(session);
    closedSessions.add(session);
    abortSessionCalls(session);

    // Bounded: an old handle that is reused is reopened explicitly, and only the live ones can hold a record.
    while (closedSessions.size > CLOSED_SESSION_LIMIT) {
      const oldest = closedSessions.values().next().value;

      if (oldest === undefined) {
        break;
      }

      closedSessions.delete(oldest);
    }
  };

  /**
   * Ends a session's downloads with it. A closed handle marks the session closed; disposing a caller while its
   * Session stays live aborts its in-flight calls without closing the handle.
   */
  const closeDownloads = (session: string, markClosed: boolean): void => {
    if (markClosed) {
      closeSessionRecords(session);
    } else {
      clearSessionRecords(session);
      abortSessionCalls(session);
    }

    for (const [tabId, watch] of tabDownloadWatches) {
      if (watch.session === session) {
        watch.stop();
        tabDownloadWatches.delete(tabId);
      }
    }

    for (const [tabId, step] of tabDownloadSteps) {
      if (step.session === session) {
        tabDownloadSteps.delete(tabId);
      }
    }

    forgetSessionDownloadTabs(session);

    // The hold's approval dies with the session, and its reports have nobody to read them.
    downloadHold?.closeSession(session);
  };

  /**
   * Queues one download the browser announced where nothing could hold or cancel it: no finished file can be
   * Ruled out, so the model is told it may have been saved and that granting Downloads would guard it.
   */
  const noteUnguardedDownload = (
    session: string,
    download: { readonly suggestedFilename?: string; readonly tabId: number; readonly url?: string }
  ): void => {
    const existing = unguardedDownloads.get(session) ?? [];
    const filename = download.suggestedFilename ?? 'the downloaded file';

    if (existing.some(file => file.filename === filename && file.tabId === download.tabId)) {
      return;
    }

    unguardedDownloads.set(session, [
      ...existing,
      {
        filename,
        kept: true,
        step: undefined,
        tabId: download.tabId,
        url: download.url,
      },
    ]);
  };

  const recordsFor = (session: string): Map<string, DownloadRecord> => {
    const existing = downloadRecords.get(session);

    if (existing !== undefined) {
      return existing;
    }

    const created = new Map<string, DownloadRecord>();

    downloadRecords.set(session, created);

    return created;
  };

  /**
   * A download's one record: by the item the browser created, else by the url its announcement named, and only
   * while that record's own window is live around `at` — a later download of the same url is another call's file.
   */
  const findRecord = (
    session: string,
    input: {
      readonly at?: number | undefined;
      readonly itemId?: number | undefined;
      readonly tabId: number;
      readonly url: string | undefined;
    }
  ): DownloadRecord | undefined => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return undefined;
    }

    if (input.itemId !== undefined) {
      for (const record of records.values()) {
        if (record.itemId === input.itemId) {
          return record;
        }
      }

      return undefined;
    }

    if (input.url === undefined) {
      return undefined;
    }

    // An item already linked is another download of the same url: only an unlinked announcement is this one, and
    // A repeated url answers with the newest of them, which is the announcement this item belongs to.
    const at = input.at ?? Date.now();

    // The file this session's approval bought is nobody's record: no record of an earlier step may adopt it, or the
    // Stop that follows would cancel the file the human approved.
    const approvedNeed = approvedNeeds.get(session);

    if (
      approvedNeed !== undefined &&
      approvedNeed.itemId === undefined &&
      approvedNeed.tabId === input.tabId &&
      sameFileUrl(approvedNeed.url, input.url)
    ) {
      return undefined;
    }

    return [...records.values()]
      .filter(
        record =>
          record.itemId === undefined &&
          // A reported record may still link the file it announced, but only while that item predates the
          // Session's last approved call: anything the browser started after an approval is that call's file.
          (record.kind !== 'reported' ||
            at < (lastApprovedAt.get(session) ?? Number.POSITIVE_INFINITY)) &&
          record.url === input.url &&
          record.tabId === input.tabId &&
          // A record speaks only for the downloads of its own window: an approved repeat's kept file of the same
          // Url started later, and stopping it would delete a file the human approved and report nothing.
          record.since <= at &&
          at <= record.since + currentTimings().guardLingerMs
      )
      .toSorted((left, right) => left.since - right.since)
      .at(-1);
  };

  /** The browser announced a download: one record, and only the attempt that opened it counts it. */
  const announceDownload = (sighting: DownloadSighting): 'own' | 'earlier' => {
    if (closedSessions.has(sighting.session)) {
      // The session is gone: its guard still stops the file, and no record is opened for a model that cannot read it.
      return 'earlier';
    }

    const records = recordsFor(sighting.session);
    const id =
      sighting.guid !== undefined && sighting.guid !== ''
        ? `guid:${sighting.guid}`
        : `url:${sighting.url ?? sighting.filename}`;
    // A guid is the download's identity; a url only names one when the browser gave no guid at all.
    const existing =
      records.get(id) ??
      (sighting.guid === undefined || sighting.guid === ''
        ? findRecord(sighting.session, { tabId: sighting.tabId, url: sighting.url })
        : undefined);

    if (existing !== undefined && (existing.id === id || existing.kind === 'announced')) {
      // The same announcement arrived twice — the linger saw it live, a call drained the buffer — or the same
      // Download was already reported: either way it is not a second download for this call to count.
      return 'earlier';
    }

    records.set(id, {
      attempt: sighting.attempt,
      filename: sighting.filename,
      id,
      itemId: undefined,
      kind: 'announced',
      session: sighting.session,
      since: Date.now(),
      step: sighting.step,
      tabId: sighting.tabId,
      url: sighting.url,
    });

    return 'own';
  };

  /** The browser created the item: link it to its record or open one, and say who stops and reports it. */
  const stopDownload = (
    sighting: DownloadSighting & { readonly itemId: number }
  ): DownloadClaim => {
    const records = recordsFor(sighting.session);
    const existing =
      findRecord(sighting.session, {
        at: Date.now(),
        itemId: sighting.itemId,
        tabId: sighting.tabId,
        url: undefined,
      }) ??
      findRecord(sighting.session, { at: Date.now(), tabId: sighting.tabId, url: sighting.url });

    if (existing === undefined) {
      if (closedSessions.has(sighting.session)) {
        // The session is gone: the file is still stopped, and there is nobody to report it to.
        return 'silent';
      }

      const id = `item:${String(sighting.itemId)}`;

      records.set(id, {
        attempt: sighting.attempt,
        filename: sighting.filename,
        id,
        itemId: sighting.itemId,
        kind: 'stopping',
        session: sighting.session,
        since: Date.now(),
        step: sighting.step,
        tabId: sighting.tabId,
        url: sighting.url,
      });

      return 'own';
    }

    if (existing.itemId !== undefined) {
      // Whoever linked the item first is stopping it: a second cancel would only report the same file twice.
      return 'handled';
    }

    records.set(existing.id, {
      ...existing,
      itemId: sighting.itemId,
      // A reported record stays reported: the model already knows, so this stop must stay silent.
      kind: existing.kind === 'reported' ? 'reported' : 'stopping',
    });

    return existing.attempt === sighting.attempt && existing.kind !== 'reported'
      ? 'linked'
      : 'silent';
  };

  /** The stop settled: the record keeps the file's own outcome, so a later report never invents one. */
  const settleDownload = (session: string, itemId: number, outcome: DiscardOutcome): void => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return;
    }

    for (const [key, record] of records) {
      if (record.itemId === itemId && record.kind !== 'reported') {
        records.set(key, { ...record, kind: outcome.kind === 'kept' ? 'kept' : 'stopped' });
      }
    }
  };

  /** The call that started these downloads reported them: no later call may name them again. */
  const answerDownloads = (session: string, attempt: string): void => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return;
    }

    for (const [key, record] of records) {
      if (record.attempt === attempt && record.kind !== 'reported') {
        records.set(key, { ...record, kind: 'reported' });
      }
    }
  };

  const ledger: DownloadLedger = {
    announced: announceDownload,
    answered: answerDownloads,
    settled: settleDownload,
    stopping: stopDownload,
  };

  /** Ends whatever linger an earlier call left on this tab: a download-capable call owns the downloads from now on. */
  const endLinger = (tabId: number): void => {
    const end = lingers.get(tabId);

    lingers.delete(tabId);
    end?.();
  };

  /**
   * Hands a tab's downloads to the call that is starting: the earlier linger ends and its watch goes with it,
   * because a file this call starts must never be cancelled by the guard that asked for approval. The records
   * stay: a file already stopped is still reported, and only its own session's next call may report it.
   */
  const takeOverDownloads = (tabId: number): void => {
    endLinger(tabId);
    openWatches.delete(tabId);
  };

  /**
   * Finds and stops the downloads a guard left behind: the item a record only announced, and the file an armed
   * watch never saw. One search, never a poll — the call that arrives reports what the browser knows now, and it
   * never waits on the guard that started the file.
   */
  const finishWatchedDownloads = async (session: string): Promise<void> => {
    const checkedAt = Date.now();
    const records = [...(downloadRecords.get(session)?.values() ?? [])].filter(
      record => record.itemId === undefined && record.kind !== 'stopping'
    );
    const watches = [...openWatches.values()].filter(
      watch => watch.session === session && watch.since + currentTimings().guardLingerMs > checkedAt
    );
    const api = downloadsApi?.();

    // A watch whose window is over is not searched again: nothing would have stopped the file anyway.
    if (records.length === 0 && watches.length === 0) {
      return;
    }

    if (api?.search === undefined) {
      // No optional permission: nothing can be searched or deleted, and the records still say what is known.
      return;
    }

    const since = Math.min(
      ...records.map(record => record.since),
      ...watches.map(watch => watch.since)
    );
    // A download the browser reports without a tab is attributed by the page that started it, exactly as the live
    // Listener does, so the candidate tabs' pages are read once for this search.
    const pageByTab = new Map<number, string | undefined>();
    const getTab = tabsApi.get?.bind(tabsApi);

    if (getTab !== undefined) {
      for (const tabId of new Set([
        ...records.map(record => record.tabId),
        ...watches.map(watch => watch.tabId),
      ])) {
        try {
          // eslint-disable-next-line no-await-in-loop -- one read per candidate tab, once per search
          const tab = await getTab(tabId);

          pageByTab.set(tabId, pageOf(tab?.url));
        } catch {
          pageByTab.set(tabId, undefined);
        }
      }
    }

    let found: readonly BrowserDownloadItem[] = [];

    try {
      found = (await api.search({ startedAfter: new Date(since).toISOString() })) ?? [];
    } catch {
      // A search that fails leaves the records to report what the guard already saw.
      return;
    }

    for (const item of found) {
      const owner =
        startedSince(item, since) && !approvedItem(session, item)
          ? ownerOf({ item, pageByTab, records, session, watches })
          : undefined;

      if (owner !== undefined) {
        // eslint-disable-next-line no-await-in-loop -- one item at a time, and each stop settles its own record
        await stopLateDownload(owner, item, api);
      }
    }
  };

  /** The record, or the armed watch, that owns a download the search found: `undefined` when it is another call's. */
  const ownerOf = (input: {
    readonly item: BrowserDownloadItem;
    readonly pageByTab: ReadonlyMap<number, string | undefined>;
    readonly records: readonly DownloadRecord[];
    readonly session: string;
    readonly watches: readonly OpenWatch[];
  }): (DownloadSighting & { readonly itemId: number }) | undefined => {
    const { item, pageByTab, records, session, watches } = input;
    const at = itemStartOf(item);
    // A download without a tab belongs to the page that started it, the tie the live listener uses; a download
    // With a tab is that tab's, and the session's other tabs belong to the user or to another call.
    const referrer = pageOf(item.referrer);
    const candidateTabs =
      item.tabId === undefined
        ? [
            ...new Set([
              ...records.map(record => record.tabId),
              ...watches.map(watch => watch.tabId),
            ]),
          ].filter(tabId => referrer !== undefined && pageByTab.get(tabId) === referrer)
        : [item.tabId];

    // An item a record already links is being stopped by whoever owns it: a second cancel would report it twice.
    if (
      findRecord(session, { at, itemId: item.id, tabId: item.tabId ?? 0, url: undefined }) !==
      undefined
    ) {
      return undefined;
    }

    // Every candidate is consulted: a tab whose page matches but which holds nothing for this item must not hide the
    // Owner on another tab, or the file is neither stopped nor reported.
    // A record matched to this item's own url is the call that announced it, and a watch only knows when its call
    // Started: the two times are not comparable, so a record always wins and a watch is consulted only when no record
    // Owns the item. Within one kind the most recent window wins, because the call that started the file is the one the
    // Report has to ask the model to repeat. This ledger is one session's, so two sessions cannot both answer here.
    let bestRecord: { readonly record: DownloadRecord; readonly tabId: number } | null = null;
    let bestWatch: {
      readonly since: number;
      readonly tabId: number;
      readonly watch: OpenWatch;
    } | null = null;

    for (const tabId of candidateTabs) {
      const record = findRecord(session, { at, tabId, url: downloadUrlOf(item) });

      if (record === undefined) {
        const watch = watches.find(candidate => candidate.tabId === tabId);

        if (
          watch !== undefined &&
          startedSince(item, watch.since) &&
          (bestWatch === null || watch.since > bestWatch.since)
        ) {
          bestWatch = { since: watch.since, tabId, watch };
        }
      } else if (bestRecord === null || record.since > bestRecord.record.since) {
        bestRecord = { record, tabId };
      }
    }

    if (bestRecord !== null) {
      const { record, tabId } = bestRecord;

      return {
        attempt: record.attempt,
        // The record knows the name the browser announced.
        filename: record.filename,
        guid: undefined,
        itemId: item.id,
        session,
        step: record.step,
        tabId,
        url: downloadUrlOf(item),
      };
    }

    return bestWatch === null
      ? undefined
      : {
          attempt: bestWatch.watch.attempt,
          // A watch only knows the item it just found.
          filename: fileNameOf(item),
          guid: undefined,
          itemId: item.id,
          session,
          step: bestWatch.watch.step,
          tabId: bestWatch.tabId,
          url: downloadUrlOf(item),
        };
  };

  /** Stops a download a guard left behind and settles its one record: the report reads the true outcome later. */
  const stopLateDownload = async (
    owner: DownloadSighting & { readonly itemId: number },
    item: BrowserDownloadItem,
    api: BrowserDownloadsApi
  ): Promise<void> => {
    if (stopDownload(owner) === 'handled') {
      return;
    }

    settleDownload(owner.session, item.id, await discardDownload(api, item, currentTimings()));
  };

  /** The reports this session owes without a search: what the ledger already knows. Each stays as the stop's own memory. */
  const drainDownloadReports = (session: string): readonly DownloadReport[] => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return [];
    }

    const reports: DownloadReport[] = [];

    for (const [key, record] of records) {
      // A stop that has not settled is not reported yet: its file may still be kept, and a report now would say it
      // Was deleted and never name the file that survived. The next call reports it once its outcome is known.
      if (record.kind !== 'stopping' && record.kind !== 'reported') {
        // Reported once: the record itself stays, so the same item is never stopped or named a second time.
        records.set(key, { ...record, kind: 'reported' });
        reports.push({
          filename: record.filename,
          kept: record.kind === 'kept',
          step: record.step,
          tabId: record.tabId,
          url: record.url,
        });
      }
    }

    pruneRecords(session, Date.now());

    return reports;
  };

  /**
   * One last attempt at a stop that outlived its window. `undefined` means the browser could not say whether the item
   * still exists — no search at all, or one that threw — so the record keeps waiting instead of claiming that a file it
   * never looked for is gone. Only a search that answers counts, and an item missing from the history still has its
   * file deleted once more by id before the record may say the file is removed.
   */
  const overdueOutcome = async (
    api: BrowserDownloadsApi | undefined,
    record: DownloadRecord,
    itemId: number
  ): Promise<DiscardOutcome | undefined> => {
    if (api === undefined) {
      // Without the optional permission nothing can be searched or deleted: the file is unaccounted for, not stopped.
      return undefined;
    }

    const listed = await lookUpDownload(api, itemId);

    if (listed.kind === 'unknown') {
      return undefined;
    }

    if (listed.kind === 'found') {
      return discardDownload(api, listed.item, currentTimings());
    }

    // The item left the history, and that alone does not prove its file went with it: delete it once more by id.
    if (api.removeFile === undefined) {
      return { filename: record.filename, kind: 'kept' };
    }

    try {
      await api.removeFile(itemId);
      await api.erase?.({ id: itemId });

      return { filename: record.filename, kind: 'removed' };
    } catch {
      return { filename: record.filename, kind: 'kept' };
    }
  };

  /**
   * A stop that never settled is settled here rather than dropped: past its bound the item is looked up once more, and
   * the record keeps the true outcome, so the report that follows names a file the human keeps instead of forgetting it.
   */
  const settleOverdueStops = async (session: string): Promise<void> => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return;
    }

    const api = downloadsApi?.();
    const at = Date.now();

    /** One overdue stop: the true outcome when the browser can say it, else one more attempt on a later call. */
    const settleOne = async (key: string, record: DownloadRecord): Promise<void> => {
      const { itemId } = record;

      // A stopping record always carries the item it is stopping: one without it never stopped a file.
      if (itemId === undefined) {
        return;
      }

      try {
        const outcome = await overdueOutcome(api, record, itemId);

        if (outcome !== undefined) {
          settleDownload(session, itemId, outcome);

          return;
        }

        const tries = (record.attempts ?? 0) + 1;

        if (tries >= OVERDUE_STOP_ATTEMPTS) {
          // The browser never answered: the file the record names is reported as kept, never as stopped.
          settleDownload(session, itemId, { filename: record.filename, kind: 'kept' });

          return;
        }

        records.set(key, { ...record, attempts: tries });
      } catch {
        // The lookup, cancel or delete above threw: as far as this runtime can tell the file is still there.
        settleDownload(session, itemId, { filename: record.filename, kind: 'kept' });
      }
    };

    for (const [key, record] of records) {
      if (record.kind === 'stopping' && record.since + currentTimings().guardLingerMs < at) {
        // eslint-disable-next-line no-await-in-loop -- one overdue stop at a time, each its own item
        await settleOne(key, record);
      }
    }
  };

  /** Forgets reported records once their window is over: an unsettled stop still owes the model its outcome. */
  const pruneRecords = (session: string, at: number): void => {
    const records = downloadRecords.get(session);

    if (records === undefined) {
      return;
    }

    for (const [key, record] of records) {
      // Only a record that has already been reported is memory. Pruning a running stop would let its outcome land on
      // Nothing — a file the browser kept would never be named — so it stays until the settlement above writes it.
      if (record.kind === 'reported' && record.since + currentTimings().guardLingerMs < at) {
        records.delete(key);
      }
    }

    if (records.size === 0) {
      downloadRecords.delete(session);
    }
  };

  /** Everything this session owes a report for: one search for the items a guard left behind, then the records. */
  const collectDownloadReports = async (session: string): Promise<readonly DownloadReport[]> => {
    await finishWatchedDownloads(session);
    // A stop that outlived its window is settled before the drain reads the records: nothing is dropped.
    await settleOverdueStops(session);

    return drainDownloadReports(session);
  };

  const sessionFor = (tabId: number): BrowserToolSession => {
    const existing = sessions.get(tabId);

    if (existing !== undefined) {
      return existing;
    }

    const created = createBrowserToolSession({
      debuggerApi,
      // A live predicate, not a copy: the voucher lasts only while the tab is still a blank one this runtime opened.
      ownedTab: () => sessionOwnedTabs.has(tabId),
      scriptingApi,
      tabId,
      tabsApi,
    });

    sessions.set(tabId, created);
    return created;
  };

  /** Forwards one announcement to the hold at most once, whoever saw it first. */
  const announceToHold = (download: BrowserToolDownload, tabId: number): void => {
    if (downloadHold === undefined || forwardedAnnouncements.has(download)) {
      return;
    }

    forwardedAnnouncements.add(download);
    downloadHold.announce({ ...download, tabId });
  };

  /** Keeps one live agent tab's announcement watch attached across calls, until the tab or its session ends. */
  const ensureTabDownloadWatch = (session: string, tabId: number): void => {
    if (
      downloadHold === undefined ||
      downloadsApi?.() === undefined ||
      closedSessions.has(session) ||
      tabDownloadRegistrations.get(tabId)?.session !== session
    ) {
      return;
    }

    const existing = tabDownloadWatches.get(tabId);

    if (existing !== undefined) {
      if (existing.session === session) {
        return;
      }

      existing.stop();
      tabDownloadWatches.delete(tabId);
    }

    const tabSession = sessionFor(tabId);
    const stop = tabSession.watchDownloads(download => {
      if (
        closedSessions.has(session) ||
        downloadsApi?.() === undefined ||
        tabDownloadRegistrations.get(tabId)?.session !== session
      ) {
        return;
      }

      announceToHold(download, tabId);
    });

    tabDownloadWatches.set(tabId, { session, stop });
    // Chrome only raises `debugger.onEvent` for an attached tab: attach so an announcement can actually reach the hold.
    void (async (): Promise<void> => {
      try {
        await tabSession.attach();
      } catch {
        const current = tabDownloadWatches.get(tabId);

        if (current?.stop === stop) {
          current.stop();
          tabDownloadWatches.delete(tabId);
        }

        return;
      }

      const current = tabDownloadWatches.get(tabId);
      const stillLive =
        current?.stop === stop &&
        !closedSessions.has(session) &&
        tabDownloadRegistrations.get(tabId)?.session === session;

      if (stillLive) {
        return;
      }

      if (current?.stop === stop) {
        current.stop();
        tabDownloadWatches.delete(tabId);
      } else if (current !== undefined) {
        // A newer watch on the tab owns the shared attachment; leave it alone.
        return;
      }

      // The watch ended while the attach was in flight: release the attachment unless another call still owns it.
      if (
        sessions.get(tabId) === tabSession &&
        !activeCallSessions.has(tabId) &&
        !inFlight.has(tabId)
      ) {
        await tabSession.releaseAttachment();
      }
    })();
  };

  /**
   * Registers a tab a session's page opened, inheriting the opener's step rebound to the new tab. Both the session's
   * `tabs.onCreated` listener and the active call's listener may report the same tab; a repeat for the same session
   * keeps the existing page and generation so a pending page lookup still lands, and only fills in a missing step.
   */
  const registerOpenedDownloadTab = (input: {
    readonly fallbackStep?: DownloadStep | undefined;
    readonly openerTabId: number | undefined;
    readonly session: string;
    readonly tabId: number;
  }): void => {
    const { fallbackStep, openerTabId, session, tabId } = input;

    if (downloadHold === undefined || closedSessions.has(session)) {
      return;
    }

    sessionOwnedTabs.add(tabId);
    const inherited = openerTabId === undefined ? undefined : tabDownloadSteps.get(openerTabId);
    let base: DownloadStep | undefined = undefined;

    if (inherited?.session === session) {
      base = inherited;
    } else if (fallbackStep?.session === session) {
      base = fallbackStep;
    }

    // A `browser_tabs new` step's tab is the one it opened, so an inherited copy keeps that id: its approved repeat
    // Remembers the opener and redeems the token against the same tab. Other steps move to the tab they now run on.
    const step =
      base === undefined
        ? undefined
        : { ...base, tabId: base.toolName === 'browser_tabs' ? base.tabId : tabId };

    if (step === undefined) {
      tabDownloadSteps.delete(tabId);
    } else {
      tabDownloadSteps.set(tabId, step);
    }

    const existing = tabDownloadRegistrations.get(tabId);

    if (existing !== undefined && existing.session === session) {
      if (existing.step === undefined && step !== undefined) {
        tabDownloadRegistrations.set(tabId, { ...existing, step });
        downloadHold.tab({ page: existing.page, session, step, tabId });
      }

      ensureTabDownloadWatch(session, tabId);
      return;
    }

    setDownloadTab({ page: '', session, step, tabId });
    ensureTabDownloadWatch(session, tabId);
  };

  /** Queues a download the persistent interceptor failed between calls, only for a session still live. */
  const noteLateIntercepted = (ownerSession: string | undefined, stop: InterceptedStop): void => {
    if (ownerSession === undefined || closedSessions.has(ownerSession)) {
      return;
    }

    if (queueLateStop(ownerSession, stop)) {
      persistInterceptState();
    }
  };

  /** Runs one tab's interceptor transition after every earlier one has settled. */
  const serializeTabInterceptor = <Result>(
    tabId: number,
    task: () => Promise<Result>
  ): Promise<Result> => {
    const previous = tabInterceptorTransitions.get(tabId) ?? Promise.resolve();
    const result = (async (): Promise<Result> => {
      await previous;

      return task();
    })();
    const tail = Promise.withResolvers<void>();

    tabInterceptorTransitions.set(tabId, tail.promise);
    void (async (): Promise<void> => {
      try {
        await result;
      } catch {
        // The caller settles its own failure; later transitions on the tab still run.
      } finally {
        tail.resolve();

        if (tabInterceptorTransitions.get(tabId) === tail.promise) {
          tabInterceptorTransitions.delete(tabId);
        }
      }
    })();

    return result;
  };

  let interceptIdleTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  const clearInterceptIdleTimer = (): void => {
    if (interceptIdleTimer !== undefined) {
      clearTimeout(interceptIdleTimer);
      interceptIdleTimer = undefined;
    }
  };

  /**
   * Explicitly ends a tab's response interception and drops its watcher from the map. `dormant` keeps the tab's
   * wanted interception in the persisted record for the next call or woken worker to arm again. `upTo` only
   * releases a guard owned by `session` in an incarnation up to the one it observed, never a later one.
   */
  const disarmTabInterceptor = (
    tabId: number,
    dormant = false,
    upTo?: { readonly session: string; readonly incarnation: number }
  ): Promise<void> => {
    if (!dormant && !interceptStateHydrated) {
      disarmedTabsBeforeHydration.add(tabId);
    }

    return serializeTabInterceptor(tabId, async () => {
      const interceptor = tabInterceptors.get(tabId);

      if (upTo !== undefined) {
        const dormantMatch = interceptor === undefined ? dormantInterceptors.get(tabId) : undefined;
        const incarnation =
          interceptor === undefined ? dormantMatch?.incarnation : interceptor.armIncarnation();
        const owner =
          interceptor === undefined ? dormantMatch?.ownerSession : interceptor.ownerSession();

        if (owner !== upTo.session || incarnation === undefined || incarnation > upTo.incarnation) {
          return;
        }
      }

      let changed = false;

      if (dormant) {
        if (interceptor !== undefined) {
          dormantInterceptors.set(tabId, {
            incarnation: interceptor.armIncarnation(),
            ownerSession: interceptor.ownerSession(),
          });
          changed = true;
        }
      } else if (dormantInterceptors.delete(tabId)) {
        changed = true;
      }

      if (interceptor === undefined) {
        if (changed) {
          persistInterceptState();
        }

        return;
      }

      tabInterceptors.delete(tabId);
      persistInterceptState();
      await interceptor.disarm();

      if (tabInterceptors.size === 0) {
        clearInterceptIdleTimer();
      }
    });
  };

  /** Releases every armed response interceptor, for an extension-wide permission grant or the worker going idle. */
  const disarmAllTabInterceptors = async (dormant = false): Promise<void> => {
    const tabs = new Set(tabInterceptors.keys());

    if (!dormant) {
      for (const tabId of dormantInterceptors.keys()) {
        tabs.add(tabId);
      }
    }

    await Promise.all([...tabs].map(tabId => disarmTabInterceptor(tabId, dormant)));
  };

  /** Arms again after an idle disarm before a call runs, so a delayed response is still guarded. */
  const scheduleInterceptIdleDisarm = (): void => {
    clearInterceptIdleTimer();

    if (tabInterceptors.size === 0) {
      return;
    }

    interceptIdleTimer = setTimeout(() => {
      interceptIdleTimer = undefined;

      if (tabInterceptors.size === 0) {
        return;
      }

      if (inFlight.size > 0 || tabInterceptorTransitions.size > 0) {
        scheduleInterceptIdleDisarm();
        return;
      }

      // Move the tabs to dormant instead of forgetting them: Chrome is about to stop an idle worker, and the next
      // Woken worker or call arms the watcher again without leaving Fetch armed while nobody can answer it.
      void disarmAllTabInterceptors(true);
    }, currentTimings().interceptIdleDisarmMs);

    interceptIdleTimer.unref?.();
  };

  const touchInterceptorActivity = (): void => {
    if (tabInterceptors.size > 0) {
      scheduleInterceptIdleDisarm();
    }
  };

  /** Arms (or re-asserts after a debugger re-attach) the tab's response interceptor for one intercept call. */
  const armTabInterceptor = (
    tabId: number,
    ownerSession: string | undefined,
    {
      active = true,
      incarnation: ownerIncarnation,
    }: { readonly active?: boolean; readonly incarnation: number }
  ): Promise<ResponseInterceptor | undefined> =>
    serializeTabInterceptor(tabId, async () => {
      const ownerEnded = (): boolean =>
        ownerSession !== undefined &&
        (closedSessions.has(ownerSession) ||
          sessionIncarnation(ownerSession) !== ownerIncarnation ||
          releasedInterceptorTabs.isReleased(ownerSession, tabId));

      // A session that ended or lost the tab while this call was queued must not arm a watcher.
      if (ownerEnded()) {
        return;
      }

      const tabSession = sessionFor(tabId);

      if (tabSession.backend !== 'debugger') {
        return;
      }

      let interceptor = tabInterceptors.get(tabId);

      if (interceptor === undefined) {
        interceptor = createTabResponseInterceptor(tabSession, {
          onActivity: touchInterceptorActivity,
          onLateStopped: noteLateIntercepted,
          timings: currentTimings(),
        });
        tabInterceptors.set(tabId, interceptor);
      }

      dormantInterceptors.delete(tabId);

      const armed = await interceptor.arm(ownerSession, active, ownerIncarnation);

      if (!armed) {
        if (tabInterceptors.get(tabId) === interceptor) {
          tabInterceptors.delete(tabId);
        }

        persistInterceptState();
        return;
      }

      if (ownerEnded()) {
        // The session ended or lost the tab while Fetch.enable was in flight: release the domain that was just armed.
        if (tabInterceptors.get(tabId) === interceptor) {
          tabInterceptors.delete(tabId);
        }

        persistInterceptState();
        await interceptor.disarm();
        return;
      }

      persistInterceptState();
      scheduleInterceptIdleDisarm();
      return interceptor;
    });

  /** Releases a stale debugger left by a stopped worker when this tab's interceptor is not restored. */
  const releaseStaleResponseInterceptor = async (tabId: number): Promise<void> => {
    const attached = sessions.get(tabId);

    if (attached?.isAttached() === true) {
      try {
        await attached.send('Fetch.disable');
      } catch {
        // A target that is gone has nothing left to release.
      }

      return;
    }

    if (debuggerApi === undefined) {
      return;
    }

    try {
      await debuggerApi.detach({ tabId });
    } catch {
      // Nothing of this extension was attached to the tab: there is nothing to release.
    }
  };

  /** Restores queued delayed stops for sessions that are still live. */
  const queuePersistedLateStops = (late: PersistedResponseInterceptState['late']): void => {
    for (const [session, stops] of Object.entries(late)) {
      if (!closedSessions.has(session)) {
        for (const stop of stops) {
          queueLateStop(session, stop);
        }
      }
    }
  };

  /** Whether a persisted tab id still names a tab the browser has. */
  const persistedTabExists = async (tabId: number): Promise<boolean> => {
    const get = tabsApi.get?.bind(tabsApi);

    if (get === undefined) {
      return true;
    }

    try {
      return (await get(tabId)) !== undefined;
    } catch {
      return false;
    }
  };

  /** Re-arms one persisted tab unless its owner or permission ended, or its tab is gone. */
  const restorePersistedInterceptor = async (
    armed: PersistedResponseInterceptState['armed'][number],
    permissionGranted: boolean
  ): Promise<void> => {
    const { ownerSession, tabId } = armed;
    const ownerEnded = (): boolean =>
      ownerSession !== undefined &&
      (closedSessions.has(ownerSession) ||
        sessionHasIncarnation(ownerSession) ||
        releasedInterceptorTabs.isReleased(ownerSession, tabId));

    if (tabInterceptors.has(tabId)) {
      return;
    }

    const explicitlyDisarmed = disarmedTabsBeforeHydration.has(tabId);

    if (ownerEnded() || permissionGranted || explicitlyDisarmed || debuggerApi === undefined) {
      await releaseStaleResponseInterceptor(tabId);
      return;
    }

    const tabExists = await persistedTabExists(tabId);

    // The session may have ended or the tab been disarmed while the tab read was pending: release the stale debugger
    // Instead of leaving it attached with no watcher.
    if (ownerEnded() || disarmedTabsBeforeHydration.has(tabId)) {
      await releaseStaleResponseInterceptor(tabId);
      return;
    }

    if (!tabExists) {
      return;
    }

    // The record predates this worker: incarnation 0 is the base every close or dispose sweep reaches.
    const restored = await armTabInterceptor(tabId, ownerSession, {
      active: false,
      incarnation: 0,
    });

    if (restored === undefined && (ownerEnded() || disarmedTabsBeforeHydration.has(tabId))) {
      await releaseStaleResponseInterceptor(tabId);
    }
  };

  /**
   * Restores the record a stopped worker left: queued late stops and the tabs whose watcher must answer Document
   * pauses. Called once when the runtime is built, before a tool call reads the late queue.
   */
  const hydrateResponseInterceptState = async (): Promise<void> => {
    let hydrated = false;

    try {
      const stored =
        responseInterceptPersistence === undefined
          ? undefined
          : await responseInterceptPersistence.read();

      if (stored !== undefined) {
        queuePersistedLateStops(stored.late);

        const permissionGranted = downloadsApi?.() !== undefined;

        for (const armed of stored.armed) {
          // eslint-disable-next-line no-await-in-loop -- restore tabs one at a time so transitions stay ordered
          await restorePersistedInterceptor(armed, permissionGranted);
        }
      }

      hydrated = true;
    } catch {
      // A failed read or restore keeps the stored record untouched: a partial snapshot must not replace it.
      interceptHydrationFailed = true;
    } finally {
      interceptStateHydrated = true;
      disarmedTabsBeforeHydration.clear();
      interceptHydration.resolve();

      if (hydrated) {
        persistInterceptState();
      }

      pruneSessionIncarnations();
    }
  };

  /**
   * Explicitly ends every response interceptor owned by or grouped under one session. With `upToIncarnation`, only
   * guards owned by the session in an incarnation up to that one are released: a deferred close cannot reach an
   * interceptor a later call armed for the same reopened handle.
   */
  const disarmSessionInterceptors = async (
    session: string,
    upToIncarnation?: number
  ): Promise<void> => {
    beginSessionCleanup(session);

    try {
      await interceptHydration.promise;

      const tabs = new Set<number>();
      const candidates = new Set<number>([
        ...tabInterceptors.keys(),
        ...dormantInterceptors.keys(),
      ]);

      for (const tabId of candidates) {
        const interceptor = tabInterceptors.get(tabId);
        const dormant = interceptor === undefined ? dormantInterceptors.get(tabId) : undefined;
        const owner =
          interceptor === undefined ? dormant?.ownerSession : interceptor.ownerSession();
        const incarnation =
          interceptor === undefined ? dormant?.incarnation : interceptor.armIncarnation();

        const owned = owner === session;

        if (upToIncarnation === undefined) {
          if (owned || groups.sessionForTab(tabId) === session) {
            tabs.add(tabId);
          }
        } else if (owned && incarnation !== undefined && incarnation <= upToIncarnation) {
          tabs.add(tabId);
        }
      }

      const disarmable = [...tabs].filter(tabId => !activeCallSessions.has(tabId));

      await Promise.all(
        disarmable.map(tabId =>
          disarmTabInterceptor(
            tabId,
            false,
            upToIncarnation === undefined ? undefined : { incarnation: upToIncarnation, session }
          )
        )
      );
    } finally {
      endSessionCleanup(session);
      pruneSessionIncarnations();
    }
  };

  void hydrateResponseInterceptState();

  /**
   * Revokes one live agent session's access to one tab: aborts its in-flight call there, releases its lease,
   * drops its agent-only download and approval state, and detaches the debugger when no other caller needs it.
   */
  const revokeAgentTab = async (sessionHandle: string, tabId: number): Promise<void> => {
    // A hydration still restoring the record, or a call that started before this change, must not arm a watcher.
    releasedInterceptorTabs.release(sessionHandle, tabId);
    abortTabCalls(sessionHandle, tabId);

    const active = activeCallSessions.get(tabId);

    if (active?.session === sessionHandle) {
      active.hook();
    }

    leases.releaseSessionTab(sessionHandle, tabId);

    const watch = tabDownloadWatches.get(tabId);

    if (watch?.session === sessionHandle) {
      watch.stop();
      tabDownloadWatches.delete(tabId);
    }

    const registration = tabDownloadRegistrations.get(tabId);

    if (registration?.session === sessionHandle) {
      endLinger(tabId);
      forgetDownloadTab(tabId);
      downloadHold?.tab({ detach: tabId });
    }

    const openWatch = openWatches.get(tabId);

    if (openWatch?.session === sessionHandle) {
      openWatches.delete(tabId);
      endLinger(tabId);
    }

    const step = tabDownloadSteps.get(tabId);

    if (step?.session === sessionHandle) {
      tabDownloadSteps.delete(tabId);
    }

    for (const [key, entry] of stepTabs) {
      if (key.startsWith(`${sessionHandle}|`) && entry.tabId === tabId) {
        stepTabs.delete(key);
      }
    }

    for (const [key, entry] of approvedStepBindings) {
      if (key.startsWith(`${sessionHandle}|`) && entry.binding.tabId === tabId) {
        approvedStepBindings.delete(key);
      }
    }

    if (approvedNeeds.get(sessionHandle)?.tabId === tabId) {
      approvedNeeds.delete(sessionHandle);
      lastApprovedAt.delete(sessionHandle);
    }

    const interceptorOwner =
      tabInterceptors.get(tabId)?.ownerSession() ?? dormantInterceptors.get(tabId)?.ownerSession;

    if (interceptorOwner === sessionHandle) {
      await disarmTabInterceptor(tabId);
    }

    sessionOwnedTabs.delete(tabId);

    const remainingHolder = leases.holder(tabId);
    const remainingActive = activeCallSessions.get(tabId);
    const heldByOther =
      remainingHolder !== undefined &&
      !(
        remainingHolder.caller.kind === 'agent' &&
        remainingHolder.caller.sessionHandle === sessionHandle
      );
    const activeByOther =
      remainingActive !== undefined && remainingActive.session !== sessionHandle;

    if (!heldByOther && !activeByOther) {
      autoAttachedTabs.delete(tabId);
      await disposeBrowserToolSession(sessions, tabId);
    }
  };

  const disposeTab = async (tabId: number): Promise<void> => {
    if (!interceptStateHydrated) {
      disarmedTabsBeforeHydration.add(tabId);
    }
    for (const opening of openingTabs) {
      if (opening.tabId === tabId) {
        openingTabs.delete(opening);
      }
    }
    // Invalidates a pending page lookup before the first await, so it cannot restore a disposed tab in the hold.
    forgetDownloadTab(tabId);
    releasedInterceptorTabs.forgetTab(tabId);
    tabDownloadWatches.get(tabId)?.stop();
    tabDownloadWatches.delete(tabId);
    tabDownloadSteps.delete(tabId);
    chains.delete(tabId);
    // A step that opened this tab can never be repeated on it: forgetting the entry keeps a stale approval from
    // Resolving to a dead tab id.
    for (const [key, entry] of stepTabs) {
      if (entry.tabId === tabId) {
        stepTabs.delete(key);
      }
    }
    // A download approval issued for a step on this tab has no call left to redeem it on.
    for (const [key, entry] of approvedStepBindings) {
      if (entry.binding.tabId === tabId) {
        approvedStepBindings.delete(key);
      }
    }
    inFlight.delete(tabId);
    activeCallSessions.delete(tabId);
    // A closed tab has no next call, so its linger is over and nothing will report what it left: both go with it.
    takeOverDownloads(tabId);
    // A tab being disposed releases any response interception still armed on it before its debugger detaches.
    await disarmTabInterceptor(tabId);
    // A tab the browser closed cannot start a download, and its announcements belong to no page any more.
    downloadHold?.tab({ detach: tabId });
    autoAttachedTabs.delete(tabId);
    sessionOwnedTabs.delete(tabId);
    groups.noteTabRemoved(tabId);
    leases.releaseTab(tabId);
    await disposeBrowserToolSession(sessions, tabId);
  };

  const runExclusive = async <Result>(
    tabId: number,
    task: () => Promise<Result>
  ): Promise<Result> => {
    const previous = chains.get(tabId) ?? Promise.resolve();
    const { promise: gate, resolve } = Promise.withResolvers<void>();

    // The chain entry settles only after both the earlier call and this one's gate: callers run in admission order.
    chains.set(
      tabId,
      (async (): Promise<void> => {
        await previous;
        await gate;
      })()
    );

    await previous;

    try {
      return await task();
    } finally {
      resolve();
    }
  };

  /** One tab's commit state; undefined when the tab is gone. */
  const tabProgressOf = async (tabId: number): Promise<TabProgress | undefined> => {
    const get = tabsApi.get?.bind(tabsApi);

    if (get === undefined) {
      return undefined;
    }

    try {
      // `chrome.tabs.Tab` carries `status` and `pendingUrl`, which the narrow tabs interface does not model.
      const tab: TabProgress = await get(tabId);

      return tab;
    } catch {
      // A closed or never-existing tab id.
      return undefined;
    }
  };

  /**
   * Waits until the tab's own document has committed to a page the debugger can
   * attach to. Chrome creates a tab on `about:blank` and commits the requested
   * navigation a moment later — on a loaded CI runner longer than any fixed
   * sleep — so this wakes on `tabs.onUpdated` and re-reads the tab as a safety
   * net when the event is missed. Bounded: a tab that never commits yields
   * `undefined`, and a loaded tab at a URL no grant can name is final at once.
   */
  const committedTabUrl = async (tabId: number): Promise<string | undefined> => {
    const updated = tabsApi.onUpdated;
    const deadline = Date.now() + TAB_COMMIT_TIMEOUT_MS;

    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- one read per round trip, in commit order
      const tab = await tabProgressOf(tabId);

      if (tab === undefined) {
        return undefined;
      }

      if (isInspectablePageUrl(tab.url)) {
        return tab.url;
      }

      // Only positive evidence of a navigation in flight is worth waiting for: a loaded tab at a URL no grant can name (a `chrome://` page, a user's `about:blank`) will not become inspectable.
      if (tab.pendingUrl === undefined && tab.status !== 'loading') {
        return undefined;
      }

      if (Date.now() >= deadline) {
        return undefined;
      }

      const { promise: wake, resolve: signal } = Promise.withResolvers<void>();
      const listener: TabUpdateListener = changedTabId => {
        if (changedTabId === tabId) {
          signal();
        }
      };
      const timer = setTimeout(signal, TAB_COMMIT_POLL_MS);

      updated?.addListener(listener);

      try {
        // eslint-disable-next-line no-await-in-loop -- one bounded wait for the tab's next change
        await wake;
      } finally {
        clearTimeout(timer);
        updated?.removeListener(listener);
      }
    }
  };

  /**
   * The url of the tab's own document, read through the debugger's frame tree —
   * the one URL the browser withholds from `tabs.Tab` on a page the extension
   * may not read. `undefined` when the attach cannot answer at all.
   */
  const frameUrlOf = async (tabId: number): Promise<string | undefined> => {
    try {
      const parsed = FRAME_TREE_URL.safeParse(await sessionFor(tabId).send('Page.getFrameTree'));

      return parsed.success ? parsed.data.frameTree.frame?.url : undefined;
    } catch {
      // A tab the debugger cannot attach to has no readable document, which is what the precheck then reports.
      return undefined;
    }
  };

  /**
   * Whether this tab is one the runtime opened for a session and is still
   * blank. The bit is the runtime's own voucher, so it goes the moment the
   * voucher stops being true: the tab closed, the session that opened it no
   * longer holds it, or a document committed and the precheck can judge it.
   */
  const sessionTabBlank = async (tabId: number): Promise<boolean> => {
    if (!sessionOwnedTabs.has(tabId)) {
      return false;
    }

    const tab = await tabProgressOf(tabId);

    if (tab === undefined || groups.sessionForTab(tabId) === undefined) {
      sessionOwnedTabs.delete(tabId);

      return false;
    }

    // A readable url is authoritative and needs no attach: a blank page keeps the voucher, a real one ends it.
    if (tab.url !== undefined && tab.url !== '') {
      if (tab.url === 'about:blank') {
        return true;
      }

      sessionOwnedTabs.delete(tabId);

      return false;
    }

    // `tabs.Tab` withholds the url of a `chrome://` page, so a tab that committed one would keep the voucher
    // Alive and repeat a failing attach; the debugger's own frame URL is not withheld.
    const committed = await frameUrlOf(tabId);

    if (committed === undefined || committed === '' || committed === 'about:blank') {
      return true;
    }

    sessionOwnedTabs.delete(tabId);

    return false;
  };

  const reachable = async (tabId: number): Promise<EvalTabResult | undefined> => {
    // A session's own tab starts blank, and the precheck exists to protect the user's browser-internal pages.
    // The precheck cannot judge a tab with no readable url, so the attach reports what it cannot reach instead.
    // That voucher ends with the tab's first document: afterwards it is an ordinary tab the precheck judges.
    if (await sessionTabBlank(tabId)) {
      return undefined;
    }

    const reach = await getInspectableTab({ tabId, tabsApi });

    if (reach.ok) {
      return undefined;
    }

    // A tab the browser opened for a page is `about:blank` until its document commits; that is a page still loading, not a tab out of reach.
    if ((await committedTabUrl(tabId)) !== undefined) {
      return undefined;
    }

    await disposeTab(tabId);
    return { error: reach.error, ok: false };
  };

  /**
   * Asks the tab's target to refuse downloads, the deprecated page-level spelling
   * of the browser method. `chrome.debugger` refuses it — it is classified as a
   * browser-level command, which a tab attachment may not send — so this is
   * defence in depth for a target that does honour it; `armDownloadGuard` is the
   * guard that always runs.
   */
  const setDownloadBehavior = async (
    session: BrowserToolSession,
    behavior: 'default' | 'deny'
  ): Promise<void> => {
    try {
      await session.send('Page.setDownloadBehavior', { behavior, eventsEnabled: true });
    } catch {
      // A target that rejects the deprecated method keeps the browser default.
    }
  };

  /**
   * The guard one guarded call runs: always returns a `DownloadGuard` for the
   * supplied API and does not read the optional permission itself. The caller
   * chooses the download tier and only arms the guard when the permission and
   * a guard tab are present.
   */
  const armGuard = (
    api: BrowserDownloadsApi,
    attribution: DownloadAttribution,
    options: {
      readonly exempt?: (item: BrowserDownloadItem) => boolean;
      readonly exemptUrl?: (url: string, tabId: number) => boolean;
    } = {}
  ): DownloadGuard => {
    const attempt = `attempt-${String((attempts += 1))}`;

    return armDownloadGuard(api, attribution, {
      attempt,
      ...(options.exempt === undefined ? {} : { exempt: options.exempt }),
      ...(options.exemptUrl === undefined ? {} : { exemptUrl: options.exemptUrl }),
      ledger,
      linger: {
        armed: ({ end, since }) => {
          const session = attribution.step?.session ?? '';

          // A call whose session lost the tab must not arm a guard after the change.
          if (
            session !== '' &&
            (closedSessions.has(session) || !groups.isTabAllowed(session, attribution.tab.tabId))
          ) {
            end();
            return;
          }

          // One linger per tab: the previous one was ended when this call began. The watch is what a later call of
          // This same session searches with, so a file that lands after the window is still stopped and reported.
          lingers.set(attribution.tab.tabId, end);
          openWatches.set(attribution.tab.tabId, {
            attempt,
            session,
            since,
            step: attribution.step,
            tabId: attribution.tab.tabId,
          });
        },
        ended: () => {
          lingers.delete(attribution.tab.tabId);
        },
      },
      timings: currentTimings(),
    });
  };

  /** Whether the tab now sits on the page a navigate asked for; a download never loads it. */
  const navigationLanded = (tabId: number, destination: string) => async (): Promise<boolean> => {
    const tab = await tabsApi.get?.(tabId);

    return pageOf(tab?.url) === pageOf(destination);
  };

  const ensureFrameAutoAttach = async (
    session: BrowserToolSession,
    tabId: number
  ): Promise<void> => {
    if (autoAttachedTabs.has(tabId)) {
      return;
    }

    const tabSession = sessions.get(tabId);

    const enabled = await enableAgentFrameAutoAttach(session);

    // The tab session may have been disposed while auto-attach was in flight: do not leave a stale entry behind.
    // A refused attempt is made again by the next call.
    if (enabled && tabSession !== undefined && sessions.get(tabId) === tabSession) {
      autoAttachedTabs.add(tabId);
    }
  };

  const withheldOriginsFor = async (
    readFrames: () => Promise<AgentFrameInventory>,
    authorized: readonly BrowserGrant[],
    fallbackReadFrames?: () => Promise<AgentFrameInventory>
  ): Promise<readonly string[] | undefined> => {
    const readable = authorized.filter(grant => grant.class === 'read').map(grant => grant.origin);
    const fresh = await readFrames();

    if (fresh.complete) {
      return withheldFramesOf(fresh.frames, readable).map(frame => frame.origin);
    }

    // A failed read cannot prove there are no withheld frames: keep the call's earlier complete inventory when it has one.
    if (fallbackReadFrames !== undefined) {
      const fallback = await fallbackReadFrames();

      if (fallback.complete) {
        return withheldFramesOf(fallback.frames, readable).map(frame => frame.origin);
      }
    }

    return undefined;
  };

  /**
   * The frames a dialog answer is judged by. The page cannot report them while
   * its dialog is open, but the session recorded the frame that opened the
   * dialog and the security origin the browser computed for that frame — an
   * `about:blank` child of a cross-origin frame inherits that frame's origin,
   * not the tab's. That origin is what the answer acts in. When the event named
   * no frame or its origin was never reported, the dialog is attributed to no
   * frame at all (`opaque:null`), which fails closed.
   */
  const dialogFrameInventory = async (
    tabId: number,
    dialog: BrowserToolDialog
  ): Promise<AgentFrameInventory> => {
    const tab = await tabsApi.get?.(tabId);
    const url = dialog.url ?? tab?.url ?? '';

    return {
      childSessions: new Map(),
      complete: false,
      frames: [{ id: 'main', origin: dialogOriginOf(dialog), url }],
    };
  };

  /** The refusal every sensitive step shares: the items to approve, and what the call already did. */
  const needsPermissionOutcome = (
    items: readonly BrowserPermissionItem[],
    answer: {
      readonly afterAction?: boolean;
      /** The model-visible text, when the refusal has to name a step or a file. */
      readonly error?: string;
      readonly keptFiles?: readonly string[];
      /** The step whose repeat needs the approval, when a later call is the one asking. */
      readonly step?: { readonly argumentsHash: string; readonly tool: string };
      readonly stepToken?: string;
    } = {}
  ): BrowserToolRunOutcome => {
    const { afterAction, error, keptFiles = [], step, stepToken } = answer;

    return {
      items,
      kind: 'needs_permission',
      // A file the guard could not delete is named: the refusal must not read as "nothing was written".
      result: {
        error:
          error ??
          (keptFiles.length === 0
            ? NEEDS_PERMISSION_ERROR
            : `The browser action needs permission for this origin. The browser had already saved ${keptFiles.join(', ')} in the downloads folder before the download could be stopped.`),
        ok: false,
      },
      ...(step === undefined ? {} : { step }),
      ...(stepToken === undefined ? {} : { stepToken }),
      ...(afterAction === true ? { afterAction: true } : {}),
    };
  };

  /**
   * The one download a refusal's token buys. `page` is the file's page, which a repeat that regenerates its link still
   * matches; `exact` is the url alone, for a refusal whose step's own file this call's requests never named.
   */
  const needOfUrl = (tabId: number, url: string, scope: 'exact' | 'page'): StepTokenNeed =>
    scope === 'page' ? { kind: 'page', tabId, url } : { kind: 'exact', tabId, url };

  /** What a need arms on the hold: the file's page, or its exact url when the step's own file is unknown. */
  const targetOfNeed = (need: StepTokenNeed): DownloadTarget =>
    need.kind === 'page' ? targetOf(need.url) : { kind: 'exact', url: need.url };

  /**
   * The refusal for a download the hold decided during this call: the step the
   * model repeats, and the one file its token then buys. The text says what
   * became of the file, so a browser that may have saved it is never reported
   * as "nothing was written".
   */
  const downloadRefusal = (
    file: DownloadReport,
    context: {
      readonly keptFiles: readonly string[];
      readonly origin: string;
      /** The files the same call stopped besides this one: one click can start several, and each needs its own. */
      readonly alsoStopped?: readonly DownloadReport[];
      /** What this approval may cover: the file's page, or its exact url when the step's own file is unknown. */
      readonly scope?: 'exact' | 'page';
      /** The file was announced where nothing could hold it: the text names the permission that would. */
      readonly unguarded?: boolean;
    }
  ): BrowserToolRunOutcome => {
    const { step } = file;
    const { keptFiles, origin } = context;
    const also = context.alsoStopped ?? [];
    const alsoText =
      also.length === 0 ? '' : ` ${alsoStoppedDownloadsText(also.map(one => one.filename))}`;

    if (context.unguarded === true) {
      return needsPermissionOutcome(
        [{ class: 'sensitive', origin, reason: SENSITIVE_REASON.download }],
        {
          afterAction: true,
          error: `${file.filename}: ${DOWNLOAD_PERMISSION_MISSING_ERROR}${alsoText}`,
          keptFiles,
        }
      );
    }

    const reason = SENSITIVE_REASON.download;
    const stepToken =
      step === undefined
        ? undefined
        : issueDownloadToken(
            {
              // The step's own element, when the gate classified one: the token binds the step that started this
              // File, so the retry is the same approval the gate already answered.
              element: step.element,
              origin: step.boundOrigin ?? step.origin,
              tabId: step.tabId,
            },
            step,
            file.url === undefined
              ? undefined
              : needOfUrl(file.tabId, file.url, context.scope ?? 'page')
          );

    // The tab this step opened, for the one repeat its token buys: sending `browser_tabs new` again would open
    // A second tab and download the file twice instead of receiving the one the human approved.
    if (step !== undefined) {
      rememberStepTab(step);
    }

    return needsPermissionOutcome([{ class: 'sensitive', origin, reason }], {
      afterAction: true,
      error: `${
        file.kept
          ? `${file.filename} may have been saved: the browser had written it before the download could be stopped. Downloading a file needs your approval.`
          : `The download of ${file.filename} was stopped before it was saved: downloading a file needs your approval. Repeat that ${step?.noun ?? 'step'} after the download is approved to receive the file.`
      }${alsoText}`,
      keptFiles,
      ...(step === undefined
        ? {}
        : {
            step: {
              argumentsHash: step.wireArgumentHash ?? step.argumentHash,
              tool: step.toolName,
            },
          }),
      ...(stepToken === undefined ? {} : { stepToken }),
    });
  };

  /**
   * The refusal that carries a download an already answered call's linger
   * stopped. Its step token binds the step that started the file — that is the
   * call the model has to repeat — and the text says so, because this call is
   * only the one that happened to be next.
   */
  const lateDownloadRefusal = (
    files: readonly DownloadReport[]
  ): BrowserToolRunOutcome | undefined => {
    if (files.length === 0) {
      return undefined;
    }

    const started = files.findLast(file => file.step !== undefined);
    const step = started?.step;

    // A `browser_tabs new` step opened its tab before the file landed: the approved repeat navigates that tab.
    if (step !== undefined) {
      rememberStepTab(step);
    }

    const origin = step?.origin ?? '';
    // The repeat keeps the one file this report is about: the tab the download belongs to and the url it was named
    // By. Without it the repeat would run with no guard and every file it starts would be kept and never reported.
    const need: StepTokenNeed | undefined =
      started?.url === undefined
        ? undefined
        : needOfUrl(started.tabId, started.url, files.length === 1 ? 'page' : 'exact');
    const stepToken =
      step === undefined
        ? undefined
        : issueDownloadToken(
            {
              // The step's own element, when the gate classified one: the retry carries the same binding, so the
              // Approval it holds buys the file this report names.
              element: step.element,
              origin: step.boundOrigin ?? step.origin,
              tabId: step.tabId,
            },
            step,
            need
          );

    return needsPermissionOutcome(
      [{ class: 'sensitive', origin, reason: SENSITIVE_REASON.download }],
      {
        afterAction: true,
        error: lateDownloadError(files),
        // The carrying call did not start the file: the CLI has to bind the token to the step that did.
        ...(step === undefined
          ? {}
          : {
              step: {
                argumentsHash: step.wireArgumentHash ?? step.argumentHash,
                tool: step.toolName,
              },
            }),
        ...(stepToken === undefined ? {} : { stepToken }),
      }
    );
  };

  /**
   * The refusal for downloads a still-armed response interceptor failed between calls. No step token is offered:
   * without the optional permission the file cannot be approved, so the text asks for the grant instead.
   */
  const lateInterceptedRefusal = (session: string): BrowserToolRunOutcome | undefined => {
    const files = lateInterceptedDownloads.get(session);

    if (files === undefined || files.length === 0) {
      return undefined;
    }

    lateInterceptedDownloads.delete(session);
    persistInterceptState();

    const origins = [
      ...new Set(
        files.map(file => toBrowserOrigin(file.url) ?? '').filter(origin => origin !== '')
      ),
    ];
    const items: readonly BrowserPermissionItem[] =
      origins.length === 0
        ? [{ class: 'sensitive', origin: '', reason: SENSITIVE_REASON.download }]
        : origins.map(origin => ({
            class: 'sensitive',
            origin,
            reason: SENSITIVE_REASON.download,
          }));

    return needsPermissionOutcome(items, {
      afterAction: true,
      error: downloadsStoppedWithoutPermissionError(files.map(file => file.filename)),
      keptFiles: [],
    });
  };

  const liveSessionOwner = (tabId: number): TabSessionOwner | undefined => {
    const sessionHandle = groups.sessionForTab(tabId);

    if (sessionHandle === undefined) {
      return undefined;
    }

    const title = groups
      .listSessions()
      .find(session => session.sessionHandle === sessionHandle)
      ?.title.trim();

    // A blank title names nobody: the card falls back to its generic session name.
    return { sessionHandle, ...(title === undefined || title === '' ? {} : { title }) };
  };

  const claimTab = async ({ caller, from, tabId }: BrowserTabClaimInput): Promise<boolean> => {
    // A restarted worker learns which tabs belong to a session from the stored groups.
    await restoreSessions();

    if (from?.kind !== 'panel') {
      const lease = await leases.acquire(tabId, caller, {
        currentOwner: () => liveSessionOwner(tabId),
      });

      return lease.kind === 'granted';
    }

    // An agent's tab is never freed for someone else without a confirmation: a panel that hands one over holds it
    // Already, which is what its own confirmed take-over left behind.
    if (liveSessionOwner(tabId) !== undefined) {
      const held = await leases.acquire(tabId, from, {
        currentOwner: () => liveSessionOwner(tabId),
        signal: AbortSignal.timeout(AGENT_TAB_WAIT_MS),
      });

      if (held.kind !== 'granted') {
        return false;
      }
    }

    // The handover runs before the acquire, in one message.
    leases.release(tabId, from);
    const lease = await leases.acquire(tabId, caller);

    return lease.kind === 'granted';
  };

  const runTool = async ({
    agent,
    arguments: toolArguments,
    caller,
    options,
    safeMode,
    step: stepInput,
    tabId,
    takeOver,
    title,
    toolName: requestedToolName,
  }: BrowserToolRunInput): Promise<BrowserToolRunOutcome> => {
    // The dispatch accepts the panel's `kilo_` spelling too. Every check below reads one name, so an alias cannot
    // Skip the gate or a download guard; only the texts a caller reads keep the name it used.
    const toolName = toUpstreamToolName(requestedToolName);
    const callerSession = caller.kind === 'agent' ? caller.sessionHandle : undefined;
    // The incarnation this call observes: its arms and deferred cleanup belong to it alone, across a close or reopen.
    const callerIncarnation = callerSession === undefined ? 0 : sessionIncarnation(callerSession);
    // The closure of this call's session is latched when its abort fires, so eviction from the bounded closed set
    // Or a reopened handle cannot make a closed call look live again. A session already closed before this call began
    // Is latched from the start.
    let sessionClosedLatched = callerSession !== undefined && closedSessions.has(callerSession);
    const { promise: takenAway, resolve: markTaken } = Promise.withResolvers<void>();
    let taken = false;
    const callerHook = (): void => {
      taken = true;
      markTaken();
    };
    const accessRevokedTabs = new Set<number>();
    const accessAbort = new AbortController();
    const sessionClosed = (): boolean => sessionClosedLatched;
    const closedOutcome = (): BrowserToolRunOutcome => ({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    const outsideGroupOutcome = (): BrowserToolRunOutcome => ({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });
    // Closing the session aborts this call just like a panel taking its tab. Registered before any await so a close
    // During hydration, preflight or the tab probe still stops this call even if the handle later reopens.
    const unregisterSessionAbort =
      callerSession === undefined
        ? undefined
        : registerSessionCallAbort(callerSession, () => {
            sessionClosedLatched = true;
            callerHook();
          });
    const unregisterTabCallAbort =
      callerSession === undefined
        ? undefined
        : registerTabCallAbort(callerSession, tabId, () => {
            accessRevokedTabs.add(tabId);
            accessAbort.abort();
          });
    const accessAllowed = (targetTabId: number): boolean =>
      caller.kind !== 'agent' ||
      (!accessRevokedTabs.has(targetTabId) &&
        groups.isTabAllowed(caller.sessionHandle, targetTabId));
    const finishEarly = (outcome: BrowserToolRunOutcome): BrowserToolRunOutcome => {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      return outcome;
    };

    // A safe-mode caller has only the read-only tools, so its modal state says the dialog is the user's to answer.
    const dialogReading = (
      dialog: BrowserToolDialog,
      context: BrowserAgentCallContext | undefined
    ) => ({
      answerable: safeMode !== true,
      messageReadable: dialogMessageReadable(dialog, context),
    });

    try {
      if (responseInterceptPersistence !== undefined) {
        await interceptHydration.promise;
      }

      // A restarted worker learns which tabs belong to a session from the stored groups: without them a panel or
      // Workflow call would take an agent's tab without asking. An agent call's bridge already restored them.
      if (caller.kind !== 'agent') {
        await restoreSessions();
      }

      if (sessionClosed()) {
        return finishEarly(closedOutcome());
      }

      // An agent reaches only its own session's tabs; the group is the boundary (D9).
      // A session with nothing shared yet is refused too: no group means no reach.
      if (!accessAllowed(tabId)) {
        return finishEarly(outsideGroupOutcome());
      }

      // A tool the platform cannot express is answered before any lease, grant or permission: nothing could run it.
      const unavailable = sessionFor(tabId).getToolUnavailableError(requestedToolName);

      if (unavailable !== undefined) {
        return finishEarly({ kind: 'unsupported', result: { error: unavailable, ok: false } });
      }

      // Without the permission and without a debugger nothing can stop a file this call starts, so it does not run.
      if (
        caller.kind === 'agent' &&
        debuggerApi === undefined &&
        downloadsApi?.() === undefined &&
        canStartDownload(toolName, parseToolArguments(toolArguments))
      ) {
        return finishEarly({
          kind: 'result',
          result: { error: DOWNLOAD_PERMISSION_REQUIRED_ERROR, ok: false },
        });
      }

      const lease = await leases.acquire(tabId, caller, {
        currentOwner: () => liveSessionOwner(tabId),
        ...(takeOver === undefined ? {} : { takeOver }),
        ...(title === undefined ? {} : { title }),
        signal: accessAbort.signal,
      });

      if (sessionClosed()) {
        if (
          lease.kind === 'granted' &&
          (callerSession === undefined ||
            closedSessions.has(callerSession) ||
            sessionIncarnation(callerSession) === callerIncarnation)
        ) {
          leases.release(tabId, caller);
        }

        return finishEarly(closedOutcome());
      }

      if (!accessAllowed(tabId)) {
        if (lease.kind === 'granted') {
          leases.release(tabId, caller);
        }

        return finishEarly(outsideGroupOutcome());
      }

      if (lease.kind === 'needs_take_over') {
        return finishEarly({ kind: 'needs_take_over', owner: lease.owner });
      }

      if (lease.kind === 'busy') {
        return finishEarly({ kind: 'result', result: { error: TAB_BUSY_ERROR, ok: false } });
      }

      if (lease.kind === 'taken') {
        return finishEarly({ kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } });
      }

      // Only a confirmed take-over ends the agent's in-flight call; a holder re-entering its own lease ends nothing.
      if (lease.takeover !== undefined) {
        inFlight.get(tabId)?.();
      }
    } catch (error) {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      throw error;
    }

    // A call still queued behind another one has no hook a take-over could fire, so the lease itself says whether an
    // Agent's tab went to someone else while the call waited.
    const lostTab = (): boolean => {
      if (taken || sessionClosed()) {
        return true;
      }

      if (caller.kind !== 'agent') {
        return false;
      }

      const holder = leases.holder(tabId)?.key;

      // A panel that took the tab can have released it again, which leaves no holder: this call's lease is gone either
      // Way. A tab that left the session's group has no holder too, and the caller answers for that itself.
      return holder === undefined ? accessAllowed(tabId) : holder !== browserCallerKey(caller);
    };

    return runExclusive<BrowserToolRunOutcome>(tabId, async () => {
      if (lostTab()) {
        return finishEarly(closedOutcome());
      }

      if (!accessAllowed(tabId)) {
        leases.release(tabId, caller);
        return finishEarly(outsideGroupOutcome());
      }

      // A non-agent caller owns the tab now, and an agent call with the optional permission runs under an item guard:
      // Either way a leftover response interceptor must not keep failing that caller's own approved downloads.
      // Serialized with any in-flight agent call that may still be arming the interceptor for this tab.
      if (caller.kind !== 'agent') {
        await disarmTabInterceptor(tabId);
      } else if (downloadsApi?.() !== undefined) {
        // The optional permission is extension-wide: release stale interceptors on every tab, not only this one.
        await disarmAllTabInterceptors();
      }

      if (lostTab()) {
        return finishEarly(closedOutcome());
      }

      if (!accessAllowed(tabId)) {
        leases.release(tabId, caller);
        return finishEarly(outsideGroupOutcome());
      }

      // A download an earlier call left for this session — stopped, kept, or only announced — has no result of its
      // Own to be reported on: this call reports it before it runs, whatever tool it is, and its token binds the step
      // That started the file. The search here stops a file whose own guard never saw it, so nothing lands silently.
      // A panel call has no session to report to, so it never consumes a model's report.
      if (caller.kind === 'agent') {
        const interceptedOwed = lateInterceptedRefusal(caller.sessionHandle);

        if (interceptedOwed !== undefined) {
          return finishEarly(interceptedOwed);
        }

        const owed = lateDownloadRefusal(await collectDownloadReports(caller.sessionHandle));

        if (lostTab()) {
          return finishEarly(closedOutcome());
        }

        if (!accessAllowed(tabId)) {
          leases.release(tabId, caller);
          return finishEarly(outsideGroupOutcome());
        }

        if (owed !== undefined) {
          return finishEarly(owed);
        }
      }

      const unreachable = await reachable(tabId);

      if (lostTab()) {
        return finishEarly(closedOutcome());
      }

      if (unreachable !== undefined) {
        return finishEarly({ kind: 'result', result: unreachable });
      }

      if (!accessAllowed(tabId)) {
        leases.release(tabId, caller);
        return finishEarly(outsideGroupOutcome());
      }

      // The tab this call ends up driving: the caller's, or the one its step opened. Read by the cleanup below.
      let drivenTabId = tabId;
      // The in-flight hook and the exclusive-chain gate this call installed on the driven tab, so the cleanup can
      // Remove exactly its own and let the next call on that tab in only once its guard has settled.
      let drivenHook: (() => void) | null = null;
      let drivenHeldBefore = false;
      /** Whether the tool itself has started: a throw before that leaves a tab this call opened unused. */
      let dispatched = false;
      /** The tab this call opened for its step, if any, so a refusal after the open can close it again. */
      let stepOpenedTab: number | null = null;
      /**
       * The file the browser announced during this call, if it announced one: the item the settle waits for.
       * Written by the sign watch below and read through {@link signedDownload}: the outer flow sees no
       * assignment of its own, and would otherwise narrow the value to `null`.
       */
      let signedFile: { readonly filename: string; readonly url: string | undefined } | null = null;
      const signedDownload = (): {
        readonly filename: string;
        readonly url: string | undefined;
      } | null => signedFile;
      /** A load the browser answered as a file, when this call's step was a navigation. */
      let navigatedToFile = false;
      /** How the hold's settle ended, when the hold decided this call's downloads. */
      let settleState: DownloadSettle | null = null;
      const drivenChain = Promise.withResolvers<void>();

      inFlight.set(tabId, callerHook);
      activeCallSessions.set(tabId, { hook: callerHook, session: callerSession });

      // A taken call stops issuing commands instead of interleaving them with the panel's.
      // The guard is read before every command this call sends.
      const tabSession = sessionFor(tabId).bindCaller(browserCallerKey(caller), {
        cancelled: () => taken,
      });
      const session = tabSession;

      // The grant check and the tool's own frame reads share one inventory; screenshots mask and the withheld report reads fresh trees.
      const readFrames = createAgentFrameReader(session);

      /** The tab interceptor this call armed, so an exception before its settle still drops this call's ledger. */
      const activeResponseInterceptor: ActiveResponseInterceptor = {
        current: undefined,
      };

      try {
        const agentContext = caller.kind === 'agent' ? (agent ?? { authorized: [] }) : undefined;
        // An open dialog blocks the page: until it is answered, no tool but its answer can run on this tab.
        const openDialog = session.pendingDialog();
        const dialogRefusal = (dialog: BrowserToolDialog): BrowserToolRunOutcome => ({
          kind: 'result',
          result: {
            error: dialogRefusalText(
              dialog,
              requestedToolName,
              dialogReading(dialog, agentContext)
            ),
            ok: false,
          },
        });

        if (openDialog !== undefined && !isHandleDialogTool(toolName)) {
          return dialogRefusal(openDialog);
        }

        const argsRecord = parseToolArguments(toolArguments);
        // Every step token is bound to the calling session, the tab, the tool and the exact arguments.
        const sessionKey = caller.kind === 'agent' ? caller.sessionHandle : '';
        // The call the model made: a transport may run an equivalent one for it (`browser_tabs new` becomes a
        // Navigate on the tab it opened), and the token must still bind the call the model has to repeat.
        const stepArgumentsRecord =
          stepInput === undefined ? argsRecord : parseToolArguments(stepInput.arguments);
        const stepToolName =
          stepInput === undefined ? toolName : toUpstreamToolName(stepInput.toolName);
        const stepHash = hashStepTokenArguments(stepArgumentsRecord);
        // The wire correlation hash stays CLI-compatible; tokens bind the SHA-256 digest above.
        const wireStepHash = hashBrowserToolArguments(stepArgumentsRecord);
        const issueSensitiveToken = (
          sensitive: BrowserSensitiveStep,
          /** The tab the step ran on: a `browser_tabs new` step runs on the tab it opened. */
          tokenTabId: number = tabId
        ): string =>
          tokens.issue({
            argumentHash: stepHash,
            element: sensitive.element,
            origin: sensitive.origin,
            reason: sensitive.reason,
            session: sessionKey,
            tabId: tokenTabId,
            toolName: stepToolName,
          });

        /**
         * The refusal for an approved call the browser named no item for: Chrome's multiple-downloads limiter refuses
         * the file a repeat already bought, and a plain success would hide it, while a spent approval would ask a
         * human again for a file the browser swallowed. The approval stays unspent and the same step token is issued
         * again, so the repeat needs no second decision once the site is allowed.
         */
        const browserBlockedRefusal = ({
          need,
          origin,
          step,
          tokenTabId,
        }: {
          readonly need: StepTokenNeed | undefined;
          readonly origin: string;
          readonly step: DownloadStep | undefined;
          readonly tokenTabId: number;
        }): BrowserToolRunOutcome => {
          // A download approval issued for a call the gate classified on an element binds that same element and the
          // Origin the gate bound it under, so the Retry carries the binding the gate recomputes for it.
          // The preflight here is still the full union, so its ok branch is what those are read through.
          const element = preflight?.ok === true ? preflight.sensitiveToken?.element : undefined;
          const boundOrigin =
            preflight?.ok === true ? (preflight.sensitiveToken?.origin ?? origin) : origin;
          const token = issueDownloadToken(
            { element, origin: boundOrigin, tabId: tokenTabId },
            { argumentHash: stepHash, session: sessionKey, toolName: stepToolName },
            need
          );

          return needsPermissionOutcome(
            [{ class: 'sensitive', origin, reason: SENSITIVE_REASON.download }],
            {
              afterAction: true,
              error: DOWNLOAD_BLOCKED_BY_BROWSER_ERROR,
              ...(step === undefined
                ? {}
                : {
                    step: {
                      argumentsHash: step.wireArgumentHash ?? step.argumentHash,
                      tool: step.toolName,
                    },
                  }),
              stepToken: token,
            }
          );
        };

        if (agentContext !== undefined) {
          // Only downloads this call starts may be reported: events left by an earlier call are stale.
          const stale = takeStartedDownloads(session);

          if (downloadHold !== undefined && downloadsApi?.() !== undefined) {
            // An announcement names the file before its item exists, and it is the only tab-exact attribution
            // A download has: the hold claims it, and reports a file none of them claimed as possibly saved.
            // Without the permission the hold's event does not exist, so nothing would ever claim it.
            for (const download of stale) {
              announceToHold(download, tabId);
            }
          } else if (downloadsApi?.() === undefined) {
            // Nothing can hold the item and no permission could cancel it, so this announcement is the last thing
            // Anything sees of the file: it is queued as possibly saved, never silently kept.
            for (const download of stale) {
              noteUnguardedDownload(sessionKey, { ...download, tabId });
            }
          }
          // With the permission granted, the item stream is the record of what became of each file: a stale
          // Announcement is the earlier call's, and its own ledger entry already names it.

          // The page cannot answer the auto-attach while its dialog is open; the next call after the answer turns it on.
          if (openDialog === undefined) {
            await ensureFrameAutoAttach(session, tabId);
          }
        }

        if (taken) {
          return closedOutcome();
        }

        if (!accessAllowed(tabId)) {
          return outsideGroupOutcome();
        }

        const preflight =
          agentContext === undefined
            ? undefined
            : await preflightAgentCall({
                args: argsRecord,
                authorized: agentContext.authorized,
                consumeStepToken: (token, binding) => tokens.take(token, [binding]),
                // The page cannot report its frames while a dialog blocks it, so the answer is judged against the frame that opened the dialog: its handler resumes there.
                ...(openDialog === undefined
                  ? { readFrames }
                  : {
                      readActionFrames: () => dialogFrameInventory(tabId, openDialog),
                      readFrames: () => dialogFrameInventory(tabId, openDialog),
                    }),
                readWebMcpTools: session.discoverWebMcpTools,
                session,
                sessionHandle: sessionKey,
                stepTokens: agentContext.sensitive ?? [],
                tabId,
                toolName,
              });

        if (taken) {
          return closedOutcome();
        }

        if (!accessAllowed(tabId)) {
          return outsideGroupOutcome();
        }

        const openedDuringPreflight = session.pendingDialog();

        // A dialog that opened while the preflight read the page blocked those reads.
        // The call is refused for the dialog, not for whatever the reads could not see.
        if (openedDuringPreflight !== undefined && !isHandleDialogTool(toolName)) {
          return dialogRefusal(openedDuringPreflight);
        }

        if (preflight !== undefined && !preflight.ok) {
          if (preflight.failure.kind === 'blocked') {
            return { kind: 'result', result: { error: preflight.failure.error, ok: false } };
          }

          if (preflight.failure.kind === 'origin_changed') {
            return {
              from: preflight.failure.from,
              kind: 'origin_changed',
              result: { error: ORIGIN_CHANGED_ERROR, ok: false },
              to: preflight.failure.to,
            };
          }

          return needsPermissionOutcome(preflight.failure.items, {
            // This call is the step: the same shape everywhere, so the CLI has one rule.
            step: { argumentsHash: wireStepHash, tool: stepToolName },
            ...(preflight.sensitive === undefined
              ? {}
              : { stepToken: issueSensitiveToken(preflight.sensitive) }),
          });
        }

        const stepUrl = argumentText(stepArgumentsRecord['url']);
        const stepOpensTab =
          stepToolName === 'browser_tabs' &&
          stepArgumentsRecord['action'] === 'new' &&
          stepUrl !== undefined;
        // A `browser_tabs new` step ran on the tab it opened, so its token binds that tab. The repeat may arrive on
        // That tab or on the one the CLI held before, and both are the same approval.
        const rememberedTab = stepOpensTab
          ? peekStepTab({ argumentHash: stepHash, session: sessionKey, toolName: stepToolName })
          : undefined;
        // A remembered tab the browser no longer has is gone: the step cannot run, and asking must not console the
        // Approval by burning its token, so the call is refused before anything is consumed.
        const stepTab =
          rememberedTab === undefined ? undefined : await liveTabOrUndefined(rememberedTab);

        if (stepOpensTab && stepTab === undefined && rememberedTab !== undefined) {
          return {
            kind: 'result',
            result: { error: DOWNLOAD_STEP_TAB_GONE_ERROR, ok: false },
          };
        }

        // The liveness read above awaited: a take-over or group change of the caller tab in that window must not
        // Spend a token on a call that is already over.
        if (taken) {
          return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
        }

        if (!accessAllowed(tabId)) {
          return outsideGroupOutcome();
        }

        const presentedTokens = agentContext?.sensitive ?? [];

        if (stepOpensTab && stepTab === undefined && presentedTokens.length > 0) {
          return {
            kind: 'result',
            result: { error: DOWNLOAD_STEP_TAB_GONE_ERROR, ok: false },
          };
        }

        // The tab this approval would drive may be held by a panel: the approval must not be spent on a call that
        // Cannot run, so the busy refusal comes before the token is consumed or the step tab is taken.
        if (stepOpensTab && stepTab !== undefined && presentedTokens.length > 0) {
          const held = leases.holder(stepTab);

          if (held !== undefined && held.key !== browserCallerKey(caller)) {
            return { kind: 'result', result: { error: TAB_BUSY_ERROR, ok: false } };
          }
        }

        // A download approval is post-action, so the gate cannot classify it on retry. A call redeems one approval per
        // Token it presents, and only an approval that names a file exempts that file from the guard.
        const gateApproval = preflight?.ok === true ? preflight.sensitiveToken : undefined;
        const redeemedFromGate = (): RedeemedApproval => {
          if (gateApproval === undefined) {
            return { kind: 'none' };
          }

          if (gateApproval.need !== undefined) {
            return { kind: 'file', need: gateApproval.need };
          }

          // An approval with no url is still a download's own when it was issued for a download: it exempts the one
          // File its step starts. Any other approval buys the step alone.
          return gateApproval.reason === SENSITIVE_REASON.download
            ? { kind: 'unbounded' }
            : { kind: 'step' };
        };

        let redeemed: RedeemedApproval = redeemedFromGate();

        // The tokens the gate redeemed are burnt, so their take fails here without spending anything else: this loop
        // Redeems the file approval a call carries besides its step approval; a take that names a file wins. The
        // Candidates are the binding the gate recomputed for this call and the one the approval was issued under: a
        // Retry the gate no longer classifies as sensitive carries no element of its own, so only the record matches.
        if (agentContext !== undefined && preflight !== undefined && preflight.ok) {
          const gateBinding: StepTokenBinding = {
            argumentHash: stepHash,
            // The element the gate classified this call on, when it did.
            ...(preflight.sensitiveToken?.element === undefined
              ? {}
              : { element: preflight.sensitiveToken.element }),
            // The origin the gate bound this call's approval under, which is its sensitive element's own frame.
            origin: preflight.sensitiveToken?.origin ?? preflight.origin,
            session: sessionKey,
            tabId: stepTab ?? tabId,
            toolName: stepToolName,
          };
          const candidates: StepTokenBinding[] = [gateBinding];
          const rememberedBinding = peekApprovedBinding(
            {
              argumentHash: stepHash,
              session: sessionKey,
              toolName: stepToolName,
            },
            gateBinding.tabId
          );

          if (rememberedBinding !== undefined) {
            const issued: StepTokenBinding = {
              argumentHash: stepHash,
              ...(rememberedBinding.element === undefined
                ? {}
                : { element: rememberedBinding.element }),
              origin: rememberedBinding.origin,
              session: sessionKey,
              tabId: rememberedBinding.tabId,
              toolName: stepToolName,
            };

            // The record names the tab this call runs on, so it adds the element the gate classified and the origin it
            // Bound: a second candidate exactly when those differ.
            if (
              issued.origin !== gateBinding.origin ||
              (issued.element ?? '') !== (gateBinding.element ?? '')
            ) {
              candidates.push(issued);
            }
          }

          for (const token of presentedTokens) {
            const take = tokens.take(token, candidates);

            // A take that names a file wins. One that names none buys the step alone unless its refusal was a
            // Download's, which is the approval that exempts the one file its step starts.
            if (take.ok && take.need !== undefined) {
              redeemed = { kind: 'file', need: take.need };
              break;
            }

            if (take.ok && redeemed.kind === 'none') {
              redeemed =
                take.reason === SENSITIVE_REASON.download
                  ? { kind: 'unbounded' }
                  : { kind: 'step' };
            }
          }
        }

        // Whether the human approved this call: its step, the one file the approval names, or a download's own file.
        const downloadApproved = redeemed.kind === 'file' || redeemed.kind === 'unbounded';
        // The one file the approval buys, when it names one: that file is exempt, and every other file this call
        // Starts is guarded as usual and reported with its own token.
        const approvedNeed = redeemed.kind === 'file' ? redeemed.need : undefined;
        /** The approval's one file, armed on the hold once this call's step is known. */
        let approvedFile: {
          readonly need: StepTokenNeed;
          readonly session: string;
        } | null = null;

        // The approval buys exactly one file: the one the refused step started, the same tab and url. Any other
        // Download during this call — another url, another tab — is guarded as usual and reported with its own token.
        if (downloadApproved) {
          lastApprovedAt.set(sessionKey, Date.now());

          if (approvedNeed !== undefined) {
            approvedNeeds.set(sessionKey, { itemId: undefined, ...approvedNeed });
            approvedFile = { need: approvedNeed, session: sessionKey };
          }
        }

        // A call that can start a download owns the tab's downloads: an earlier call's linger and window end before
        // It runs, so neither cancels a file this call starts — an approved repeat, or the panel's own click, above
        // All. A read never starts one, so it leaves the earlier guard on duty and consumes no report: a file that
        // Lands while it runs is still stopped and named by this session's next call.
        const downloadCapable =
          canStartDownload(toolName, argsRecord) &&
          (agentContext === undefined ||
            (preflight !== undefined &&
              (preflight.class === 'act' || preflight.class === 'navigate')));

        // Whether this call is one a guard applies to at all: an agent call whose page action can start a download.
        // Every such call runs one guard, chosen once after the tab exists from the live permission and the browser,
        // Because either can change while the call runs (`browser_tabs new` opens its tab before the guard is armed).
        const couldGuard = agentContext !== undefined && downloadCapable && preflight !== undefined;

        // An approved repeat of a `browser_tabs new` download owns the tab that step opened: sending the tool again
        // Would open a second tab and download the file twice, and the kept file would go unreported. The repeat
        // Navigates that tab instead, which is the guarded navigate the approval was for.
        const reusedTab =
          downloadApproved && stepOpensTab
            ? takeStepTab({ argumentHash: stepHash, session: sessionKey, toolName: stepToolName })
            : undefined;

        // The approval is for that tab: without it a fresh `browser_tabs new` would start the file again, so the
        // Call is blocked rather than run against a tab nobody approved.
        if (downloadApproved && stepOpensTab && reusedTab === undefined) {
          return {
            kind: 'result',
            result: { error: DOWNLOAD_STEP_TAB_GONE_ERROR, ok: false },
          };
        }

        // A guarded `browser_tabs new` opens its tab blank, inside the session's group, and navigates it under the
        // Guard: a tab opened at the destination lets the browser start the download before any guard exists, and
        // The file is then kept with no approval. This is the one path that must not reach the tool as written.
        // An approved repeat already owns the tab its step opened: opening a second one would download the file twice.
        // Without the optional `downloads` permission nothing can stop the file, so the step still runs and the
        // Announcement it produces is reported as possibly saved: a blank tab costs less than refusing every call.
        const opensGuardedTab =
          couldGuard && !downloadApproved && toolName === 'browser_tabs' && stepOpensTab;

        // A take-over may have arrived while this call resolved its step: opening a tab for a call that is already
        // Over would leave it behind.
        if (opensGuardedTab && taken) {
          return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
        }

        const openedForStep = opensGuardedTab
          ? await openSessionTab({ sessionHandle: sessionKey })
          : undefined;
        // Whether the session already held the tab it just opened: it cannot have, but the release below depends on
        // A decision made before this call's own acquire.
        const freshTabHeldBefore =
          openedForStep === undefined
            ? false
            : leases.holder(openedForStep.tabId)?.key === browserCallerKey(caller);

        if (opensGuardedTab && openedForStep === undefined) {
          return {
            kind: 'result',
            result: { error: DOWNLOAD_STEP_TAB_GONE_ERROR, ok: false },
          };
        }

        // A take-over that landed while the tab was being opened ends the call here, and the tab it just created is
        // Closed rather than left in the session's group for the next call to inherit.
        stepOpenedTab = openedForStep?.tabId ?? null;

        if (openedForStep !== undefined && taken) {
          await closeOpenedTab(openedForStep.tabId);

          return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
        }

        // The fresh tab is this call's from the moment it exists: its lease is taken now, so no later step waits on
        // A lock for a tab nobody else has seen. A lease that is not granted releases the tab instead of leaving it.
        if (openedForStep !== undefined) {
          const openedLease = await leases.acquire(openedForStep.tabId, caller, {
            signal: accessAbort.signal,
          });

          if (openedLease.kind !== 'granted') {
            await closeOpenedTab(openedForStep.tabId);

            if (taken || sessionClosed()) {
              return closedOutcome();
            }

            return accessAllowed(openedForStep.tabId)
              ? { kind: 'result', result: { error: TAB_BUSY_ERROR, ok: false } }
              : outsideGroupOutcome();
          }

          if (!accessAllowed(openedForStep.tabId)) {
            leases.release(openedForStep.tabId, caller);
            await closeOpenedTab(openedForStep.tabId);
            return outsideGroupOutcome();
          }
        }

        // The tab, session, tool and arguments this call really drives: the caller's, or the tab its step opened.
        const runTabId = reusedTab ?? openedForStep?.tabId ?? tabId;
        // The driven tab's lease is this call's only if it did not already belong to this caller, and only then does
        // The finally release it: a session's own lease outlives the call that happened to run on it.
        const heldBefore =
          runTabId !== tabId &&
          (openedForStep === undefined
            ? leases.holder(runTabId)?.key === browserCallerKey(caller)
            : freshTabHeldBefore);

        drivenHeldBefore = heldBefore;

        // The caller's hook was for the caller's tab: a take-over of that tab must leave this call running. The
        // Driven tab's hook is installed only once this call really owns it (below).
        if (runTabId !== tabId) {
          inFlight.delete(tabId);

          if (activeCallSessions.get(tabId)?.hook === callerHook) {
            activeCallSessions.delete(tabId);
          }
        }

        // A reused step tab may be held by a panel: refuse rather than wait, so the call cannot park for half a
        // Minute with the caller's hook gone. A fresh tab was leased the moment it existed, so this waits on nobody.
        if (runTabId !== tabId && openedForStep === undefined && !heldBefore) {
          const drivenLease = await leases.acquire(runTabId, caller, {
            signal: accessAbort.signal,
          });

          if (drivenLease.kind !== 'granted') {
            if (taken || sessionClosed()) {
              return closedOutcome();
            }

            // An agent never takes a tab over, so a panel's hold is a refusal here, not a prompt.
            return accessAllowed(runTabId)
              ? { kind: 'result', result: { error: TAB_BUSY_ERROR, ok: false } }
              : outsideGroupOutcome();
          }
        }

        // A take-over that landed while a lease was being acquired ends the call here: the driven tab goes back to
        // Whoever had it (or is closed when this call opened it) and the approval is not spent on a cancelled call.
        if (taken) {
          if (runTabId !== tabId && !heldBefore) {
            leases.release(runTabId, caller);
          }

          if (openedForStep !== undefined) {
            await closeOpenedTab(openedForStep.tabId);
          }

          return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
        }

        if (!accessAllowed(runTabId)) {
          if (runTabId !== tabId && !heldBefore) {
            leases.release(runTabId, caller);
          }

          if (openedForStep !== undefined) {
            await closeOpenedTab(openedForStep.tabId);
          }

          return outsideGroupOutcome();
        }

        // The call drives runTabId and now owns it: a take-over of that tab ends this call, and no other call can
        // Fire the hook before this point.
        drivenTabId = runTabId;

        if (runTabId !== tabId) {
          const hook = (): void => {
            taken = true;
            markTaken();
          };

          inFlight.set(runTabId, hook);
          activeCallSessions.set(runTabId, { hook, session: callerSession });
          drivenHook = hook;
        }

        // Hold the driven tab's exclusive chain for the whole call, without awaiting it here: a take-over of that
        // Tab may run its own tool only after this call's guard has settled, so it cannot stop the user's download.
        if (runTabId !== tabId) {
          const previous = chains.get(runTabId) ?? Promise.resolve();
          const afterThisCall = async (): Promise<void> => {
            await previous;
            await drivenChain.promise;
          };

          chains.set(runTabId, afterThisCall());
        }

        const runSession =
          runTabId === tabId
            ? session
            : sessionFor(runTabId).bindCaller(browserCallerKey(caller), {
                cancelled: () => taken,
              });
        const runIsTranslation = reusedTab !== undefined || openedForStep !== undefined;
        const runToolName = runIsTranslation ? 'browser_navigate' : requestedToolName;
        const runArguments = runIsTranslation ? { url: stepUrl ?? '' } : toolArguments;
        /**
         * The origin this call's navigation was approved for, or `undefined` when the call sent none: a
         * `browser_navigate` call, or a `browser_tabs new` the runtime ran as one on the tab it opened or reused. The
         * gate answers the destination's origin for both spellings, so a redirect away from it is judged against the
         * origin the call really asked to open, never against the tab it happened to start on.
         */
        const navigatedOrigin =
          preflight !== undefined &&
          preflight.ok &&
          (runIsTranslation || preflight.class === 'navigate')
            ? preflight.origin
            : undefined;
        /**
         * The navigation result this call answers with, when the tab it drove settled on an origin the call may not open or
         * read. One spelling for every call whose answer is about the navigation it sent, whichever tool carried it.
         */
        const stepNavigationResult = (): Promise<BrowserOriginChanged | undefined> | undefined =>
          agentContext === undefined || navigatedOrigin === undefined
            ? undefined
            : postAgentNavigate(runSession, navigatedOrigin, agentContext.authorized);

        if (downloadCapable) {
          takeOverDownloads(tabId);
        }

        // The one guard this call runs, chosen once here — after the tab exists and before the tool runs — from the
        // Live permission and the browser. A `browser_tabs new` opens its tab first, so reading the permission now
        // Is what makes a revoke or grant during that open land on the guard that actually arms.
        const downloadsPermission = downloadsApi?.();
        const downloadTier: DownloadTier = downloadTierOf({
          canDownload: couldGuard,
          canIntercept: debuggerApi !== undefined,
          hasHold: downloadHold !== undefined,
          hasPermission: downloadsPermission !== undefined,
          // A step approval names no file, so its guard still runs; only an approval whose refusal named no file leaves
          // The legacy guard nothing to single out, exactly as its refusal said.
          legacyGuardCanExempt: redeemed.kind !== 'unbounded',
        });
        // An act call runs guarded: an unapproved one denies downloads outright, and an approved one listens and
        // Stops every download but the file its approval bought, so a second file is neither kept nor silent.
        const guardDownloads = downloadTier === 'legacy';
        // The hold decides every download of the profile; the tab its step runs on has to be known before it runs.
        const holdGuards = downloadTier === 'hold';
        // Without the optional `downloads` permission the response that would become a file can still be failed.
        const interceptGuards = downloadTier === 'intercept';

        // A file is about to start in the tab the step opened: that tab's earlier linger has to end too.
        if (runTabId !== tabId) {
          takeOverDownloads(runTabId);

          for (const download of takeStartedDownloads(runSession)) {
            if (downloadHold !== undefined && downloadsPermission !== undefined) {
              announceToHold(download, runTabId);
            } else if (downloadsPermission === undefined) {
              noteUnguardedDownload(sessionKey, { ...download, tabId: runTabId });
            }
          }

          await ensureFrameAutoAttach(runSession, runTabId);

          if (taken) {
            if (openedForStep !== undefined) {
              await closeOpenedTab(openedForStep.tabId);
            }

            return closedOutcome();
          }
        }

        // Read the optional permission at call time: it can be granted or revoked while this worker lives.
        const guardApi = downloadsApi?.();
        const guardTab = guardDownloads ? await guardTabOf(tabsApi, runTabId) : undefined;
        // The hold attributes a download to a tab by the page it is on, read for the same reason and at the same moment.
        const holdTab = holdGuards ? await guardTabOf(tabsApi, runTabId) : undefined;
        const holdPage = holdTab?.url;

        if (taken) {
          if (openedForStep !== undefined) {
            await closeOpenedTab(openedForStep.tabId);
          }

          return closedOutcome();
        }

        // The tabs this call owns: its own plus any it opens (`browser_tabs new`, a link with a target).
        // The session's other tabs belong to the user or to another call, so a download there is not this call's.
        const callTabs = new Set<number>([runTabId]);
        const noteOwnedTab = (openedTabId: number, openerTabId: number | undefined): void => {
          if (openerTabId !== undefined && callTabs.has(openerTabId)) {
            callTabs.add(openedTabId);
          }
        };
        const noteBrowserOpenedTab = (opened: {
          readonly id?: number;
          readonly openerTabId?: number;
        }): void => {
          if (opened.id === undefined || opened.openerTabId === undefined) {
            return;
          }

          const owned = callTabs.has(opened.openerTabId);

          noteOwnedTab(opened.id, opened.openerTabId);

          if (owned && downloadHold !== undefined && holdGuards && sessionKey !== '') {
            // A tab this call opened is this call's: a download it starts is announced on this tab,
            // And the hold has to know the tab to attribute it.
            registerOpenedDownloadTab({
              fallbackStep: downloadStep,
              openerTabId: opened.openerTabId,
              session: sessionKey,
              tabId: opened.id,
            });
          }
        };

        const guardTabIds = (): readonly number[] => [...callTabs];

        // A navigate names the document it asked for, so a download that starts after the call returns can still be found.
        const destination =
          preflight?.class === 'navigate' || runIsTranslation ? stepUrl : undefined;
        // The requests this call can be charged with: everything the tab starts from here on. Read for every
        // Download-capable call, not only the guarded ones: the document a step asks for is how the hold's and the
        // Guard's reports tell the step's own file from a second one the same gesture started.
        const requestsBefore = new Set(
          runSession.networkRequests().map(request => request.requestId)
        );
        // Whether this call received a response served as an attachment: a download is on its way even before
        // The browser announces the item, and the navigation may already have completed or aborted as one.
        // Only a Document response becomes a download: Chrome ignores Content-Disposition on fetch/XHR/subresources.
        const hasAttachmentResponse = (): boolean =>
          runSession
            .networkRequests()
            .some(
              request =>
                !requestsBefore.has(request.requestId) &&
                request.resourceType === 'Document' &&
                isAttachment(request)
            );
        // The step this call is: what a download it starts is reported against, and what the token then binds.
        // The moment the guard is armed, which its settle window is measured from and a navigate expectation covers.
        const guardArmedAt = Date.now();
        // The hold decides every download of the profile, so it learns the tab and the step of any agent call that
        // Can start one — whatever extra guard the tier picks, and even when the call's own approval covers it.
        // Without that, the file such a call starts is attributed to its tab's older step, or to nothing at all.
        const downloadStep: DownloadStep | undefined =
          agentContext !== undefined && downloadCapable && preflight?.ok
            ? {
                argumentHash: stepHash,
                ...downloadStepText(stepToolName, stepArgumentsRecord),
                element: preflight.sensitiveToken?.element,
                // The refusal names the call's own origin; a file approval binds the origin the gate classified.
                origin: preflight.origin,
                ...(preflight.sensitiveToken?.origin === undefined
                  ? {}
                  : { boundOrigin: preflight.sensitiveToken.origin }),
                session: sessionKey,
                // The tab the step runs on, which for `browser_tabs new` is the tab it opened: the repeat lands there.
                tabId: runTabId,
                toolName: stepToolName,
                wireArgumentHash: wireStepHash,
              }
            : undefined;
        /** The navigation this call sent, when it sent one: its expectation is re-dated at the settle's entry. */
        let navigateExpectation: DownloadHoldNavigation | null = null;

        if (downloadHold !== undefined && downloadStep !== undefined) {
          // The tab's page and step go with the call, before the tool runs: a download it starts is
          // Attributed to this tab by its announcement, and the refusal names the step the model repeats.
          tabDownloadSteps.set(runTabId, downloadStep);
          setDownloadTab({
            page: holdPage ?? '',
            session: sessionKey,
            step: downloadStep,
            tabId: runTabId,
          });

          // A navigation this runtime sends is the one call whose download Chrome reports with no referrer and,
          // On real Chrome, no announcement either: the call's own expectation is then the only tie to the tab.
          // It is registered now so the file is claimed while the tool runs, and extended when the tool returns
          // Below: a slow navigation still produces its file inside its own settle window, never after a fixed span.
          if (
            stepToolName === 'browser_navigate' ||
            stepToolName === 'browser_navigate_back' ||
            stepToolName === 'browser_reload' ||
            (stepToolName === 'browser_tabs' && stepArgumentsRecord['action'] === 'new')
          ) {
            navigateExpectation = {
              attempt: `call-${String(guardArmedAt)}-${String(runTabId)}`,
              session: sessionKey,
              tabId: runTabId,
              until:
                guardArmedAt + currentTimings().holdSettleMs + currentTimings().attributionWaitMs,
              url: destination ?? '',
            };
            downloadHold.navigate(navigateExpectation);
          }
        }

        // The approval the repeat redeemed is the one file the hold lets through, and the item is held while the
        // Tool runs: it has to be armed before the tool starts, whatever step the call is.
        if (downloadHold !== undefined && approvedFile !== null) {
          downloadHold.arm({
            expiresAt: Date.now() + STEP_TOKEN_TTL_MS,
            kind: 'armed',
            session: approvedFile.session,
            step: downloadStep,
            tabId: approvedFile.need.tabId,
            target: targetOfNeed(approvedFile.need),
          });
        }

        const downloadGuard =
          guardTab === undefined || guardApi === undefined
            ? undefined
            : armGuard(
                guardApi,
                {
                  ...(destination === undefined
                    ? {}
                    : {
                        navigation: {
                          destination,
                          landed: navigationLanded(runTabId, destination),
                        },
                      }),
                  ...(downloadStep === undefined ? {} : { step: downloadStep }),
                  tab: guardTab,
                  tabIds: guardTabIds,
                  witness: {
                    attachmentResponse: hasAttachmentResponse,
                    pendingNavigation: () =>
                      runSession
                        .networkRequests()
                        .filter(
                          request =>
                            !requestsBefore.has(request.requestId) &&
                            request.resourceType === 'Document' &&
                            request.status === undefined &&
                            request.finishedAt === undefined &&
                            request.failure === undefined
                        ).length,
                    takeAnnounced: () => runSession.takeDownloads(),
                    watchAnnounced: listener => runSession.watchDownloads(listener),
                  },
                },
                downloadApproved
                  ? {
                      exempt: (item: BrowserDownloadItem) => approvedItem(sessionKey, item),
                      exemptUrl: (url: string, urlTabId: number) =>
                        approvedNeedUrl(sessionKey, url, urlTabId),
                    }
                  : {}
              );

        // Without an item guard nothing can hold or cancel a download: the pause on the tab's own session fails
        // The response that would become a file, and every other response is continued untouched. The download
        // Tier is chosen once from the permission read at call start, so a revoke mid-call does not fall back to
        // Response interception. The Documents the tab already had are not this call's, so the settle reads only
        // What it starts.
        const interceptBefore = new Set(
          interceptGuards ? runSession.networkRequests().map(request => request.requestId) : []
        );
        if (
          agentContext !== undefined &&
          downloadsPermission === undefined &&
          dormantInterceptors.has(runTabId)
        ) {
          const dormantOwner = dormantInterceptors.get(runTabId)?.ownerSession;

          if (dormantOwner === undefined || dormantOwner === sessionKey) {
            // An idle disarm left the tab guarded but unarmed: wake it before this call touches the page.
            await armTabInterceptor(runTabId, dormantOwner ?? sessionKey, {
              active: false,
              incarnation: callerIncarnation,
            });
          }
        }

        if (agentContext === undefined) {
          // A non-agent caller owns the tab's downloads now: release a stale interceptor before its call runs.
          await disarmTabInterceptor(runTabId);
        } else if (downloadsPermission !== undefined) {
          // The permission can be granted between calls, and it is extension-wide: release every stale interceptor.
          await disarmAllTabInterceptors();
        }

        const responseInterceptor =
          interceptGuards && downloadGuard === undefined
            ? await armTabInterceptor(runTabId, sessionKey, {
                incarnation: callerIncarnation,
              })
            : undefined;

        activeResponseInterceptor.current = responseInterceptor;

        // A download no network response carries — a `blob:`, a `data:`, an `<a download>` — is announced and
        // Saved before anything can stop it. Without the optional permission no item can be held or cancelled, so
        // The announcement is the only thing that names the file: it is queued as possibly saved, never silently kept.
        const stopUnguardedWatch =
          downloadTier === 'intercept'
            ? runSession.watchDownloads(download => {
                noteUnguardedDownload(sessionKey, { ...download, tabId: runTabId });
              })
            : undefined;

        // The sign that a download started, which the hold cannot see before its item exists: the browser's own
        // Announcement on this call's tab. It is what makes a signed call wait for its item instead of answering,
        // And what attributes a `no-referrer` item: the hold's own map is filled by the start-of-call drain, which
        // Is empty for the call that actually starts the file, so the announcement has to reach it as it arrives.
        if (
          !taken &&
          !sessionClosed() &&
          agentContext !== undefined &&
          downloadHold !== undefined &&
          downloadsApi?.() !== undefined
        ) {
          // Keep a persistent watch for delayed announcements even after the call settles: the sign watch below
          // Only lives for this call and its settle, and a file can be announced after both have ended.
          ensureTabDownloadWatch(sessionKey, runTabId);
        }

        const stopSignWatch =
          holdGuards && agentContext !== undefined
            ? runSession.watchDownloads(download => {
                signedFile ??= {
                  filename:
                    download.suggestedFilename ??
                    requestedFileName(download.url ?? '') ??
                    'the downloaded file',
                  url: download.url,
                };
                announceToHold(download, runTabId);
              })
            : undefined;

        if (downloadGuard !== undefined || holdGuards) {
          // The guard and the hold report the tabs this call opened, so the listener lives exactly as long as either.
          tabsApi.onCreated?.addListener(noteBrowserOpenedTab);
        }

        if (downloadGuard !== undefined && !downloadApproved) {
          // Denying is what cancels a download before it exists: an approved call must not do that, or its own file
          // Would never start. Its guard cancels the other files through chrome.downloads instead.
          await setDownloadBehavior(runSession, 'deny');
        }

        const callStartedAt = Date.now();

        let result: EvalTabResult | null = null;
        let settlement: GuardSettlement = { kept: [], stopped: 0 };
        let intercepted: InterceptSettlement = { stopped: [] };

        // A Document this call started that the browser has not answered yet: it may still become a file. Hoisted
        // Because both the settle's sign and the blocked answer below need the same reading.
        const hasUnansweredDocument = (): boolean =>
          runSession
            .networkRequests()
            .some(
              request =>
                !requestsBefore.has(request.requestId) &&
                request.resourceType === 'Document' &&
                request.status === undefined &&
                request.finishedAt === undefined &&
                request.failure === undefined
            );

        /**
         * The hold's settle for this call, plus the navigation expectation re-dated to it. Both windows are measured
         * from the tool's answer rather than the call's start, so a slow tool keeps the full budget it needs.
         */
        const settleHoldCall = async (settleSession: string): Promise<DownloadSettle | null> => {
          // The tool answered, so the window a download of this call may land in starts now: a navigation that
          // Took longer than the expectation's first span still produces its file inside the settle it owns.
          const settleEnteredAt = Date.now();

          if (downloadHold !== undefined && navigateExpectation !== null) {
            navigateExpectation = {
              ...navigateExpectation,
              until:
                settleEnteredAt +
                currentTimings().holdSettleMs +
                currentTimings().attributionWaitMs,
            };
            downloadHold.navigate(navigateExpectation);
          }

          // A call with no sign of a download answers after the short grace; one that saw its tab announce a file
          // (or a load the browser answered as one) waits the bounded item wait for the hold's decision. An approved
          // Call always waits its full settle bound for the one file the approval bought: the browser creates the
          // Item after the command returns, so a short start grace would report a delayed file as blocked.
          return (
            (await downloadHold?.settle(settleSession, {
              graceMs: downloadApproved
                ? currentTimings().holdSettleMs
                : currentTimings().startGraceMs,
              sign: (): DownloadSign => {
                if (signedDownload() !== null || navigatedToFile || hasAttachmentResponse()) {
                  return 'download';
                }

                // A Document this call started that the browser has not answered can still become a file: the
                // Item it would produce arrives after the announcement, so the call may not answer "nothing" yet.
                return hasUnansweredDocument() ? 'pending' : 'none';
              },
              since: callStartedAt,
              // An approved call waits for the one file its approval bought: the browser creates its item a moment
              // After the command returns, and a re-download of a delayed attachment was measured 13 ms past the
              // Announcement bound. Every other call pays the shorter bound.
              timeoutMs: downloadApproved
                ? currentTimings().holdSettleMs
                : currentTimings().itemWaitMs,
            })) ?? null
          );
        };

        // The page action that opens a dialog is not answered until the dialog is closed.
        // The call returns when the dialog opens; the action finishes on its own once the dialog is answered.
        const dialogWatch = watchForDialog(runSession.watchDialogs);

        try {
          if (taken) {
            if (openedForStep !== undefined) {
              await closeOpenedTab(openedForStep.tabId);
            }

            return closedOutcome();
          }

          if (!accessAllowed(runTabId)) {
            if (openedForStep !== undefined) {
              await closeOpenedTab(openedForStep.tabId);
            }

            leases.release(runTabId, caller);
            return outsideGroupOutcome();
          }

          dispatched = true;

          const call = runKiloBrowserTool({
            arguments: runArguments,
            options: {
              ...(gateApproval !== undefined &&
              (gateApproval.reason === SENSITIVE_REASON.fileUpload ||
                gateApproval.reason === SENSITIVE_REASON.download)
                ? { allowLocalFilePaths: true }
                : {}),
              ...(agentContext !== undefined &&
              preflight !== undefined &&
              preflight.ok &&
              preflight.class === 'act'
                ? {
                    agentInteractGuard: {
                      ...(gateApproval === undefined
                        ? {}
                        : { approvedSensitive: gateApproval.element ?? true }),
                      ...(preflight.mainFrameId === undefined
                        ? {}
                        : { mainFrameId: preflight.mainFrameId }),
                      ...(preflight.verifiedTargets === undefined
                        ? {}
                        : { verifiedTargets: preflight.verifiedTargets }),
                    },
                  }
                : {}),
              tabId: runTabId,
              tabsApi,
              ...(agentContext === undefined
                ? {}
                : {
                    agentAccess: {
                      actOrigins: agentContext.authorized
                        .filter(grant => grant.class === 'act')
                        .map(grant => grant.origin),
                      groupTabs:
                        caller.kind === 'agent'
                          ? groups.tabsForSession(caller.sessionHandle)
                          : undefined,
                      navigateOrigins: agentContext.authorized
                        .filter(grant => grant.class === 'navigate')
                        .map(grant => grant.origin),
                      readableOrigins: agentContext.authorized
                        .filter(grant => grant.class === 'read')
                        .map(grant => grant.origin),
                    },
                    agentScope: {
                      readableOrigins: agentContext.authorized
                        .filter(grant => grant.class === 'read')
                        .map(grant => grant.origin),
                    },
                    noteTabCreated: (openedTabId, openerTabId) => {
                      noteOwnedTab(openedTabId, openerTabId);

                      return noteTabCreated(openedTabId, openerTabId);
                    },
                  }),
              readFrames,
              ...(options?.now === undefined ? {} : { now: options.now }),
              ...(runtimeWebMcpHooks.webMcpDiscover === undefined
                ? {}
                : { webMcpDiscover: runtimeWebMcpHooks.webMcpDiscover }),
              ...(runtimeWebMcpHooks.webMcpExecute === undefined
                ? {}
                : { webMcpExecute: runtimeWebMcpHooks.webMcpExecute }),
            },
            session: runSession,
            toolName: runToolName,
          });

          result = await Promise.race([
            call,
            takenAway.then(() => null),
            dialogWatch.opened,
          ]).finally(dialogWatch.stop);

          // A load the browser answered as a file: the attachment never became a document, and its item follows.
          navigatedToFile =
            (runIsTranslation || preflight?.class === 'navigate') &&
            destination !== undefined &&
            result !== null &&
            !result.ok &&
            result.error.includes('ERR_ABORTED');
        } finally {
          // Every exit — a result, a take-over, a throw — disarms the guard, so no listener or interception outlives the call.
          // The renderer finishes the gesture before any guard reads it: a link click creates its navigation after the
          // Input command answered, and a loaded machine can deliver that request past the guard's start grace.
          // A dialog answer resumes the page in its own handler and needs no extra evaluate that could re-enter it.
          if (!taken && downloadTier !== 'none' && toolName !== 'browser_handle_dialog') {
            await settleActionEffects(runSession, currentTimings().actionRendererSettleMs);
          }

          if (guardDownloads && !downloadApproved) {
            await setDownloadBehavior(runSession, 'default');
          }

          if (downloadGuard !== undefined) {
            // A download the guard saw: the browser named it before the guard stopped and deleted its file.
            settlement = await downloadGuard.settle();
          }

          if (downloadGuard !== undefined || holdGuards) {
            tabsApi.onCreated?.removeListener?.(noteBrowserOpenedTab);
          }

          if (responseInterceptor !== undefined) {
            // This call's own waits end here, but the tab's interception stays armed: a delayed response or deferred
            // Navigation still owes a pause after the tool answered, and only an explicit disarm releases Fetch.
            try {
              intercepted = await responseInterceptor.settle(() => ({
                // The pause's own ledger is the interceptor's: the caller supplies only what the tab started.
                documents: runSession
                  .networkRequests()
                  .filter(
                    request =>
                      !interceptBefore.has(request.requestId) && request.resourceType === 'Document'
                  ),
                now: Date.now(),
              }));
            } finally {
              responseInterceptor.endCall();
            }
          }

          // The announcement for a file no response could stop is read before the watch goes: a blob that lands
          // While the call is still answering is still this call's to report.
          stopUnguardedWatch?.();

          // The sign watch outlives the tool by the settle, which is the window it exists to cover: Chrome names a
          // Download up to 25 ms after the command answered, so a watch stopped with the tool would drop that
          // Announcement. The hold's map would stay empty, its 250 ms wait would expire, and a no-referrer file would
          // Land unapproved. The `finally` releases it on every exit, including a settle that throws.
          try {
            settleState = holdGuards ? await settleHoldCall(sessionKey) : null;
          } finally {
            stopSignWatch?.();
          }
        }

        // A taken-over call drops its late result: the page belongs to the panel now.
        if (taken) {
          return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
        }

        const settled = result ?? { error: 'The browser tool returned no result.', ok: false };

        // A download an earlier call's guard stopped while this one ran had no result to be reported on; this call
        // Reports it, so a deleted file is never silent. A panel call has no model to tell, so it leaves them.
        // Where the hold decides downloads, its own reports are the account of what became of each file, and each
        // Carries the moment of its decision: that is how this call tells its own refusal from an earlier one's.
        let late: readonly (DownloadReport & { readonly since?: number })[] = [];

        if (agentContext !== undefined) {
          late =
            downloadHold === undefined
              ? drainDownloadReports(sessionKey)
              : downloadHold.drain(sessionKey);
        }
        // Only a download-capable call can have started a late report: a read that ran while an earlier
        // Call's file was decided must still name that call's step and token.
        const isOwnLate = (file: DownloadReport & { readonly since?: number }): boolean =>
          downloadStep !== undefined && (file.since ?? callStartedAt) >= callStartedAt;
        const ownLate = late.filter(file => isOwnLate(file));
        const earlierLate = late.filter(file => !isOwnLate(file));
        // The pages this call asked the browser for as a document: the url its own download comes from, which is
        // What tells the file the model asked for from a second one the same gesture started.
        const stepDocuments = [
          ...new Set(
            runSession
              .networkRequests()
              .filter(
                request =>
                  !requestsBefore.has(request.requestId) && request.resourceType === 'Document'
              )
              .map(request => pageOf(request.url) ?? '')
              .filter(page => page !== '')
          ),
        ];
        const stoppedFiles = downloadHold === undefined ? settlement.stopped : ownLate.length;
        // A file the guard could not delete is named, whichever call stopped it.
        const keptFiles = [
          ...settlement.kept,
          ...late.filter(file => file.kept).map(file => file.filename),
        ];
        // The files this call started besides the one its approval bought: named on the success it earned.
        let alsoStopped: readonly DownloadReport[] = [];

        if (agentContext !== undefined && intercepted.stopped.length > 0) {
          // The pause failed the response before any byte was written, so no file exists under these names. Without
          // The optional permission no approval could be redeemed for a guard that does not exist, so the text asks
          // For the grant instead of offering a token nobody could spend.
          return needsPermissionOutcome(
            [
              {
                class: 'sensitive',
                origin: preflight?.ok ? preflight.origin : '',
                reason: SENSITIVE_REASON.download,
              },
            ],
            {
              afterAction: true,
              error: downloadsStoppedWithoutPermissionError(
                intercepted.stopped.map(file => file.filename)
              ),
              keptFiles: [],
            }
          );
        }

        if (agentContext !== undefined) {
          // A download the browser announced where nothing could hold or cancel it: no finished file can be
          // Ruled out, so it is named as possibly saved and the one fix that guards it is named too.
          const unguarded = unguardedDownloads.get(sessionKey) ?? [];

          unguardedDownloads.delete(sessionKey);

          const [firstUnguarded] = unguarded;

          if (firstUnguarded !== undefined) {
            return downloadRefusal(firstUnguarded, {
              keptFiles: unguarded.map(file => file.filename),
              origin: preflight?.ok ? preflight.origin : '',
              unguarded: true,
            });
          }
        }

        if (downloadHold !== undefined && agentContext !== undefined) {
          if (earlierLate.length > 0) {
            // A file an earlier call started: its token binds that call's step, and the text names it.
            const owed = lateDownloadRefusal(earlierLate);

            if (owed !== undefined) {
              return owed;
            }
          }

          // An approved repeat is a call for exactly the one file its approval bought. When the call succeeded and
          // Ends with that approval still unspent and no file of its own, the browser created no item for it —
          // Chrome's own multiple-downloads limiter refuses it — so the answer says so instead of a success the human
          // Cannot trust. A failed call is the tool's own failure, not the browser's: its missing element, its tab
          // Error, its navigation refusal is what the model has to read, and the approval stays unspent for the retry.
          // A Document this call started and the browser has not answered yet is not blocked either: its item can
          // Still arrive, and calling it blocked would spend the human's approval on a file the browser is writing.
          if (
            approvedNeed !== undefined &&
            settled.ok &&
            ownLate.length === 0 &&
            settleState !== 'waiting_for_item' &&
            !hasUnansweredDocument() &&
            downloadHold.needOf(sessionKey)?.kind === 'armed'
          ) {
            const changed = await stepNavigationResult();

            if (changed !== undefined) {
              return {
                from: changed.from,
                kind: 'origin_changed',
                result: settled,
                to: changed.to,
              };
            }

            return browserBlockedRefusal({
              // The re-issued approval buys what the first one did: one named file stays that one file.
              need: approvedNeed,
              origin: preflight?.ok ? preflight.origin : '',
              step: downloadStep,
              tokenTabId: runTabId,
            });
          }

          // A download started and nothing was decided inside the bound: the file may exist, and the model is told
          // So instead of receiving "nothing happened" for a step that may have written one.
          if (settleState === 'waiting_for_item' && ownLate.length === 0) {
            const signed = signedDownload();

            return downloadRefusal(
              {
                filename: signed?.filename ?? 'the downloaded file',
                kept: true,
                step: downloadStep,
                tabId: runTabId,
                url: signed?.url,
              },
              {
                keptFiles: [],
                origin: preflight?.ok ? preflight.origin : '',
              }
            );
          }

          // An approval that was spent bought its one file: the files the same gesture started besides it are
          // Named on the success, because a refusal would say the call that did what was approved did nothing.
          const bought = downloadApproved && downloadHold.needOf(sessionKey)?.kind === 'spent';

          if (bought) {
            alsoStopped = ownLate;
          } else {
            const own = ownDownloadOf(ownLate, stepDocuments);

            if (own !== undefined) {
              return downloadRefusal(own.file, {
                ...(ownLate.length === 1 ? {} : { alsoStopped: otherFilesOf(ownLate, own.file) }),
                keptFiles,
                origin: preflight?.ok ? preflight.origin : '',
                scope: own.scope,
              });
            }
          }
        } else if (agentContext !== undefined && stoppedFiles + settlement.kept.length === 0) {
          // Nothing of this call's own was stopped: the report is about an earlier call's download, so its token
          // Binds that call's step and the text names it.
          const owed = lateDownloadRefusal(late);

          if (owed !== undefined) {
            return owed;
          }
        } else if (agentContext !== undefined && stoppedFiles + settlement.kept.length > 0) {
          const origin = preflight?.ok ? preflight.origin : '';
          // The origin the gate bound this call's approval under, which is its sensitive element's own frame when it
          // Classified one: the approval this refusal issues has to match the binding the gate recomputes on retry.
          const boundOrigin = preflight?.ok
            ? (preflight.sensitiveToken?.origin ?? preflight.origin)
            : '';
          const reason = SENSITIVE_REASON.download;
          // The refused file is what the approval will buy: the step's own download, never the first one the browser
          // Stopped. A later step's download is a fresh approval of its own.
          const own = ownDownloadOf(settlement.stoppedItems ?? [], stepDocuments);
          const refusedFile = own?.file;
          const stepToken = preflight?.ok
            ? issueDownloadToken(
                {
                  // The gate classified this call on an element, and its binding carries that element: a download
                  // Approval on the same call must match it on the retry instead of asking for the step again.
                  element: preflight.sensitiveToken?.element,
                  origin: boundOrigin,
                  tabId: runTabId,
                },
                { argumentHash: stepHash, session: sessionKey, toolName: stepToolName },
                refusedFile?.url === undefined
                  ? undefined
                  : needOfUrl(refusedFile.tabId ?? runTabId, refusedFile.url, own?.scope ?? 'page')
              )
            : undefined;

          // The tab this step opened, for the one repeat its token buys: sending `browser_tabs new` again would open
          // A second tab and download the file twice instead of receiving the one the human approved. The step ran
          // On the tab it opened, whether the transport opened it or this runtime did.
          if (downloadStep !== undefined) {
            rememberStepTab(downloadStep);
          }

          // The click already ran and the download was cancelled. `afterAction` tells the CLI not to replay it.
          // The text names the file, so the model knows which download the one approval buys.
          const refusedMessage =
            refusedFile === undefined || (refusedFile.filename ?? '') === ''
              ? undefined
              : `The download of ${refusedFile.filename} was stopped before it was saved: downloading a file needs your approval. Repeat that ${downloadStep?.noun ?? 'step'} after the download is approved to receive the file.`;

          return needsPermissionOutcome([{ class: 'sensitive', origin, reason }], {
            afterAction: true,
            ...(refusedMessage === undefined ? {} : { error: refusedMessage }),
            keptFiles,
            ...(downloadStep === undefined
              ? {}
              : {
                  step: {
                    argumentsHash: downloadStep.wireArgumentHash ?? downloadStep.argumentHash,
                    tool: downloadStep.toolName,
                  },
                }),
            ...(stepToken === undefined ? {} : { stepToken }),
          });
        }

        // A dialog the call left open holds the page: no frame or redirect read can run until it is answered,
        // So the dialog is what the caller acts on next, ahead of the step's own text or the tab it opened.
        const dialogAfterCall = runSession.pendingDialog();

        if (dialogAfterCall !== undefined) {
          const modalState = modalStateText(
            dialogAfterCall,
            requestedToolName,
            dialogReading(dialogAfterCall, agentContext)
          );

          // A guarded `browser_tabs new` names the tab it opened even when the dialog swallowed its answer:
          // Its id and url are how the caller answers the dialog on that tab, and they were lost before.
          const openedInfo = openedForStep === undefined ? undefined : await tabInfo(runTabId);
          // `tabInfo` answers `''` for a tab it cannot read a url from, the same as the branch below treats it.
          const openedUrl =
            openedInfo?.url === undefined || openedInfo.url === '' ? undefined : openedInfo.url;
          const openedNote =
            openedForStep === undefined
              ? ''
              : `\n\nThe call opened tab ${String(runTabId)} (${openedUrl ?? openedForStep.url}).`;

          return {
            kind: 'result',
            result: withModalState(settled, `${modalState}${openedNote}`),
          };
        }

        // A guarded `browser_tabs new` answers with what the tool itself would: the tab it opened, at its new url.
        if (openedForStep !== undefined) {
          if (intercepted.stopped.length > 0) {
            // The document the tab loaded was a file, and the pause failed it: that is a refusal, not a tab answer.
            return needsPermissionOutcome(
              [
                {
                  class: 'sensitive',
                  origin: preflight?.ok ? preflight.origin : '',
                  reason: SENSITIVE_REASON.download,
                },
              ],
              {
                afterAction: true,
                error: downloadsStoppedWithoutPermissionError(
                  intercepted.stopped.map(file => file.filename)
                ),
                keptFiles: [],
              }
            );
          }

          if (!settled.ok) {
            return { kind: 'result', result: settled };
          }

          // The navigation this call sent is the one the check is about, whichever tool carried it: a redirect that
          // Left the tab on an origin this call may not open or read is reported before the tab is answered as opened.
          const changed = await stepNavigationResult();

          if (changed !== undefined) {
            return {
              from: changed.from,
              kind: 'origin_changed',
              result: settled,
              to: changed.to,
            };
          }

          const info = await tabInfo(runTabId);
          const opened = {
            selected: true,
            tabId: runTabId,
            title: info?.title ?? openedForStep.title,
            // Chrome withholds the url of an `about:blank` tab without the `tabs` permission, so an empty one falls back.
            url: info?.url === undefined || info.url === '' ? openedForStep.url : info.url,
          };

          // The navigation ran on a tab this call opened, so the agent's withheld frames are read from it: a plain
          // Return here would tell the model nothing about the frames it could not read.
          if (agentContext === undefined) {
            return { kind: 'result', result: { ok: true, value: opened } };
          }

          const openedWithheld = await withheldOriginsFor(
            createAgentFrameReader(runSession),
            agentContext.authorized
          );

          return {
            kind: 'result',
            result: { ok: true, value: opened },
            ...(openedWithheld === undefined ? {} : { withheldFrames: openedWithheld }),
          };
        }

        // An approved navigate to an attachment keeps its file and still answers `ERR_ABORTED`: that is a success with no page change, not a failure.
        const keptText =
          downloadApproved &&
          (preflight?.class === 'navigate' || runIsTranslation) &&
          destination !== undefined &&
          !settled.ok &&
          settled.error.includes('ERR_ABORTED')
            ? await keptDownloadText(guardApi, {
                destination,
                startedAt: callStartedAt,
                timings: currentTimings(),
              })
            : undefined;

        // The file the approval let through is named on the success too: the model must be able to point at what
        // Landed, and the same name is what the refusal that asked for the approval carried.
        const approvedName =
          downloadApproved && (settled.ok || keptText !== undefined)
            ? settlement.allowed?.[0]
            : undefined;
        const successText =
          (approvedName === undefined
            ? undefined
            : `${approvedName}: The file was downloaded; the page did not change.`) ?? keptText;

        // An approved repeat is a call for exactly one file. When the call succeeded and the browser named no item
        // For it, Chrome's own multiple-downloads limiter has refused the file: a plain success would hide it, and a
        // Spent approval would ask a human again for a file the browser swallowed. The approval stays unspent, and
        // The same step token is issued again so the repeat needs no second decision once the site is allowed.
        // A call whose approval names no file owes none: a success that names no item is its answer.
        if (
          approvedNeed !== undefined &&
          // Only the item-level guard can tell "no file was created" from "another guard owns the decision".
          downloadGuard !== undefined &&
          successText === undefined &&
          settled.ok &&
          settlement.stopped === 0 &&
          intercepted.stopped.length === 0
        ) {
          const approvedUrl =
            approvedFile?.need.url ??
            settlement.stoppedItems?.find(item => item.url !== undefined)?.url;
          const changed = await stepNavigationResult();

          if (changed !== undefined) {
            return { from: changed.from, kind: 'origin_changed', result: settled, to: changed.to };
          }

          return browserBlockedRefusal({
            need:
              approvedUrl === undefined
                ? undefined
                : {
                    kind: approvedFile?.need.kind ?? 'page',
                    tabId: approvedFile?.need.tabId ?? runTabId,
                    url: approvedUrl,
                  },
            origin: preflight?.ok ? preflight.origin : '',
            step: downloadStep,
            tokenTabId: runTabId,
          });
        }

        // A download is not a document, so a navigate that became one never moved the tab.
        // An opaque or older origin there is the file's answer, not the redirect this check looks for.
        if (successText === undefined) {
          const changed = await stepNavigationResult();

          if (changed !== undefined) {
            return { from: changed.from, kind: 'origin_changed', result: settled, to: changed.to };
          }
        }

        const alsoText =
          alsoStopped.length === 0 || (!settled.ok && successText === undefined)
            ? undefined
            : alsoStoppedDownloadsText(alsoStopped.map(file => file.filename));
        const resultText =
          alsoText === undefined
            ? successText
            : [successText, alsoText]
                .filter((part): part is string => part !== undefined)
                .join(' ');
        const finalResult: EvalTabResult =
          resultText === undefined ? settled : { ok: true, value: resultText };

        if (agentContext === undefined) {
          return { kind: 'result', result: finalResult };
        }

        // A download stopped while this read ran has no other result to ride on: this call reports it now.
        const lateIntercepted = lateInterceptedRefusal(sessionKey);

        if (lateIntercepted !== undefined) {
          return lateIntercepted;
        }

        // Frames can attach or navigate while any tool runs, so the withheld report reads the tree fresh after the call.
        // A failed fresh read falls back to the call's preflight inventory when the call drove the same tab.
        const withheldReader = createAgentFrameReader(runSession);
        const withheldFrames = await withheldOriginsFor(
          withheldReader,
          agentContext.authorized,
          runTabId === tabId ? readFrames : undefined
        );

        return {
          kind: 'result',
          result: finalResult,
          ...(withheldFrames === undefined ? {} : { withheldFrames }),
        };
      } catch (error) {
        // A throw before the tool ran leaves the tab this call opened unused: close it rather than orphan it.
        if (!dispatched && stepOpenedTab !== null) {
          await closeOpenedTab(stepOpenedTab);
        }

        if (taken) {
          return closedOutcome();
        }

        // A dialog that opened while the call's checks read the page stopped those reads.
        // The caller is told to answer the dialog, not handed a transport failure.
        const blocking = session.pendingDialog();

        if (error instanceof BrowserToolDialogOpenError && blocking !== undefined) {
          return {
            kind: 'result',
            result: {
              error: dialogRefusalText(
                blocking,
                requestedToolName,
                dialogReading(
                  blocking,
                  caller.kind === 'agent' ? (agent ?? { authorized: [] }) : undefined
                )
              ),
              ok: false,
            },
          };
        }

        throw error;
      } finally {
        activeResponseInterceptor.current?.endCall();
        // Only this call's own hook goes on the caller tab too: a concurrent call that replaced it must keep its own.
        if (inFlight.get(tabId) === callerHook) {
          inFlight.delete(tabId);
        }

        if (activeCallSessions.get(tabId)?.hook === callerHook) {
          activeCallSessions.delete(tabId);
        }

        // Only this call's own hook goes: another holder's hook on the driven tab is not this call's to remove.
        if (drivenHook !== null && inFlight.get(drivenTabId) === drivenHook) {
          inFlight.delete(drivenTabId);
        }

        if (drivenHook !== null && activeCallSessions.get(drivenTabId)?.hook === drivenHook) {
          activeCallSessions.delete(drivenTabId);
        }

        // A close that found this call active kept its interceptor armed until the call settled; release only guards
        // Of this call's incarnation, never one a later call armed for a reopened handle.
        if (callerSession !== undefined && sessionClosed()) {
          await disarmSessionInterceptors(callerSession, callerIncarnation);
        }

        // The guard has settled by now (its own finally ran first), so the next call on the driven tab may start.
        drivenChain.resolve();

        if (drivenTabId !== tabId && !drivenHeldBefore) {
          leases.release(drivenTabId, caller);
        }
      }
    }).finally(() => {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      if (callerSession !== undefined) {
        pruneSessionIncarnations();
      }
    });
  };

  const executeWebMcpTool = async ({
    arguments: argumentsText,
    caller,
    definitionSignature,
    documentId,
    tabId,
    takeOver,
    toolName,
  }: BrowserWebMcpExecuteRunInput): Promise<BrowserToolRunOutcome> => {
    if (scriptingApi === undefined) {
      return {
        kind: 'result',
        result: { error: 'WebMCP execution API is unavailable.', ok: false },
      };
    }

    const callerSession = caller.kind === 'agent' ? caller.sessionHandle : undefined;
    // The incarnation this call observes: its guard and deferred cleanup belong to it alone, across a close or reopen.
    const callerIncarnation = callerSession === undefined ? 0 : sessionIncarnation(callerSession);
    // The closure of this call's session is latched when its abort fires, so eviction from the bounded closed set
    // Or a reopened handle cannot make a closed call look live again. A session already closed before this call began
    // Is latched from the start.
    let sessionClosedLatched = callerSession !== undefined && closedSessions.has(callerSession);
    const { promise: takenAway, resolve: markTaken } = Promise.withResolvers<void>();
    const { promise: accessRevoked, resolve: markAccessRevoked } = Promise.withResolvers<void>();
    let taken = false;
    const callerHook = (): void => {
      taken = true;
      markTaken();
    };
    const accessRevokedTabs = new Set<number>();
    const accessAbort = new AbortController();
    const sessionClosed = (): boolean => sessionClosedLatched;
    const closedOutcome = (): BrowserToolRunOutcome => ({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    const outsideGroupOutcome = (): BrowserToolRunOutcome => ({
      kind: 'result',
      result: { error: AGENT_TAB_OUTSIDE_GROUP_ERROR, ok: false },
    });
    // Closing the session aborts this call just like a panel taking its tab. Registered before any await so a close
    // During hydration, restore or the tab probe still stops this call even if the handle later reopens.
    const unregisterSessionAbort =
      callerSession === undefined
        ? undefined
        : registerSessionCallAbort(callerSession, () => {
            sessionClosedLatched = true;
            callerHook();
          });
    const unregisterTabCallAbort =
      callerSession === undefined
        ? undefined
        : registerTabCallAbort(callerSession, tabId, () => {
            accessRevokedTabs.add(tabId);
            accessAbort.abort();
            markAccessRevoked();
          });
    const accessAllowed = (targetTabId: number): boolean =>
      caller.kind !== 'agent' ||
      (!accessRevokedTabs.has(targetTabId) &&
        groups.isTabAllowed(caller.sessionHandle, targetTabId));
    const finishEarly = (outcome: BrowserToolRunOutcome): BrowserToolRunOutcome => {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      return outcome;
    };

    try {
      if (responseInterceptPersistence !== undefined) {
        await interceptHydration.promise;
      }

      // A direct message from an agent may arrive before the session bridge restored the stored groups, so every
      // Caller restores them before its access is judged.
      await restoreSessions();

      if (sessionClosed()) {
        return finishEarly(closedOutcome());
      }

      // An agent reaches only its own session's tabs; the group is the boundary (D9).
      // A session with nothing shared yet is refused too: no group means no reach.
      if (!accessAllowed(tabId)) {
        return finishEarly(outsideGroupOutcome());
      }

      // Page-registered code can start a download. Without the permission and without a debugger nothing can stop a
      // File it starts, so an agent call does not run.
      if (caller.kind === 'agent' && debuggerApi === undefined && downloadsApi?.() === undefined) {
        return finishEarly({
          kind: 'result',
          result: { error: DOWNLOAD_PERMISSION_REQUIRED_ERROR, ok: false },
        });
      }

      const lease = await leases.acquire(tabId, caller, {
        currentOwner: () => liveSessionOwner(tabId),
        ...(takeOver === undefined ? {} : { takeOver }),
        signal: accessAbort.signal,
      });

      if (sessionClosed()) {
        if (
          lease.kind === 'granted' &&
          (callerSession === undefined ||
            closedSessions.has(callerSession) ||
            sessionIncarnation(callerSession) === callerIncarnation)
        ) {
          leases.release(tabId, caller);
        }

        return finishEarly(closedOutcome());
      }

      if (!accessAllowed(tabId)) {
        if (lease.kind === 'granted') {
          leases.release(tabId, caller);
        }

        return finishEarly(outsideGroupOutcome());
      }

      if (lease.kind === 'needs_take_over') {
        return finishEarly({ kind: 'needs_take_over', owner: lease.owner });
      }

      if (lease.kind === 'busy') {
        return finishEarly({ kind: 'result', result: { error: TAB_BUSY_ERROR, ok: false } });
      }

      if (lease.kind === 'taken') {
        return finishEarly(closedOutcome());
      }

      // Only a confirmed take-over ends the agent's in-flight call; a holder re-entering its own lease ends nothing.
      if (lease.takeover !== undefined) {
        inFlight.get(tabId)?.();
      }
    } catch (error) {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      throw error;
    }

    // A call still queued behind another one has no hook a take-over could fire, so the lease itself says whether an
    // Agent's tab went to someone else while the call waited.
    const lostTab = (): boolean => {
      if (taken || sessionClosed()) {
        return true;
      }

      if (caller.kind !== 'agent') {
        return false;
      }

      const holder = leases.holder(tabId)?.key;

      // A panel that took the tab can have released it again, which leaves no holder: this call's lease is gone either
      // Way. A tab that left the session's group has no holder too, and the caller answers for that itself.
      return holder === undefined ? accessAllowed(tabId) : holder !== browserCallerKey(caller);
    };

    return runExclusive<BrowserToolRunOutcome>(tabId, async () => {
      const activeResponseInterceptor: ActiveResponseInterceptor = { current: undefined };
      let guardedSession: BrowserToolSession | null = null;
      let downloadGuard: DownloadGuard | null = null;
      let responseInterceptor: ResponseInterceptor | null = null;
      let stopUnguardedWatch: (() => void) | null = null;
      let stopSignWatch: (() => void) | null = null;
      let requestsBefore = new Set<string>();
      let holdSignalled = false;
      let holdGuards = false;
      let hasAttachmentResponse = (): boolean => false;
      let guardSettlement: GuardSettlement = { kept: [], stopped: 0 };
      let interceptSettlement: InterceptSettlement = { stopped: [] };
      let holdReports: readonly DownloadHoldReport[] = [];
      let holdOwnReports: readonly DownloadHoldReport[] = [];
      let holdSettleState: DownloadSettle | null = null;
      /**
       * The file the browser announced during this call, if it announced one: the item the settle waits for.
       * Written by the sign watch below and read through {@link signedDownload}: the outer flow sees no
       * assignment of its own, and would otherwise narrow the value to `null`.
       */
      let signedFile: { readonly filename: string; readonly url: string | undefined } | null = null;
      const signedDownload = (): {
        readonly filename: string;
        readonly url: string | undefined;
      } | null => signedFile;
      let stopTabsOpenedWatch: (() => void) | null = null;
      let outcome: BrowserToolRunOutcome | null = null;

      const settleGuardedCall = async (session: BrowserToolSession): Promise<void> => {
        let failed = false;
        let failure: unknown = undefined;
        const attempt = async (step: () => Promise<void> | void): Promise<void> => {
          try {
            await step();
          } catch (error) {
            if (!failed) {
              failed = true;
              failure = error;
            }
          }
        };

        await attempt(async () => {
          if (downloadGuard !== null) {
            await setDownloadBehavior(session, 'default');
          }
        });
        await attempt(async () => {
          if (downloadGuard !== null) {
            guardSettlement = await downloadGuard.settle();
          }
        });
        await attempt(async () => {
          if (responseInterceptor !== null) {
            try {
              interceptSettlement = await responseInterceptor.settle(() => ({
                documents: session
                  .networkRequests()
                  .filter(
                    request =>
                      !requestsBefore.has(request.requestId) && request.resourceType === 'Document'
                  ),
                now: Date.now(),
              }));
            } finally {
              activeResponseInterceptor.current?.endCall();
            }
          }
        });
        // A file no response could stop is announced while the settle is still listening for one.
        await attempt(() => {
          stopUnguardedWatch?.();
        });

        if (failed) {
          throw failure;
        }
      };

      const settleHold = async (
        since: number,
        sessionKey: string
      ): Promise<readonly DownloadHoldReport[]> => {
        if (!holdGuards || downloadHold === undefined) {
          return [];
        }

        const settledHold = await downloadHold
          .settle(sessionKey, {
            graceMs: currentTimings().startGraceMs,
            sign: () => (holdSignalled || hasAttachmentResponse() ? 'download' : 'none'),
            since,
            timeoutMs: currentTimings().itemWaitMs,
          })
          .catch(() => null);

        holdSettleState = settledHold;

        const reports = settledHold === null ? [] : downloadHold.drain(sessionKey);

        holdOwnReports = reports.filter(file => file.since >= since);

        return reports;
      };

      if (caller.kind === 'agent') {
        inFlight.set(tabId, callerHook);
        activeCallSessions.set(tabId, { hook: callerHook, session: callerSession });
      }

      try {
        if (lostTab()) {
          return closedOutcome();
        }

        if (!accessAllowed(tabId)) {
          leases.release(tabId, caller);
          return outsideGroupOutcome();
        }

        if (caller.kind !== 'agent') {
          await disarmTabInterceptor(tabId);
          takeOverDownloads(tabId);
        }

        if (caller.kind === 'agent') {
          const downloadsPermission = downloadsApi?.();

          if (downloadsPermission !== undefined) {
            // The optional permission is extension-wide: release stale interceptors on every tab, not only this one.
            await disarmAllTabInterceptors();
          }

          // Page-registered code can start a download, so this call owns the tab's downloads from here: an earlier
          // Call's linger and watch end before it runs.
          takeOverDownloads(tabId);

          if (lostTab()) {
            return closedOutcome();
          }

          if (!accessAllowed(tabId)) {
            leases.release(tabId, caller);
            return outsideGroupOutcome();
          }

          const sessionKey = caller.sessionHandle;
          const commandSession = sessionFor(tabId).bindCaller(browserCallerKey(caller), {
            cancelled: () => taken,
          });
          guardedSession = commandSession;

          const parsedArguments = (() => {
            try {
              return parseToolArguments(JSON.parse(argumentsText));
            } catch {
              return {};
            }
          })();
          const stepArguments = {
            name: toolName,
            params: parsedArguments,
          } satisfies Record<string, unknown>;
          const stepHash = hashStepTokenArguments(stepArguments);
          const wireStepHash = hashBrowserToolArguments(stepArguments);
          const guardTab = await guardTabOf(tabsApi, tabId);
          const downloadStep: DownloadStep = {
            argumentHash: stepHash,
            ...downloadStepText('browser_webmcp_call', stepArguments),
            origin: toBrowserOrigin(guardTab.url) ?? '',
            session: sessionKey,
            tabId,
            toolName: 'browser_webmcp_call',
            wireArgumentHash: wireStepHash,
          };
          // The tabs this call owns: its own plus any the page opens while the tool runs.
          const callTabs = new Set<number>([tabId]);
          const noteOwnedTab = (openedTabId: number, openerTabId: number | undefined): void => {
            if (openerTabId !== undefined && callTabs.has(openerTabId)) {
              callTabs.add(openedTabId);
            }
          };
          const noteBrowserOpenedTab = (opened: {
            readonly id?: number;
            readonly openerTabId?: number;
          }): void => {
            if (opened.id === undefined || opened.openerTabId === undefined) {
              return;
            }

            const owned = callTabs.has(opened.openerTabId);

            noteOwnedTab(opened.id, opened.openerTabId);

            if (owned && downloadHold !== undefined && holdGuards && sessionKey !== '') {
              registerOpenedDownloadTab({
                fallbackStep: downloadStep,
                openerTabId: opened.openerTabId,
                session: sessionKey,
                tabId: opened.id,
              });
            }
          };
          const guardTabIds = (): readonly number[] => [...callTabs];

          if (downloadHold !== undefined) {
            tabDownloadSteps.set(tabId, downloadStep);
            setDownloadTab({
              page: guardTab.url,
              session: sessionKey,
              step: downloadStep,
              tabId,
            });
          }

          // Only downloads this call starts may be reported: events left by an earlier call are stale.
          const stale = takeStartedDownloads(commandSession);

          if (downloadHold !== undefined && downloadsPermission !== undefined) {
            for (const download of stale) {
              announceToHold(download, tabId);
            }
          } else if (downloadsPermission === undefined) {
            for (const download of stale) {
              noteUnguardedDownload(sessionKey, { ...download, tabId });
            }
          }

          requestsBefore = new Set(
            commandSession.networkRequests().map(request => request.requestId)
          );
          hasAttachmentResponse = (): boolean =>
            commandSession
              .networkRequests()
              .some(
                request =>
                  !requestsBefore.has(request.requestId) &&
                  request.resourceType === 'Document' &&
                  isAttachment(request)
              );

          const downloadTier = downloadTierOf({
            canDownload: true,
            canIntercept: debuggerApi !== undefined,
            hasHold: downloadHold !== undefined,
            hasPermission: downloadsPermission !== undefined,
            legacyGuardCanExempt: true,
          });
          const guardDownloads = downloadTier === 'legacy';
          holdGuards = downloadTier === 'hold';
          const interceptGuards = downloadTier === 'intercept';

          if (guardDownloads && downloadsPermission !== undefined) {
            downloadGuard = armGuard(downloadsPermission, {
              step: downloadStep,
              tab: guardTab,
              tabIds: guardTabIds,
              witness: {
                attachmentResponse: hasAttachmentResponse,
                pendingNavigation: () =>
                  commandSession
                    .networkRequests()
                    .filter(
                      request =>
                        !requestsBefore.has(request.requestId) &&
                        request.resourceType === 'Document' &&
                        request.status === undefined &&
                        request.finishedAt === undefined &&
                        request.failure === undefined
                    ).length,
                takeAnnounced: () => commandSession.takeDownloads(),
                watchAnnounced: listener => commandSession.watchDownloads(listener),
              },
            });
          }

          if (downloadsPermission === undefined && dormantInterceptors.has(tabId)) {
            const dormantOwner = dormantInterceptors.get(tabId)?.ownerSession;

            if (dormantOwner === undefined || dormantOwner === sessionKey) {
              await armTabInterceptor(tabId, dormantOwner ?? sessionKey, {
                active: false,
                incarnation: callerIncarnation,
              });
            }
          }

          if (interceptGuards && downloadGuard === null) {
            const interceptor = await armTabInterceptor(tabId, sessionKey, {
              incarnation: callerIncarnation,
            });
            responseInterceptor = interceptor ?? null;
            activeResponseInterceptor.current = interceptor;
          }

          stopUnguardedWatch =
            downloadTier === 'intercept'
              ? commandSession.watchDownloads(download => {
                  noteUnguardedDownload(sessionKey, { ...download, tabId });
                })
              : null;

          if (holdGuards && downloadHold !== undefined) {
            stopSignWatch = commandSession.watchDownloads(download => {
              holdSignalled = true;
              signedFile ??= {
                filename:
                  download.suggestedFilename ??
                  requestedFileName(download.url ?? '') ??
                  'the downloaded file',
                url: download.url,
              };
              announceToHold(download, tabId);
            });

            if (downloadsPermission !== undefined) {
              ensureTabDownloadWatch(sessionKey, tabId);
            }
          }

          if (downloadGuard !== null || holdGuards) {
            tabsApi.onCreated?.addListener?.(noteBrowserOpenedTab);
            stopTabsOpenedWatch = () => {
              tabsApi.onCreated?.removeListener?.(noteBrowserOpenedTab);
            };
          }

          if (downloadGuard !== null) {
            await setDownloadBehavior(commandSession, 'deny');
          }

          if (lostTab()) {
            return closedOutcome();
          }

          if (!accessAllowed(tabId)) {
            leases.release(tabId, caller);
            return outsideGroupOutcome();
          }
        }

        const callStartedAt = Date.now();
        const run = executeWebMcpToolInTab({
          arguments: argumentsText,
          definitionSignature,
          documentId,
          scriptingApi,
          tabId,
          toolName,
        });

        if (caller.kind === 'agent') {
          const raced = await Promise.race([
            run.then(result => ({ kind: 'result' as const, result })),
            takenAway.then(() => ({ kind: 'taken' as const })),
            accessRevoked.then(() => ({ kind: 'revoked' as const })),
          ]);

          if (sessionClosed()) {
            outcome = closedOutcome();
          } else if (!accessAllowed(tabId)) {
            outcome = outsideGroupOutcome();
          } else if (taken || raced.kind !== 'result') {
            outcome = closedOutcome();
          } else {
            outcome = { kind: 'result', result: raced.result };
            holdReports = await settleHold(callStartedAt, caller.sessionHandle);

            if (sessionClosed()) {
              outcome = closedOutcome();
            } else if (!accessAllowed(tabId)) {
              outcome = outsideGroupOutcome();
            }
          }
        } else {
          outcome = { kind: 'result', result: await run };
        }
      } finally {
        try {
          if (caller.kind === 'agent' && guardedSession !== null) {
            await settleGuardedCall(guardedSession);
          }
        } finally {
          stopTabsOpenedWatch?.();
          stopSignWatch?.();
          activeResponseInterceptor.current?.endCall();

          if (inFlight.get(tabId) === callerHook) {
            inFlight.delete(tabId);
          }

          if (activeCallSessions.get(tabId)?.hook === callerHook) {
            activeCallSessions.delete(tabId);
          }

          if (callerSession !== undefined && sessionClosed()) {
            await disarmSessionInterceptors(callerSession, callerIncarnation);
          }
        }
      }

      if (outcome?.kind === 'result' && caller.kind === 'agent') {
        if (sessionClosed()) {
          return closedOutcome();
        }

        if (!accessAllowed(tabId)) {
          return outsideGroupOutcome();
        }

        if (interceptSettlement.stopped.length > 0) {
          return {
            kind: 'result',
            result: {
              error: downloadsStoppedWithoutPermissionError(
                interceptSettlement.stopped.map(file => file.filename)
              ),
              ok: false,
            },
          };
        }

        const possiblySaved =
          holdSettleState === 'waiting_for_item' && holdOwnReports.length === 0
            ? (signedDownload()?.filename ?? 'the downloaded file')
            : undefined;
        const stoppedNames = [
          ...new Set([
            ...(guardSettlement.stoppedItems?.map(item => item.filename) ?? []),
            ...guardSettlement.kept,
            ...holdReports.map(file => file.filename),
          ]),
        ].filter(name => name !== '');

        if (stoppedNames.length > 0) {
          const kept =
            possiblySaved !== undefined ||
            guardSettlement.kept.length > 0 ||
            holdReports.some(file => file.kept);
          const names =
            possiblySaved === undefined
              ? stoppedNames
              : [...new Set([...stoppedNames, possiblySaved])];

          return {
            kind: 'result',
            result: {
              error: kept
                ? `The download of ${names.join(', ')} may have been saved: downloading a file needs your approval.`
                : `The download of ${names.join(', ')} was stopped before it was saved: downloading a file needs your approval.`,
              ok: false,
            },
          };
        }

        if (possiblySaved !== undefined) {
          return {
            kind: 'result',
            result: {
              error: `${possiblySaved} may have been saved: downloading a file needs your approval.`,
              ok: false,
            },
          };
        }

        const unguarded = unguardedDownloads.get(caller.sessionHandle) ?? [];

        if (unguarded.length > 0) {
          unguardedDownloads.delete(caller.sessionHandle);

          return {
            kind: 'result',
            result: { error: DOWNLOAD_PERMISSION_MISSING_ERROR, ok: false },
          };
        }
      }

      return outcome ?? closedOutcome();
    }).finally(() => {
      unregisterSessionAbort?.();
      unregisterTabCallAbort?.();

      if (callerSession !== undefined) {
        pruneSessionIncarnations();
      }
    });
  };

  const evalInTab = async ({
    caller,
    code,
    expectedOrigin,
    tabId,
    timeoutMs,
  }: BrowserEvalRunInput): Promise<EvalTabResult> => {
    const normalizedExpectedOrigin = toBrowserOrigin(expectedOrigin);

    if (normalizedExpectedOrigin === undefined) {
      return { error: `Invalid expected origin for tab evaluation: ${expectedOrigin}.`, ok: false };
    }

    if (responseInterceptPersistence !== undefined) {
      await interceptHydration.promise;
    }

    if (caller.kind !== 'agent') {
      await restoreSessions();
    }

    const lease = await leases.acquire(tabId, caller, {
      currentOwner: () => liveSessionOwner(tabId),
    });

    if (lease.kind !== 'granted') {
      return { error: TAB_BUSY_ERROR, ok: false };
    }

    return runExclusive(tabId, async () => {
      const tab = await tabProgressOf(tabId);
      const tabOrigin = toBrowserOrigin(tab?.url);

      if (tabOrigin === undefined || tabOrigin !== normalizedExpectedOrigin) {
        return {
          error: `Origin mismatch: expected ${normalizedExpectedOrigin}, got ${tabOrigin ?? 'unknown'}.`,
          ok: false,
        };
      }

      if (caller.kind !== 'agent') {
        // Workflow page code owns the tab's downloads now: a leftover intercept would keep failing its responses.
        await disarmTabInterceptor(tabId);
      } else if (downloadsApi?.() !== undefined) {
        // Permitted agent calls own downloads extension-wide: no tab may keep a stale response interceptor armed.
        await disarmAllTabInterceptors();
      }

      // Workflow page code can start a download too, so it owns the tab's downloads from here. The records stay:
      // Only the session that owns them may report one, and this call is not that session.
      takeOverDownloads(tabId);

      const unreachable = await reachable(tabId);

      if (unreachable !== undefined) {
        return unreachable;
      }

      return sessionFor(tabId).evaluateInTab(code, timeoutMs, normalizedExpectedOrigin);
    });
  };

  const disposeCaller = (caller: BrowserCaller): number => {
    const key = browserCallerKey(caller);

    for (const session of sessions.values()) {
      session.disposeCaller(key);
    }

    if (caller.kind === 'agent') {
      beginSessionCleanup(caller.sessionHandle);

      try {
        // This caller's guards end with it; a later call on the live handle starts a new incarnation whose guards this
        // Sweep cannot reach.
        const endedIncarnation = rotateSessionIncarnation(caller.sessionHandle);
        // The caller is disposed: its downloads are settled with no report, because there is no model left to tell,
        // And a later session must never be asked to redeem a token bound to this one. The session handle stays live.
        closeDownloads(caller.sessionHandle, false);

        for (const [tabId, watch] of openWatches) {
          if (watch.session === caller.sessionHandle) {
            openWatches.delete(tabId);
          }
        }

        // Its response interception ends with the caller: stop watching and release the Fetch domain on its tabs.
        void disarmSessionInterceptors(caller.sessionHandle, endedIncarnation);
      } finally {
        endSessionCleanup(caller.sessionHandle);
        pruneSessionIncarnations();
      }
    }

    return leases.releaseCaller(caller);
  };

  const noteTabGroupUpdated = async (tabId: number, groupId: number): Promise<void> => {
    const revoked = new Set(
      groups
        .listSessions()
        .filter(
          session =>
            session.groupId !== undefined &&
            session.groupId !== groupId &&
            session.tabs.includes(tabId)
        )
        .map(session => session.sessionHandle)
    );

    groups.noteTabGroupUpdated(tabId, groupId);

    await Promise.all([...revoked].map(session => revokeAgentTab(session, tabId)));
  };

  const noteTabGroupRemoved = async (groupId: number): Promise<void> => {
    const revoked = new Set<{ readonly session: string; readonly tabId: number }>();

    for (const session of groups.listSessions()) {
      if (session.groupId === groupId) {
        for (const tabId of session.tabs) {
          revoked.add({ session: session.sessionHandle, tabId });
        }
      }
    }

    groups.noteTabGroupRemoved(groupId);

    await Promise.all([...revoked].map(({ session, tabId }) => revokeAgentTab(session, tabId)));
  };

  /** Puts the download guards on a tab a session's page opened, without an await: its first document can already be a file. */
  const guardOpenedTab = ({
    openerTabId,
    session,
    tabId,
  }: {
    readonly openerTabId: number;
    readonly session: string;
    readonly tabId: number;
  }): void => {
    // The tab joins this session, and a tab the session opens may start blank: the attach judges it, not the precheck.
    sessionOwnedTabs.add(tabId);

    // The tab can start a download as soon as it exists, and the hold must know it first.
    if (downloadHold !== undefined && !closedSessions.has(session)) {
      registerOpenedDownloadTab({ openerTabId, session, tabId });
    }

    // Without the hold the opener's response interceptor is the guard, so the popup gets its own interceptor.
    const incarnation = sessionIncarnation(session);
    /** An idle disarm only parks the opener's guard, and a woken worker knows it once the record is read. */
    const openerGuarded = (): boolean =>
      tabInterceptors.get(openerTabId)?.ownedBy(session) === true ||
      dormantInterceptors.get(openerTabId)?.ownerSession === session;

    if (openerGuarded()) {
      void armTabInterceptor(tabId, session, { active: false, incarnation });
    } else if (
      responseInterceptPersistence !== undefined &&
      !interceptStateHydrated &&
      downloadsApi?.() === undefined
    ) {
      // The record may still name the opener, so the popup is guarded until it says otherwise.
      void armTabInterceptor(tabId, session, { active: false, incarnation });
      void (async () => {
        await interceptHydration.promise;

        // A record that could not be read says nothing about the opener: the guard stays.
        if (!interceptHydrationFailed && !openerGuarded()) {
          await disarmTabInterceptor(tabId, false, { incarnation, session });
        }
      })();
    }
  };

  /** Adds a tab that a session's tab opened to the session's group. */
  const joinOpenerGroup = async (tabId: number, openerSession: string): Promise<void> => {
    const groupId = groups
      .listSessions()
      .find(session => session.sessionHandle === openerSession)?.groupId;

    if (groupId !== undefined) {
      groups.noteTabAdded(tabId, groupId);
      return;
    }

    // No group yet: create it from the session's tabs plus this one, titled and coloured like a shared tab (D9: the group is what the agent may act on).
    const owned = [...new Set([...groups.tabsForSession(openerSession), tabId])];

    for (const ownedTab of owned) {
      // eslint-disable-next-line no-await-in-loop -- grouping one tab per call, order matters for the first group
      await groups.shareActiveTab({ sessionHandle: openerSession, tabId: ownedTab });
    }
  };

  const noteTabCreated = async (tabId: number, openerTabId: number | undefined): Promise<void> => {
    if (openerTabId === undefined) {
      return;
    }

    const opening = { tabId };
    const closed = (): boolean => !openingTabs.has(opening);

    openingTabs.add(opening);

    try {
      // A session already in memory is read without an await: its popup must be guarded before anything else runs.
      if (groups.sessionForTab(openerTabId) === undefined) {
        // Only the stored groups say whether this is a session's popup or the user's own: the browser names an opener
        // For a link the user opens too. A guard set before the answer would attach the debugger to the user's tab and
        // Stop its downloads. That one read is all the guard waits for; the check of every stored tab comes after it.
        await groups.restore();
      }

      const openerSession = groups.sessionForTab(openerTabId);

      if (openerSession === undefined || closed()) {
        return;
      }

      guardOpenedTab({ openerTabId, session: openerSession, tabId });

      // The controller reads the stored groups on its own, so a session in memory can still name tabs that are gone.
      if (!storedTabsChecked && !sessionsOpenedHere.has(openerSession)) {
        await restoreSessions();

        if (closed()) {
          return;
        }

        // The opener closed or left its group while no worker ran, so its popup is not the session's either.
        if (groups.sessionForTab(openerTabId) !== openerSession) {
          await revokeAgentTab(openerSession, tabId);
          return;
        }
      }

      await joinOpenerGroup(tabId, openerSession);
    } finally {
      openingTabs.delete(opening);
    }
  };

  /**
   * Opens the session's own tab: inactive, in the last focused window, and in
   * the session's `Kilo · <title>` group. The user's current tab keeps focus,
   * which is the whole point of an agent never taking a tab it did not make.
   *
   * The tab opens at `about:blank` and the caller navigates it afterwards
   * through `runTool`, so the download guard is armed before any request
   * leaves: a tab opened *at* a URL would let Chrome start a download the gate
   * never saw.
   */
  const openSessionTab = async ({
    sessionHandle,
  }: BrowserSessionTabInput): Promise<BrowserSessionTabResult | undefined> => {
    const create = tabsApi.create?.bind(tabsApi);

    if (create === undefined) {
      return undefined;
    }

    const [active] = await tabsApi.query({ active: true, lastFocusedWindow: true });
    const created = await create({
      active: false,
      url: 'about:blank',
      ...(active?.windowId === undefined ? {} : { windowId: active.windowId }),
    });

    if (created.id === undefined) {
      return undefined;
    }

    sessionOwnedTabs.add(created.id);

    if (downloadHold !== undefined) {
      // Register before the next await: the tab exists now, and a download it starts must not look foreign.
      setDownloadTab({
        page: created.url ?? '',
        session: sessionHandle,
        step: undefined,
        tabId: created.id,
      });

      if (downloadsApi?.() !== undefined) {
        ensureTabDownloadWatch(sessionHandle, created.id);
      }
    }

    // Sharing the tab is what titles and colours the group; the tab is not activated by it.
    const shared = await groups.shareActiveTab({ sessionHandle, tabId: created.id });

    return {
      tabId: created.id,
      title: created.title ?? '',
      url: 'about:blank',
      ...(shared.kind === 'shared' && shared.groupId !== undefined
        ? { groupId: shared.groupId }
        : {}),
    };
  };

  const tabInfo = async (
    tabId: number
  ): Promise<{ readonly title: string; readonly url: string } | undefined> => {
    const tab = await tabsApi.get?.(tabId);

    return tab === undefined ? undefined : { title: tab.title ?? '', url: tab.url ?? '' };
  };

  let restoring: Promise<void> | undefined = undefined;

  /**
   * The stored sessions, without the tabs closed while no worker ran: the
   * `tabs.onRemoved` of those closes reached nobody, so the stored copy still
   * names them.
   */
  const restoreSessions = (): Promise<void> => {
    restoring ??= (async () => {
      try {
        if (!(await groups.restore())) {
          // Storage could not be read: the next session operation reads it again.
          restoring = undefined;
          return;
        }

        const stored = new Set(groups.listSessions().flatMap(session => session.tabs));
        const get = tabsApi.get?.bind(tabsApi);

        if (get === undefined) {
          storedTabsChecked = true;
          return;
        }

        await Promise.all(
          [...stored].map(async tabId => {
            const tab = await Promise.resolve()
              .then(() => get(tabId))
              .catch(() => null);

            if (tab === null) {
              await disposeTab(tabId);
              return;
            }

            const observedGroupId = tab.groupId;

            if (observedGroupId === undefined) {
              return;
            }

            const leftGroup = groups
              .listSessions()
              .some(
                session =>
                  session.groupId !== undefined &&
                  session.groupId !== observedGroupId &&
                  session.tabs.includes(tabId)
              );

            if (leftGroup) {
              await noteTabGroupUpdated(tabId, observedGroupId);
            }
          })
        );
        storedTabsChecked = true;
      } catch (error) {
        console.warn('Failed to restore browser agent sessions:', error);
      }
    })();

    return restoring;
  };

  return {
    adoptEnded: input => groups.adoptEnded(input),
    claimTab,
    closeSession: async input => {
      sessionsOpenedHere.delete(input.sessionHandle);
      beginSessionCleanup(input.sessionHandle);

      try {
        // Every guard of the closing incarnation ends with this close; a later reopen starts from a new id.
        const closingIncarnation = rotateSessionIncarnation(input.sessionHandle);
        // A closed session owes no approval: whatever it left stopped is settled here, not handed to the next one.
        closeDownloads(input.sessionHandle, true);

        // The session's response interception ends with it: release the Fetch domain on every tab it held. A final
        // Sweep after the group closes catches an interceptor an in-flight call tried to arm in between.
        await disarmSessionInterceptors(input.sessionHandle, closingIncarnation);
        await groups.closeSession(input);
        await disarmSessionInterceptors(input.sessionHandle, closingIncarnation);
      } finally {
        endSessionCleanup(input.sessionHandle);
        pruneSessionIncarnations();
      }
    },
    disposeCaller,
    disposeTab,
    evalInTab,
    executeWebMcpTool,
    listSessions: () => groups.listSessions(),
    noteTabCreated,
    noteTabGroupRemoved,
    noteTabGroupUpdated,
    openSession: input => {
      // A handle that opens again is live again: a record may be opened for it, and a stop is reportable once more.
      closedSessions.delete(input.sessionHandle);
      sessionsOpenedHere.add(input.sessionHandle);

      return groups.openSession(input);
    },
    openSessionTab,
    // Turn end: the lease goes, the caller's refs stay. Playwright-like, a ref from an earlier snapshot keeps resolving for as long as the caller and the tab session live.
    releaseCaller: caller => leases.releaseCaller(caller),
    releaseTab: ({ caller, tabId }) => {
      leases.release(tabId, caller);
    },
    restoreSessions,
    runTool,
    shareActiveTab: input => groups.shareActiveTab(input),
    suspend: async () => {
      clearInterceptIdleTimer();

      if (responseInterceptPersistence !== undefined) {
        await interceptHydration.promise;
      }

      // Keep the tabs wanted for the next worker, but release Fetch before this one stops answering pauses.
      await disarmAllTabInterceptors(true);

      if (responseInterceptPersistence !== undefined) {
        await interceptWriteTail;
      }
    },
    tabInfo,
  };
};
