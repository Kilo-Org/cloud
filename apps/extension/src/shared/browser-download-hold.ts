/* eslint-disable capitalized-comments, max-lines -- the hold is one decision point: its prose continues across
   lines by design, and splitting the state machine across files would scatter cancel-before-suggest. */
/**
 * The hold that decides every download in the profile before its file exists.
 *
 * `chrome.downloads.onDeterminingFilename` hands the extension the item and a
 * `suggest` callback, and Chrome does not complete the item until the callback
 * runs — 15 s at most, after which Chrome continues as if nobody had answered.
 * The hold answers well inside that window, so a refused download is cancelled
 * before its file is renamed into place. Chrome streams the body into a
 * temporary file during the hold and the cancel deletes it; what the hold
 * guarantees is that no finished file appears without approval, never that
 * nothing was written.
 *
 * The listener is this extension's only one for the event, so it also sees the
 * user's downloads and other extensions' downloads. Those are answered at once
 * and left untouched; only a download attributed to an agent tab is decided.
 *
 * Classification, strongest signal first:
 * - `byExtensionId` set: another extension's download, or this extension's own
 *   `chrome.downloads.download` call. Never an agent click: pass.
 * - No agent tab registered: nothing the agent could have started. Pass.
 * - A CDP announcement (`Browser.downloadWillBegin`) names the file on an agent
 *   tab, whether it arrives before or after its item: owned by that tab,
 *   whichever way the referrer points. A late announcement naming a download
 *   the tab already settled is that download's own event and is swallowed.
 * - A referrer naming an agent tab's page, or an agent tab's origin (a
 *   cross-origin attachment's referrer is origin-only): owned, fail closed.
 * - An empty referrer with a live navigation expectation on an agent tab
 *   (`tabByNavigation`) matching the item's page, or the newest live
 *   expectation when no url matches: owned, fail closed.
 * - An empty referrer without a live expectation, which any page that sets
 *   `no-referrer` produces: wait {@link ATTRIBUTION_WAIT_MS} for an announcement,
 *   then pass if none came.
 * - A referrer naming no agent tab: another page's download. Pass.
 */
import { z } from 'zod';

/** A schema's optional key that the runtime type always carries, as `Value | undefined`. */
type RequiredUndefined<Shape, Key extends keyof Shape> = Shape extends unknown
  ? Omit<Shape, Key> & {
      readonly [Prop in Key]-?: Exclude<Shape[Prop], undefined> | undefined;
    }
  : never;

/**
 * The step a download belongs to: the exact binding a step token is issued against.
 *
 * This schema is the single source of truth for both the runtime step and its `storage.session` record.
 */
export const downloadStepSchema = z.object({
  /** SHA-256 digest of the step's canonical arguments, which its step token binds. */
  argumentHash: z.string(),
  /**
   * The origin the gate bound this step's approval under: the sensitive element's or focused field's
   * own frame origin when the gate classified one. A file approval issued for this step binds it, so
   * the retry carries the binding the gate recomputes.
   */
  boundOrigin: z.string().optional(),
  /** How a report names the step: `click on 'Download report'`, `navigation to https://…`. */
  description: z.string(),
  /** The element the gate classified this step on, when it classified one: an approval for its file binds it too. */
  element: z.string().optional(),
  /** The noun a report tells the model to repeat: `click`, `navigation`. */
  noun: z.string(),
  /**
   * The origin a refusal names for this step: the origin of the call that ran it, which is what the
   * model's next call is judged against.
   */
  origin: z.string(),
  session: z.string(),
  tabId: z.number(),
  toolName: z.string(),
  /** CLI-compatible FNV-1a wire hash for `step.argumentsHash` correlation on late refusals. */
  wireArgumentHash: z.string().optional(),
});

export type DownloadStep = Readonly<z.infer<typeof downloadStepSchema>>;

/**
 * The browser announced a download on an agent tab. It may arrive before or after
 * its item; a late announcement naming a download the tab already settled is
 * recognized as that download's own event and swallowed.
 */
export interface DownloadHoldAnnouncement {
  /** Chrome's own identity for the download, when the announcement carries one. */
  readonly guid?: string;
  readonly suggestedFilename?: string;
  /** When the browser named it, in `Date.now()` milliseconds. */
  readonly startedAt?: number;
  readonly tabId: number;
  readonly url?: string;
}

/** One download as `onDeterminingFilename` reports it: what the decision reads. */
export interface DownloadHoldItem {
  /** Set when another extension started it, or when this extension used `chrome.downloads.download`. */
  readonly byExtensionId?: string;
  readonly filename?: string;
  readonly finalUrl?: string;
  readonly id: number;
  /** The page that started it. Empty under `no-referrer`, origin-only across origins. */
  readonly referrer?: string;
  /** `complete` and `interrupted` are terminal; a cancelled item the browser still describes says which. */
  readonly state?: string;
  readonly url?: string;
}

/** One download a session still owes the model an answer for: the runtime shape and its record schema. */
export const downloadHoldReportSchema = z.object({
  filename: z.string(),
  /** The browser may have saved it: a refusal must never read as "nothing was written". */
  kept: z.boolean(),
  /** When the hold decided it, so a call can tell its own refusal from an earlier call's. */
  since: z.number(),
  step: downloadStepSchema.optional(),
  tabId: z.number(),
  /** The url the browser named it by, so the approval the report asks for names the same file. */
  url: z.string().optional(),
});

export type DownloadHoldReport = Readonly<
  RequiredUndefined<z.infer<typeof downloadHoldReportSchema>, 'step' | 'url'>
>;

/**
 * What an approval buys. The approval covers one file alone, so a second
 * download during the approved call is decided like any other.
 *
 * An `http(s)` file is identified by its page — origin and pathname — because a
 * page that regenerates a signed link or a counter still downloads the file the
 * human approved. Every other scheme (`blob:`, `data:`) gets a fresh url per
 * click, so it is identified by its scheme and file name.
 */
export const downloadTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scheme'), name: z.string().optional(), scheme: z.string() }),
  z.object({ kind: z.literal('url'), page: z.string().optional(), url: z.string() }),
  /** One url alone, never its page: a refusal whose own file is unknown arms only the file the browser named. */
  z.object({ kind: z.literal('exact'), url: z.string() }),
]);

export type DownloadTarget = Readonly<z.infer<typeof downloadTargetSchema>>;

/**
 * A session's approval. `armed` while its token lives — a human may take a
 * minute to answer — and `spent` once the one file it bought has landed, which
 * is what refuses a second file from the same gesture.
 */
export const approvalNeedSchema = z.discriminatedUnion('kind', [
  z.object({
    expiresAt: z.number(),
    kind: z.literal('armed'),
    session: z.string(),
    step: downloadStepSchema.optional(),
    tabId: z.number(),
    target: downloadTargetSchema,
  }),
  z.object({
    filename: z.string(),
    itemId: z.number(),
    kind: z.literal('spent'),
    session: z.string(),
    step: downloadStepSchema.optional(),
    tabId: z.number(),
    target: downloadTargetSchema,
  }),
]);

export type ApprovalNeed = Readonly<RequiredUndefined<z.infer<typeof approvalNeedSchema>, 'step'>>;

/** Why the hold cannot prove a file is gone: the report then says it may have been saved. */
export type EscapedReason = 'cancel-failed' | 'complete' | 'unobserved';

/**
 * A download attributed to an agent tab whose decision is in flight: Chrome holds the item until `suggest` runs, so
 * the item id is always known and every later state is reached from here.
 */
export interface HeldDownload {
  readonly filename: string;
  readonly itemId: number;
  readonly kind: 'held';
  readonly need: ApprovalNeed;
  readonly since: number;
  readonly tabId: number;
  readonly url: string | undefined;
}

/**
 * One download the hold is deciding. Every state carries the need its token
 * carries, so the need lives exactly as long as the token does and nothing
 * outlives it into a later session.
 */
export type TrackedDownload =
  | HeldDownload
  /** Approved: the need is spent and `suggest` let the file land. */
  | {
      readonly filename: string;
      readonly itemId: number;
      readonly kind: 'allowed';
      readonly need: ApprovalNeed;
      readonly since: number;
      readonly tabId: number;
      readonly url: string | undefined;
    }
  /** Refused before `suggest`: the cancel resolved and no file can be renamed into place. */
  | {
      readonly filename: string;
      readonly itemId: number;
      readonly kind: 'blocked';
      readonly need: ApprovalNeed;
      readonly since: number;
      readonly tabId: number;
      readonly url: string | undefined;
    }
  /**
   * Not provably stopped: the cancel threw, the item had already completed, the
   * browser could not describe it, or an announcement no item ever claimed.
   * Reported as "may have been saved".
   */
  | {
      readonly filename: string;
      readonly itemId: number | undefined;
      readonly kind: 'escaped';
      readonly need: ApprovalNeed;
      readonly reason: EscapedReason;
      readonly since: number;
      readonly tabId: number;
      readonly url: string | undefined;
    };

/** What the listener answers Chrome: `suggest` exactly once, and whether the answer is deferred. */
export type SuggestFilename = (override?: { readonly filename?: string }) => void;

/** One agent tab the hold may attribute a download to: the runtime shape and its record schema. */
export const downloadHoldTabSchema = z.object({
  /** The page it is on, for the referrer comparison. */
  page: z.string(),
  session: z.string(),
  /** The download-capable step that last ran on it: what a refusal names and its token binds. */
  step: downloadStepSchema.optional(),
  tabId: z.number(),
});

export type DownloadHoldTab = Readonly<
  RequiredUndefined<z.infer<typeof downloadHoldTabSchema>, 'step'>
>;

/**
 * What a call has seen of a download, as one state rather than a pair of flags.
 * - `download`: something the call can name said a file started — the tab's announcement, or a load the browser
 *   answered as a file.
 * - `pending`: a Document the call started has no answer from the browser yet. It may become a file, so a call may
 *   not answer `no_sign` while one is outstanding: a click's attachment response arrives a few milliseconds after the
 *   click returned, and a settle that gave up before then answered "nothing happened" for a file it had just saved.
 * - `none`: nothing of the call's can still become a file.
 */
export type DownloadSign = 'download' | 'none' | 'pending';

/**
 * How a call's settle ends, as one state rather than a pair of flags:
 * - `no_sign`: nothing suggested a download, so the call answered after the short grace.
 * - `waiting_for_item`: a download started and no item was decided inside the bound; the file may exist.
 * - `decided`: the hold decided the item, and its report is what the call answers with.
 */
export type DownloadSettle = 'decided' | 'no_sign' | 'waiting_for_item';

/** How long one call waits for its own download's decision after the tool answered. */
export interface SettleWindow {
  /** The call's own start: a decision older than this belongs to a call already answered. Only the filter. */
  readonly since: number;
  /** How long to wait for a sign at all, measured from the settle: only a call with nothing pending pays it. */
  readonly graceMs: number;
  /** What the call has seen so far: the sign, a Document of its own still outstanding, or nothing. */
  readonly sign: () => DownloadSign;
  /** How long to wait for the call's decision, measured from the settle's own entry: never `since + timeoutMs`. */
  readonly timeoutMs: number;
}

export interface DownloadHold {
  /** The browser announced a download on an agent tab; it may arrive before or after its item. */
  readonly announce: (download: DownloadHoldAnnouncement) => void;
  /** Arms the need a redeemed step token carries, replacing the session's earlier one. */
  readonly arm: (need: ApprovalNeed) => void;
  readonly closeSession: (session: string) => void;
  /** The reports this session owes, drained: a refused file is named once, on the session's next call. */
  readonly drain: (session: string) => readonly DownloadHoldReport[];
  /** Waits for hydration and every mirror write queued so far to settle, when the hold persists one. */
  readonly flush?: () => Promise<void>;
  /** The permanent `onDeterminingFilename` listener, as Chrome calls it. */
  readonly handle: (item: DownloadHoldItem, suggest: SuggestFilename) => boolean;
  /** The session's live approval: `armed` until a download spends it, `spent` for good. */
  readonly needOf: (session: string) => ApprovalNeed | undefined;
  /**
   * Waits, at most the window's bounds, for the downloads this call started to be
   * decided: the call then reads its own answer instead of racing it. A call with
   * no sign answers after the short grace; a signed one waits for its item.
   */
  readonly settle: (session: string, window: SettleWindow) => Promise<DownloadSettle>;
  /**
   * Registers an agent tab, or refreshes its page and step. `{ detach: tabId }`
   * forgets the tab and clears its announcements, settled files, and navigation
   * expectation.
   */
  readonly tab: (input: DownloadHoldTab | { readonly detach: number }) => void;
  /**
   * Records the navigation a call is about to send on its tab, before it is sent:
   * an item that arrives with no referrer and no announcement is that call's
   * file only while its expectation is live. Every other empty-referrer item
   * stays foreign, so a user's own download is never claimed.
   */
  readonly navigate: (navigation: DownloadHoldNavigation) => void;
  /** One item's decision, for a test or a diagnostic that holds nothing else. */
  readonly tracked: (itemId: number) => TrackedDownload | undefined;
}

/** How long an unattributable download is held for a CDP announcement. Well under Chrome's 15 s release. */
export const ATTRIBUTION_WAIT_MS = 250;

/** How long an announcement waits for the item that claims it before it is reported as possibly saved. */
export const TRIPWIRE_MS = 1500;

/**
 * How long a settling call that already has a decision keeps listening for the gesture's other files. One click
 * that hands the browser two attachments produces two items milliseconds apart, and the first refusal must not end
 * the call: the sibling's own refusal belongs to that call, not to whichever call happens to come next.
 */
export const SETTLE_QUIET_MS = 400;

/**
 * Retained for callers that import it; settle grace is configured through
 * `SettleWindow.graceMs` rather than this constant.
 */
export const DOWNLOAD_SIGN_GRACE_MS = 30;

/** How long an announcement stays claimable by a late item. */
const ANNOUNCEMENT_TTL_MS = 5000;

const HOLD_POLL_MS = 10;

/**
 * Short windows for a test that runs on real timers: production leaves them unset and pays the constants above.
 * A function resolves per use so a test may switch to fake timers and keep the production windows it advances.
 */
export interface DownloadHoldTimings {
  readonly announcementTtlMs?: number;
  readonly attributionWaitMs?: number;
  readonly holdPollMs?: number;
  readonly settleQuietMs?: number;
  readonly tripwireMs?: number;
}

/** The page identity two urls are compared by: `origin` plus `pathname`. */
const pageOf = (url: string | undefined): string | undefined => {
  try {
    const parsed = new URL(url ?? '');

    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
};

/** The origin a url names: what an origin-only referrer can still be compared by. */
const originOf = (url: string | undefined): string | undefined => {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return undefined;
  }
};

/**
 * Whether a url carries nothing but its origin. A cross-origin attachment's referrer is origin-only under Chrome's
 * default `strict-origin-when-cross-origin` policy: the path was withheld from the request, not never there.
 */
const isOriginOnly = (url: string | undefined): boolean => {
  try {
    const parsed = new URL(url ?? '');

    return parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
  } catch {
    return false;
  }
};

/** What separates a downloaded file's path from its name: Windows reports backslashes, and a path is never shown. */
export const DOWNLOAD_PATH_SEPARATOR = /[/\\]/u;

/** The file name a url asks for: its path's last non-empty segment, decoded. */
const requestedName = (url: string | undefined): string | undefined => {
  try {
    const last = new URL(url ?? '').pathname.split('/').findLast(Boolean);

    return last === undefined || last === '' ? undefined : decodeURIComponent(last);
  } catch {
    return undefined;
  }
};

const schemeOf = (url: string | undefined): string | undefined => {
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(url ?? '')?.[1];

  return scheme === undefined ? undefined : scheme.toLowerCase();
};

/** The target a refused step's download had: what its approval buys. */
export const targetOf = (url: string): DownloadTarget => {
  const scheme = schemeOf(url);

  return scheme === 'http' || scheme === 'https'
    ? { kind: 'url', page: pageOf(url), url }
    : { kind: 'scheme', name: requestedName(url), scheme: scheme ?? '' };
};

/** The name a download would have on disk, from the announcement or from the url it came from. */
const nameOfItem = (
  item: Pick<DownloadHoldItem, 'filename' | 'finalUrl' | 'url'>,
  announcement: { readonly suggestedFilename?: string } | undefined
): string => {
  const fromItem =
    item.filename === undefined || item.filename === ''
      ? undefined
      : item.filename.split(DOWNLOAD_PATH_SEPARATOR).findLast(segment => segment !== '');
  const candidate =
    announcement?.suggestedFilename ??
    fromItem ??
    requestedName(item.url) ??
    requestedName(item.finalUrl);

  return candidate === undefined || candidate === '' ? 'the downloaded file' : candidate;
};

/** The names a download can carry on disk: its requested name, the announced name, and its final name. */
const namesOfItem = (
  item: Pick<DownloadHoldItem, 'filename' | 'finalUrl' | 'url'>,
  announcement: { readonly suggestedFilename?: string } | undefined
): readonly string[] => {
  const fromItem =
    item.filename === undefined || item.filename === ''
      ? undefined
      : item.filename.split(DOWNLOAD_PATH_SEPARATOR).findLast(segment => segment !== '');
  const names = [
    requestedName(item.url),
    requestedName(item.finalUrl),
    announcement?.suggestedFilename,
    fromItem,
  ];

  return names.filter((name): name is string => name !== undefined && name !== '');
};

/** Whether this download is the file a target names. */
export const downloadTargetMatches = (
  target: DownloadTarget,
  item: Pick<DownloadHoldItem, 'filename' | 'finalUrl' | 'url'>,
  announcement?: { readonly suggestedFilename?: string }
): boolean => {
  if (target.kind === 'exact') {
    return item.url === target.url;
  }

  if (target.kind === 'url') {
    const url = item.url === undefined || item.url === '' ? undefined : item.url;

    return (
      url !== undefined &&
      (url === target.url || (target.page !== undefined && pageOf(url) === target.page))
    );
  }

  if ((schemeOf(item.url) ?? schemeOf(item.finalUrl)) !== target.scheme) {
    return false;
  }

  return target.name === undefined || namesOfItem(item, announcement).includes(target.name);
};

/** Whether an armed approval's token has expired at `at`; a spent approval stays spent. */
export const approvalNeedExpired = (need: ApprovalNeed, at: number): boolean =>
  need.kind === 'armed' && need.expiresAt <= at;

/** The spent form of an approval: the one item it bought is recorded, and nothing else may pass. */
export const spentApprovalNeed = (
  need: ApprovalNeed,
  itemId: number,
  filename: string
): ApprovalNeed => ({
  filename,
  itemId,
  kind: 'spent',
  session: need.session,
  step: need.step,
  tabId: need.tabId,
  target: need.target,
});

/** Whether this download is the one item the approval admits: an armed need expires, a spent one names its item. */
export const approvalNeedAdmitsItem = (
  need: ApprovalNeed,
  item: Pick<DownloadHoldItem, 'finalUrl' | 'filename' | 'id' | 'url'> & {
    readonly tabId?: number | undefined;
  },
  options: {
    readonly announcement?: { readonly suggestedFilename?: string } | undefined;
    readonly at?: number;
  } = {}
): boolean => {
  const at = options.at ?? Date.now();

  if (approvalNeedExpired(need, at)) {
    return false;
  }

  if (need.kind === 'spent') {
    return item.id === need.itemId;
  }

  return (
    (item.tabId === undefined || item.tabId === need.tabId) &&
    downloadTargetMatches(need.target, item, options.announcement)
  );
};

/** Whether an armed approval names this url before the browser creates its item. */
export const approvalNeedMatchesUrl = (
  need: ApprovalNeed,
  url: string,
  options: {
    readonly announcement?: { readonly suggestedFilename?: string } | undefined;
    readonly at?: number;
    readonly tabId: number;
  }
): boolean => {
  const at = options.at ?? Date.now();

  return (
    !approvalNeedExpired(need, at) &&
    need.tabId === options.tabId &&
    (need.kind === 'armed' ||
      options.announcement?.suggestedFilename === undefined ||
      options.announcement.suggestedFilename === need.filename) &&
    downloadTargetMatches(need.target, { url }, options.announcement)
  );
};

/** The session's live approval, with the same expiry and spend rules as the hold. */
export interface ApprovalNeedStore {
  readonly arm: (need: ApprovalNeed) => void;
  readonly clear: (session: string) => void;
  readonly clearTab: (tabId: number) => void;
  readonly needOf: (session: string) => ApprovalNeed | undefined;
  readonly spend: (session: string, itemId: number, filename: string) => ApprovalNeed | undefined;
}

export const createApprovalNeedStore = ({
  now = Date.now,
}: { readonly now?: () => number } = {}): ApprovalNeedStore => {
  const needs = new Map<string, ApprovalNeed>();
  const needOf = (session: string): ApprovalNeed | undefined => {
    const need = needs.get(session);

    if (need === undefined) {
      return undefined;
    }

    if (approvalNeedExpired(need, now())) {
      needs.delete(session);

      return undefined;
    }

    return need;
  };

  return {
    arm: need => {
      needs.set(need.session, need);
    },
    clear: session => {
      needs.delete(session);
    },
    clearTab: tabId => {
      for (const [session, need] of needs) {
        if (need.tabId === tabId) {
          needs.delete(session);
        }
      }
    },
    needOf,
    spend: (session, itemId, filename) => {
      const need = needOf(session);

      if (need === undefined || need.kind !== 'armed') {
        return;
      }

      const spent = spentApprovalNeed(need, itemId, filename);

      needs.set(session, spent);

      return spent;
    },
  };
};

/** What one read of an item's state said: `unknown` is a browser that could not answer, never "no file". */
type ItemLookup =
  | { readonly item: DownloadHoldItem; readonly kind: 'found' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unknown' };

/** What a download's own fields alone say. `wait` is one nothing has attributed yet. */
type Attribution =
  | { readonly kind: 'foreign' }
  | { readonly kind: 'owned'; readonly tabId: number }
  | { readonly kind: 'wait' };

/** One announcement waiting for the item that claims it: `claimed` flips once an item takes it. */
type OpenAnnouncement = DownloadHoldAnnouncement & {
  claimed: boolean;
  readonly startedAt: number;
  /**
   * A file the tab settled already took this announcement as its own late event. It can be a repeat's instead, and
   * a repeat that hides its referrer has no other tie to the tab, so for a moment the repeat's item can claim it.
   */
  readonly swallowed: boolean;
};

/**
 * A file this hold already decided on a tab, remembered by the download it was. Chrome raises
 * `downloadWillBegin` before the item for an attachment whose response is already in flight, but after it when the
 * response only becomes a file later: that announcement names a download this tab has settled, never a new one.
 *
 * The identity is the exact url the browser named, never the page: one page downloads `report.txt` again on every
 * click, and a page that regenerates its link (`?click=2`) is a second download of a file the hold has not decided.
 */
interface SettledFile {
  /** Chrome's identity for the download, once an announcement named it: another guid is another download. */
  readonly guid?: string | undefined;
  /** The url the browser named for the item, exactly: the one identity an announcement and an item share. */
  readonly url: string;
  /** When the hold decided it, so only an announcement that arrives afterwards can be that late arrival. */
  readonly since: number;
}

/**
 * A navigation the runtime itself sent on an agent tab, registered before it is
 * sent: the one tie an item needs when the browser reports no referrer and
 * announces nothing. A browser-initiated navigation of a top-level document —
 * `browser_navigate`, `browser_navigate_back`, a `browser_tabs new` — issues no
 * `Referer` and, on real Chrome, no `Page.downloadWillBegin` either, so an
 * attachment it loads is otherwise indistinguishable from a user's own file.
 */
export interface DownloadHoldNavigation {
  /** The call that sent it: what a report inside its window belongs to. */
  readonly attempt: string;
  readonly session: string;
  readonly tabId: number;
  /** The url the runtime asked for, before any redirect: compared by page identity. */
  readonly url: string;
  /** When the expectation ends: the call's own settle window plus the attribution bound. */
  readonly until: number;
}

export const createDownloadHold = ({
  cancel,
  now = Date.now,
  onReport,
  onSpent,
  search,
  timings,
}: {
  readonly cancel: (itemId: number) => Promise<void>;
  readonly now?: () => number;
  /** Called once per report as it is queued, so a worker that sleeps before the next call does not lose it. */
  readonly onReport?: ((report: DownloadHoldReport, session: string) => void) | undefined;
  /** Called the moment an armed approval is spent, so a record keeps the one file it bought spent across a restart. */
  readonly onSpent?: ((need: ApprovalNeed) => void) | undefined;
  readonly search?: ((itemId: number) => Promise<readonly DownloadHoldItem[]>) | undefined;
  readonly timings?: (() => DownloadHoldTimings | undefined) | undefined;
}): DownloadHold => {
  const timingOf = <Key extends keyof DownloadHoldTimings>(key: Key, fallback: number): number => {
    const overrides = timings?.();
    const value = overrides?.[key];

    return value ?? fallback;
  };
  const needs = new Map<string, ApprovalNeed>();
  const tracked = new Map<number, TrackedDownload>();
  const owed = new Map<string, DownloadHoldReport[]>();
  /** Live agent tabs, by id: the page each one is on, its session, and the step that last ran there. */
  const tabs = new Map<number, DownloadHoldTab>();
  /** Announcements no item has claimed yet, per tab: what a held download is matched against. */
  const announcements = new Map<number, OpenAnnouncement[]>();
  /** The navigation each tab's live call is sending, by tab id: the tie an unreferred item needs. */
  const navigations = new Map<number, DownloadHoldNavigation>();
  /** The announcements a tripwire watches, so one announcement is reported at most once. */
  const watched = new Set<string>();
  /** The files each tab has already had decided, by the url the browser named: what a late announcement belongs to. */
  const settledFiles = new Map<number, SettledFile[]>();
  /** Calls waiting for an announcement that may name their item's tab. */
  const announcementWaiters = new Set<() => void>();
  /** Calls waiting for a decision or deadline to change what their settle sees. */
  const settleWaiters = new Set<() => void>();

  /** Wakes every waiter in the set; each waiter removes itself as it wakes. */
  const wakeWaiters = (waiters: Set<() => void>): void => {
    for (const wake of waiters) {
      wake();
    }
  };

  /** Waits until either a waiter event wakes this call or the exact deadline arrives. */
  const waitForWake = (waiters: Set<() => void>, milliseconds: number): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const finish = (): void => {
      clearTimeout(timer);
      waiters.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, Math.max(0, milliseconds));

    waiters.add(finish);

    return promise;
  };

  const announcementKey = (download: DownloadHoldAnnouncement): string =>
    download.guid === undefined || download.guid === ''
      ? `${String(download.tabId)}|${download.url ?? ''}`
      : `guid:${download.guid}`;

  /** Queues one report, once: the same file is never named twice, but one that may be saved is never read as stopped. */
  const report = (state: TrackedDownload): void => {
    const { session } = state.need;
    const existing = owed.get(session) ?? [];
    const next: DownloadHoldReport = {
      filename: state.filename,
      kept: state.kind === 'escaped',
      since: state.since,
      step: state.need.step,
      tabId: state.tabId,
      url: state.url,
    };

    const queued = existing.find(
      entry => entry.filename === next.filename && entry.tabId === next.tabId
    );

    if (queued !== undefined && (queued.kept || !next.kept)) {
      return;
    }

    owed.set(session, [...existing.filter(entry => entry !== queued), next]);
    onReport?.(next, session);
  };

  /**
   * Remembers a file this tab has decided, so a `downloadWillBegin` that names it afterwards is read as that
   * download's own late announcement instead of a second, unobserved file. The url is the identity, exactly: the
   * name is not enough — a page that downloads `report.txt` twice has two files — and the page is not either, since
   * a page that regenerates its link downloads a different file the hold has not decided.
   */
  const noteSettled = (tabId: number, file: SettledFile): void => {
    if (file.url === '') {
      return;
    }

    const live = (settledFiles.get(tabId) ?? []).filter(
      entry => entry.since + timingOf('announcementTtlMs', ANNOUNCEMENT_TTL_MS) >= file.since
    );

    settledFiles.set(tabId, [...live, file]);
  };

  /**
   * Whether this announcement names a download the tab settled already. The ordering says nothing: the browser
   * raises `downloadWillBegin` before the item while the response is in flight and after it when the response only
   * becomes a file later, and either way the announcement is that settled download's own event. A file settled before
   * its announcement has no guid yet, so the first announcement of its url claims it; any other guid is a repeat
   * download of the same url, which is a new file to decide.
   */
  const isSettled = (
    download: DownloadHoldAnnouncement & { readonly startedAt: number }
  ): boolean => {
    const { startedAt, tabId } = download;
    const guid = download.guid === '' ? undefined : download.guid;
    const files = settledFiles.get(tabId) ?? [];
    const near = files.filter(
      entry =>
        entry.url === download.url &&
        Math.abs(startedAt - entry.since) <= timingOf('announcementTtlMs', ANNOUNCEMENT_TTL_MS)
    );

    if (guid === undefined || near.some(entry => entry.guid === guid)) {
      return near.length > 0;
    }

    const unnamed = near.find(entry => entry.guid === undefined);

    if (unnamed === undefined) {
      return false;
    }

    const named: SettledFile = { guid, since: unnamed.since, url: unnamed.url };

    settledFiles.set(
      tabId,
      files.map(entry => (entry === unnamed ? named : entry))
    );

    return true;
  };

  /** The session's approval, dropped once its token's own lifetime is over. */
  const needOf = (session: string): ApprovalNeed | undefined => {
    const need = needs.get(session);

    if (need === undefined) {
      return undefined;
    }

    if (approvalNeedExpired(need, now())) {
      // The token that carried it is gone, so the approval it asked for is gone too.
      needs.delete(session);

      return undefined;
    }

    return need;
  };

  /** Forgets announcements past their window: an item that lands later opens a fresh decision. */
  const pruneAnnouncements = (at: number): void => {
    for (const [tabId, list] of announcements) {
      const live = list.filter(
        entry => entry.startedAt + timingOf('announcementTtlMs', ANNOUNCEMENT_TTL_MS) >= at
      );

      if (live.length === 0) {
        announcements.delete(tabId);
      } else {
        announcements.set(tabId, live);
      }
    }
  };

  /**
   * Whether an item of this url can claim the announcement. A swallowed one waits for its exact url, and only as long
   * as an announcement waits for its item. No tripwire follows it: with no item in that time it was the settled
   * file's own event, and that file is reported already.
   */
  const claimable = (entry: OpenAnnouncement, url: string | undefined): boolean => {
    if (entry.claimed) {
      return false;
    }

    if (entry.swallowed) {
      return (
        url !== undefined &&
        entry.url === url &&
        now() - entry.startedAt <= timingOf('tripwireMs', TRIPWIRE_MS)
      );
    }

    return (
      url === undefined ||
      entry.url === undefined ||
      entry.url === url ||
      pageOf(entry.url) === pageOf(url)
    );
  };

  /** The announcement this item claims, marked claimed: the strongest attribution there is. */
  const claim = (item: DownloadHoldItem, tabId: number): OpenAnnouncement | undefined => {
    const url = item.url === undefined || item.url === '' ? undefined : item.url;
    const open = (announcements.get(tabId) ?? []).filter(entry => claimable(entry, url));
    // The tripwire watches an announcement of its own, so that one goes before a swallowed one.
    const found = open.findLast(entry => !entry.swallowed) ?? open.at(-1);

    if (found !== undefined) {
      found.claimed = true;
    }

    return found;
  };

  /**
   * The agent tab whose page the referrer names, exactly. The page is the
   * document that started the file, so another page of the same origin is
   * another tab's file — the user's own download, in the tab next to the
   * agent's — and claiming it by origin alone would refuse and report it.
   */
  const tabByReferrer = (referrer: string | undefined): number | undefined => {
    const page = pageOf(referrer);

    if (page === undefined) {
      return undefined;
    }

    for (const [tabId, tab] of tabs) {
      if (pageOf(tab.page) === page) {
        return tabId;
      }
    }

    // An origin-only referrer names no page: a cross-origin attachment's document (and a same-origin one, which the
    // Browser also reduces) reports `origin/`, so the page it came from was withheld, not absent. The origin is then
    // The strongest tie there is — and it is enough to fail closed, because the file is attributed to whichever agent
    // Tab shares it rather than saved unanswered.
    const origin = isOriginOnly(referrer) ? originOf(referrer) : undefined;

    if (origin === undefined) {
      return undefined;
    }

    for (const [tabId, tab] of tabs) {
      if (originOf(tab.page) === origin) {
        return tabId;
      }
    }

    return undefined;
  };

  /**
   * The tab whose call is navigating to this item's file: the item's url (or its
   * final url, after redirects) names the page the runtime asked for, or the
   * expectation is live on that tab and the item carries no referrer at all.
   * A url match wins over a merely live expectation: an earlier call's
   * expectation stays live for its settle window, so it would otherwise claim a
   * later call's file on another tab — and name that earlier call's step with it.
   * Only a live expectation can claim an unreferred item, so a user's typed-URL
   * download — no expectation on its tab — still passes as foreign.
   */
  const tabByNavigation = (item: DownloadHoldItem, at: number): number | undefined => {
    const named = pageOf(item.url) ?? pageOf(item.finalUrl);
    const live = [...navigations.entries()].filter(
      ([tabId, navigation]) => navigation.until >= at && tabs.has(tabId)
    );
    const matched = live.find(
      ([, navigation]) => named !== undefined && pageOf(navigation.url) === named
    );

    if (matched !== undefined) {
      return matched[0];
    }

    // An item with no url, or one redirected away from the url the call sent: the newest expectation is the tie.
    const [newest] = live.toSorted((left, right) => right[1].until - left[1].until);

    // An item that carries a referrer is attributed by it, never by an expectation.
    return pageOf(item.referrer) === undefined ? newest?.[0] : undefined;
  };

  /** The tab of an announcement that matches. A swallowed one can be another file's own event, so any tab's live one goes first. */
  const tabAnnouncing = (
    matches: (entry: OpenAnnouncement, tabId: number) => boolean
  ): number | undefined => {
    let swallowedBy: number | undefined = undefined;

    for (const [tabId, list] of announcements) {
      for (const entry of list) {
        if (matches(entry, tabId)) {
          if (!entry.swallowed) {
            return tabId;
          }

          swallowedBy ??= tabId;
        }
      }
    }

    return swallowedBy;
  };

  /**
   * The agent tab whose unclaimed announcement already named this item's url. Only a url the announcement carries
   * counts: an announcement with none would otherwise claim the next item on any tab, and a user's own file would be
   * cancelled and reported as the agent's. A swallowed one can be a settled file's own event, so it only ties an item
   * that has no referrer to name its page.
   */
  const tabByAnnouncement = (item: DownloadHoldItem): number | undefined => {
    const url = item.url === undefined || item.url === '' ? undefined : item.url;

    if (url === undefined) {
      return undefined;
    }

    const referred = pageOf(item.referrer) !== undefined;

    return tabAnnouncing(
      (entry, tabId) =>
        tabs.has(tabId) &&
        entry.url === url &&
        claimable(entry, url) &&
        !(referred && entry.swallowed)
    );
  };

  const classify = (item: DownloadHoldItem): Attribution => {
    if (item.byExtensionId !== undefined) {
      return { kind: 'foreign' };
    }

    // No agent tab is registered: no click of the agent's can be the cause.
    if (tabs.size === 0) {
      return { kind: 'foreign' };
    }

    // The browser named this exact file on an agent tab a moment before the item: owned whichever way the referrer
    // Points, which is what an origin-only or withheld referrer leaves to read.
    const announced = tabByAnnouncement(item);

    if (announced !== undefined) {
      return { kind: 'owned', tabId: announced };
    }

    if (pageOf(item.referrer) === undefined) {
      // No referrer at all: a page with `no-referrer`, or one the browser withheld. The
      // announcement, which Chrome sends a millisecond before the item, is the only tie left —
      // And a navigation this runtime itself sent is the other: the browser reports neither a
      // referrer nor an announcement for it, so the call's own expectation is the only record.
      const owner = tabByNavigation(item, now());

      if (owner !== undefined) {
        return { kind: 'owned', tabId: owner };
      }

      return { kind: 'wait' };
    }

    const tabId = tabByReferrer(item.referrer);

    // A referrer naming no agent tab started this: another page's file, answered at once.
    return tabId === undefined ? { kind: 'foreign' } : { kind: 'owned', tabId };
  };

  /** One read of an item's own state. */
  const lookUp = async (itemId: number): Promise<ItemLookup> => {
    if (search === undefined) {
      return { kind: 'unknown' };
    }

    try {
      const found = (await search(itemId)) ?? [];
      const item = found.find(candidate => candidate.id === itemId);

      return item === undefined ? { kind: 'missing' } : { item, kind: 'found' };
    } catch {
      return { kind: 'unknown' };
    }
  };

  /** Marks the need spent: the approval bought this one item and no other. */
  const spend = (need: ApprovalNeed, itemId: number, filename: string): ApprovalNeed => {
    const spent = spentApprovalNeed(need, itemId, filename);

    needs.set(need.session, spent);
    // The one file the approval bought is spent: a record that keeps the armed need would let a restarted worker
    // Arm the same approval again, and a second file would land without a new human answer.
    onSpent?.(spent);

    return spent;
  };

  /**
   * `held` → `escaped`: the hold cannot prove the file is gone, so the model is told it may exist. The state is
   * returned rather than written: a settling download stays `held` until its report is queued, so a call's settle
   * never reads a verdict the model has not been told yet.
   */
  const escape = (state: TrackedDownload, reason: EscapedReason): TrackedDownload => {
    if (state.kind !== 'held' && state.kind !== 'blocked') {
      return state;
    }

    return {
      filename: state.filename,
      itemId: state.itemId,
      kind: 'escaped',
      need: state.need,
      reason,
      since: state.since,
      tabId: state.tabId,
      url: state.url,
    };
  };

  /** `held` → `allowed`: the need is spent and `suggest` lets the file land under the browser's name. */
  const allow = (state: HeldDownload, suggest: SuggestFilename): void => {
    tracked.set(state.itemId, {
      filename: state.filename,
      itemId: state.itemId,
      kind: 'allowed',
      need:
        state.need.kind === 'spent' ? state.need : spend(state.need, state.itemId, state.filename),
      since: state.since,
      tabId: state.tabId,
      url: state.url,
    });
    wakeWaiters(settleWaiters);
    suggest();
  };

  /**
   * `held` → `blocked`: cancel before `suggest`, confirm the state, then answer Chrome. A cancel that threw, an item
   * the browser had already completed, or one it cannot describe is `escaped` instead: the file may exist, and the
   * report says so.
   *
   * The stopped item is left in the browser's download list, as the runtime's own guard leaves it: the cancel is
   * Chrome's own proof that no file exists, and the user can still see that the attempt was interrupted. The verdict
   * is written last, after its report is queued: a call's settle ends on a settled state, and the call that reads its
   * reports must not find a verdict it was never told about.
   */
  const block = async (state: HeldDownload, suggest: SuggestFilename): Promise<void> => {
    let cancelled = true;

    try {
      await cancel(state.itemId);
    } catch {
      cancelled = false;
    }

    // The browser refused to cancel: the file may exist, and the model is told so before anything else.
    const settled = cancelled ? await settledFor(state) : escape(state, 'cancel-failed');

    // Only after the cancel: `suggest` satisfies "exactly once", and no file can be renamed into place.
    suggest();
    report(settled);
    tracked.set(state.itemId, settled);
    wakeWaiters(settleWaiters);
  };

  /** The state a cancelled item settled into: `blocked`, or `escaped` when the browser says otherwise. */
  const settledFor = async (state: HeldDownload): Promise<TrackedDownload> => {
    const blocked: TrackedDownload = {
      filename: state.filename,
      itemId: state.itemId,
      kind: 'blocked',
      need: state.need,
      since: state.since,
      tabId: state.tabId,
      url: state.url,
    };
    const listed = await lookUp(state.itemId);

    // The browser could not describe the item: the cancel landed, and its file is unproven.
    // An item it says is complete was never stopped, so the report must say it may exist.
    if (listed.kind === 'unknown') {
      return escape(blocked, 'unobserved');
    }

    return listed.kind === 'found' && listed.item.state === 'complete'
      ? escape(blocked, 'complete')
      : blocked;
  };

  /** The armed need a download of this tab and file spends. */
  const armedFor = (
    tab: DownloadHoldTab,
    item: DownloadHoldItem,
    announcement: DownloadHoldAnnouncement | undefined
  ): ApprovalNeed | undefined => {
    const need = needOf(tab.session);

    return need !== undefined &&
      approvalNeedAdmitsItem(need, { ...item, tabId: tab.tabId }, { announcement, at: now() })
      ? need
      : undefined;
  };

  /** What carries a file no approval asked for: the step whose download it is. */
  const ownerOf = (tab: DownloadHoldTab, item: DownloadHoldItem): ApprovalNeed | undefined => {
    const url = item.url === undefined || item.url === '' ? undefined : item.url;

    return url === undefined
      ? undefined
      : {
          expiresAt: now(),
          kind: 'armed',
          session: tab.session,
          step: tab.step,
          tabId: tab.tabId,
          target: targetOf(url),
        };
  };

  /** Waits up to {@link ATTRIBUTION_WAIT_MS} for an announcement to name the item's tab. */
  const waitForAnnouncement = async (item: DownloadHoldItem): Promise<number | undefined> => {
    const url = item.url === undefined || item.url === '' ? undefined : item.url;
    const until = now() + timingOf('attributionWaitMs', ATTRIBUTION_WAIT_MS);

    for (;;) {
      const tabId = tabAnnouncing(entry => claimable(entry, url));

      if (tabId !== undefined) {
        return tabId;
      }

      const remaining = until - now();

      if (remaining <= 0) {
        return undefined;
      }

      // eslint-disable-next-line no-await-in-loop -- an announcement wakes this immediately; the timer is the bound
      await waitForWake(announcementWaiters, remaining);
    }
  };

  /**
   * The decision for one owned download, run while Chrome holds its item: it
   * answers Chrome synchronously when the file is the approved one, and reports
   * whether the answer is still owed when the file has to be cancelled first.
   */
  const decide = (
    item: DownloadHoldItem,
    tab: DownloadHoldTab,
    suggest: SuggestFilename
  ): boolean => {
    const announcement = claim(item, tab.tabId);
    const filename = nameOfItem(item, announcement);
    const url = item.url === undefined || item.url === '' ? undefined : item.url;
    const armed = armedFor(tab, item, announcement);
    const need = armed ?? ownerOf(tab, item);

    if (need === undefined) {
      // Nothing can tell a model about this file, so nothing may hold it: it is the user's.
      suggest();

      return false;
    }

    const state: HeldDownload = {
      filename,
      itemId: item.id,
      kind: 'held',
      need,
      since: now(),
      tabId: tab.tabId,
      url,
    };

    // Remember the file as decided before the async cancel below: the browser can announce the very same
    // download while the cancel is still in flight, and that announcement is this item's own event.
    if (state.url !== undefined) {
      noteSettled(state.tabId, {
        // A swallowed announcement already names another settled file, so this one still takes its own.
        guid:
          announcement?.swallowed === true || announcement?.guid === ''
            ? undefined
            : announcement?.guid,
        since: state.since,
        url: state.url,
      });
    }
    tracked.set(item.id, state);
    wakeWaiters(settleWaiters);

    if (armed === undefined) {
      void block(state, suggest);

      return true;
    }

    allow(state, suggest);

    return false;
  };

  const handle = (item: DownloadHoldItem, suggest: SuggestFilename): boolean => {
    pruneAnnouncements(now());

    const attribution = classify(item);

    if (attribution.kind === 'foreign') {
      suggest();

      return false;
    }

    if (attribution.kind === 'owned') {
      const tab = tabs.get(attribution.tabId);

      if (tab === undefined) {
        suggest();

        return false;
      }

      return decide(item, tab, suggest);
    }

    void (async (): Promise<void> => {
      const tabId = await waitForAnnouncement(item);

      // A download nothing attributed passes once the wait is over: a page with
      // `no-referrer` that is no agent tab's has to stay the user's, untouched. A
      // guarded call's file is announced a millisecond before its item, so it is
      // claimed inside the wait and decided as the agent's.
      if (tabId === undefined) {
        suggest();

        return;
      }

      const tab = tabs.get(tabId);

      if (tab === undefined) {
        suggest();

        return;
      }

      decide(item, tab, suggest);
    })();

    // The answer is owed: Chrome keeps the item un-completed until `suggest` runs below.
    return true;
  };

  /** The tripwire: an announcement no item claims is reported as possibly saved, never as nothing. */
  const watch = (download: DownloadHoldAnnouncement): void => {
    const key = announcementKey(download);

    if (watched.has(key)) {
      return;
    }

    watched.add(key);
    setTimeout(
      () => {
        watched.delete(key);

        const session = tabs.get(download.tabId)?.session;
        const open = announcements
          .get(download.tabId)
          ?.some(entry => !entry.claimed && !entry.swallowed && announcementKey(entry) === key);

        if (session === undefined || open !== true) {
          return;
        }

        // No item ever claimed it: the browser raised the item where this guard could
        // not see it, or never raised one at all. Either way the file may exist.
        const need = needOf(session) ?? {
          expiresAt: now(),
          kind: 'armed' as const,
          session,
          step: tabs.get(download.tabId)?.step,
          tabId: download.tabId,
          target: targetOf(download.url ?? ''),
        };

        report({
          filename:
            download.suggestedFilename ?? requestedName(download.url) ?? 'the downloaded file',
          itemId: undefined,
          kind: 'escaped',
          need,
          reason: 'unobserved',
          since: now(),
          tabId: download.tabId,
          url: download.url,
        });
      },
      timingOf('tripwireMs', TRIPWIRE_MS)
    );
  };

  return {
    announce: download => {
      const list = announcements.get(download.tabId);
      // A browser that names no time still named the file now: without a stamp the pruner
      // Would take it for an ancient announcement and drop it before its item could claim it.
      const startedAt = download.startedAt ?? now();
      // Chrome names an attachment's download before its item while the response is in flight, and after it when the
      // Response only becomes a file later. An announcement that names a download this tab already settled is that
      // download's own event: it is nothing to watch, and the tripwire must not report a file the hold already
      // answered for. The url decides it exactly; a page that downloads the same name again is a new download.
      const swallowed = isSettled({ ...download, startedAt });
      const entry: OpenAnnouncement = { ...download, claimed: false, startedAt, swallowed };

      // An announcement only says where a click's file is going: the item is the only
      // thing decided, so an announcement never spends a need by itself.
      if (list === undefined) {
        announcements.set(download.tabId, [entry]);
      } else {
        list.push(entry);
      }

      wakeWaiters(announcementWaiters);

      if (!swallowed) {
        wakeWaiters(settleWaiters);
        watch(entry);
      }
    },
    arm: need => {
      needs.set(need.session, need);
    },
    closeSession: session => {
      needs.delete(session);
      owed.delete(session);

      for (const [tabId, tab] of tabs) {
        if (tab.session === session) {
          tabs.delete(tabId);
          announcements.delete(tabId);
          settledFiles.delete(tabId);
          navigations.delete(tabId);
        }
      }

      let changed = false;

      for (const [itemId, state] of tracked) {
        if (state.need.session === session) {
          tracked.delete(itemId);
          changed = true;
        }
      }

      if (changed) {
        wakeWaiters(settleWaiters);
      }
    },
    drain: session => {
      const reports = owed.get(session) ?? [];

      owed.delete(session);

      // A decided item is remembered until its report is read: a diagnostic reads
      // the states, and a session that has read its reports needs nothing more.
      let changed = false;

      for (const [itemId, state] of tracked) {
        if (state.need.session === session && state.kind !== 'held') {
          tracked.delete(itemId);
          changed = true;
        }
      }

      if (changed) {
        wakeWaiters(settleWaiters);
      }

      return reports;
    },
    handle,
    navigate: navigation => {
      navigations.set(navigation.tabId, navigation);
    },
    needOf,
    settle: async (session, window) => {
      // The wait is measured from this settle, never from the call's start: a tool slower than the bound would
      // Otherwise reach its own settle with the deadline already past, and answer over an item still in flight.
      const until = now() + window.timeoutMs;
      // The grace is measured from this settle: the tab's announcement lands after the tool answered, and a grace
      // Spent before the settle began would miss it. Nothing is released early while the call still has a Document.
      const graceUntil = now() + window.graceMs;
      /** Whether the browser announced a file for this call: the item then exists a moment later. */
      let signed = false;
      /** When this call's decided set last grew: the gesture's next item restarts the quiet window. */
      let decidedAt: number | undefined = 0;
      let decidedSeen = '';

      for (;;) {
        let stateCount = 0;
        let decidedCount = 0;
        let signature = '';

        for (const one of tracked.values()) {
          if (one.need.session === session && one.since >= window.since) {
            stateCount += 1;

            if (one.kind !== 'held') {
              decidedCount += 1;
              const entry = `${String(one.itemId)}:${one.kind}`;
              signature = signature === '' ? entry : `${signature},${entry}`;
            }
          }
        }

        if (signature !== decidedSeen) {
          decidedSeen = signature;
          decidedAt = decidedCount === 0 ? undefined : now();
        }

        const at = now();
        // One gesture can hand the browser several files: a decision that stopped the first is not the whole answer
        // While the click's other item is still on its way, so the call keeps listening until the gesture has been
        // Quiet for the window, or the call's own bound is spent.
        const quiet =
          decidedAt !== undefined && at - decidedAt >= timingOf('settleQuietMs', SETTLE_QUIET_MS);

        if (decidedCount > 0 && decidedCount === stateCount && (at >= until || quiet)) {
          return 'decided';
        }

        let sign: DownloadSign = 'none';

        if (stateCount === 0 && !signed) {
          sign = window.sign();

          // A download started: the browser creates the item a moment after it announces the file, so the call
          // Waits for that item instead of answering before it exists.
          if (sign === 'download') {
            signed = true;
          }
        }

        if (at >= until) {
          // A decision this call owns is its answer; an item of its own it could not decide, or a file the browser
          // Announced and never created, may exist; nothing at all is a call that started no download.
          if (decidedCount > 0) {
            return 'decided';
          }

          return stateCount > 0 || signed ? 'waiting_for_item' : 'no_sign';
        }

        // An item of this call exists and its decision is not written yet: the call may not answer over it, however
        // The announcement fared — the item itself is proof the browser started the file.
        if (stateCount === 0 && !signed && sign !== 'pending' && at >= graceUntil) {
          return 'no_sign';
        }

        let delay = until - at;

        if (decidedCount > 0 && decidedCount === stateCount && decidedAt !== undefined) {
          delay = Math.min(delay, decidedAt + timingOf('settleQuietMs', SETTLE_QUIET_MS) - at);
        } else if (stateCount === 0 && !signed) {
          if (graceUntil > at) {
            delay = Math.min(delay, graceUntil - at);
          } else if (sign === 'pending') {
            // An external Document is still answering: re-check its sign on a bounded cadence until the deadline.
            delay = Math.min(delay, timingOf('holdPollMs', HOLD_POLL_MS));
          }
        }

        // eslint-disable-next-line no-await-in-loop -- decisions and announcements wake this; the timer is the next deadline
        await waitForWake(settleWaiters, delay);
      }
    },
    tab: input => {
      if ('detach' in input) {
        announcements.delete(input.detach);
        settledFiles.delete(input.detach);
        tabs.delete(input.detach);
        navigations.delete(input.detach);

        for (const [session, need] of needs) {
          if (need.tabId === input.detach) {
            needs.delete(session);
          }
        }

        return;
      }

      tabs.set(input.tabId, input);
    },
    tracked: itemId => tracked.get(itemId),
  };
};
