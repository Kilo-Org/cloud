import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import { i18n } from '@/i18n';
import { CLOUD_AGENT_CONNECTION_ID } from '@/lib/active-sessions-live';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatClockTime, formatNumber, formatPrefixedUsd } from '@/lib/format';
import { type StoredSession } from '@/lib/hooks/use-agent-sessions';
import { isUnknownOrigin, platformLabel, remoteAgentState } from '@/lib/platform-label';
import { parseTimestamp, timeAgo } from '@/lib/utils';
import { classifySessionCostShape } from './session-cost-shape';

/**
 * One stored-history section. A stored session that is also live still
 * appears in its section; the stored list is rendered as-is.
 */
export type SessionSection = {
  title: string;
  data: StoredSession[];
  /** The zone this section's day boundary was computed in, so a row under it
   * names the same day the heading does. */
  timeZone: string;
  /** The shared local calendar day of the grouping clock, so each row under
   * this heading reuses it instead of recomputing it. */
  todayIndex?: number;
};

/**
 * Spoken heading for one session-list section: the day label with the number of
 * sessions under it, counted in the active language. The visible row keeps the
 * label and a bare numeral apart, so this is the one string that ties the count
 * to what it counts.
 */
export function sessionSectionAccessibilityLabel(title: string, count: number): string {
  return i18n.t('agents.sessionList.sectionAccessibility', {
    title,
    count,
    displayCount: formatNumber(count, i18n.language),
  });
}

export {
  expandPlatformFilter,
  knownPlatformBucket,
  normalisePlatformSelection,
  PLATFORM_FILTERS,
} from '@kilocode/app-shared/platforms';

/** One repository the session filters can select. */
export type ProjectFilterOption = {
  gitUrl: string;
  displayName: string;
};

// Live-session refreshes rebuild filter options from the same repository URLs
// on every heartbeat. Keep both the parsed display label and its locale-folded
// key bounded, expiring, and least-recently-used, so a refresh only folds the
// cached label again when the language changes.
const PROJECT_OPTION_CACHE_MAX_SIZE = 1000;
const PROJECT_OPTION_CACHE_TTL_MS = 5 * 60_000;

type ProjectOptionCacheEntry = {
  displayName: string;
  key?: string;
  keyLanguage?: string;
  expiresAt: number;
};

const projectOptionCache = new Map<string, ProjectOptionCacheEntry>();

/** Drop every cached repository display label and filter key. */
export function clearProjectOptionCache(): void {
  projectOptionCache.clear();
}

function projectOptionEntry(gitUrl: string, now: number): ProjectOptionCacheEntry {
  const existing = projectOptionCache.get(gitUrl);
  if (existing && existing.expiresAt > now) {
    // Reinsert so the map's iteration order stays least-recently-used first.
    projectOptionCache.delete(gitUrl);
    projectOptionCache.set(gitUrl, existing);
    return existing;
  }
  projectOptionCache.delete(gitUrl);
  const entry: ProjectOptionCacheEntry = {
    displayName: formatGitUrlProject(gitUrl),
    expiresAt: now + PROJECT_OPTION_CACHE_TTL_MS,
  };
  projectOptionCache.set(gitUrl, entry);
  while (projectOptionCache.size > PROJECT_OPTION_CACHE_MAX_SIZE) {
    const oldest = projectOptionCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    projectOptionCache.delete(oldest);
  }
  return entry;
}

/**
 * Visible label for a repository filter option, reused from the bounded cache
 * so building options does not parse the same URL a second time.
 */
export function projectOptionDisplayName(gitUrl: string): string {
  return projectOptionEntry(gitUrl, Date.now()).displayName;
}

/**
 * Identity of a repository filter option: the visible label, trimmed and
 * case-folded. Two git URLs (https vs ssh, a `.git` suffix, host case) that
 * `formatGitUrlProject` renders identically share one key, so the filter sheet
 * offers them as a single row and one stored URL matches every row the merged
 * option covers. Case-folds with the active locale (bare `toLowerCase()` is
 * banned by `src/lib/case-guard.test.ts`); both sides of every comparison are
 * folded in the same locale, so the key stays a stable comparison key. A
 * language change re-folds the cached label without reparsing the URL.
 */
export function projectOptionKey(gitUrl: string): string {
  const entry = projectOptionEntry(gitUrl, Date.now());
  const language = i18n.language;
  if (entry.key === undefined || entry.keyLanguage !== language) {
    entry.key = entry.displayName.trim().toLocaleLowerCase(language);
    entry.keyLanguage = language;
  }
  return entry.key;
}

/**
 * Relative-time label for a row's meta line. `nowMs` is the caller's sampled
 * clock so a memoized row can pass the tick that re-rendered it instead of
 * reading `Date.now()` behind the memo (see `useNowTicker`); omitted, the
 * formatter reads the current time.
 */
export function formatMeta(timestamp: string | null | undefined, nowMs?: number): string {
  const date = parseTimestamp(timestamp);
  return Number.isNaN(date.getTime())
    ? ''
    : timeAgo(date, undefined, nowMs).toLocaleUpperCase(i18n.language);
}

/**
 * Time of day of a row's own timestamp, in the active language
 * (e.g. `"9:00 AM"`), for a label that carries no relative day.
 *
 * Returns `null` when the timestamp does not parse, so a caller shows nothing
 * rather than an `"Invalid Date"` or a midnight the record never held.
 */
function clockTime(timestamp: string | null | undefined): string | null {
  const date = parseTimestamp(timestamp);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return formatClockTime(date, i18n.language);
}

/**
 * Clock time of a scheduled session's wake, for the `SCHEDULED · <wake>`
 * eyebrow. `null` when the timestamp does not parse, so a missing or garbage
 * `scheduledAt` shows the `SCHEDULED` label with no time; the caller appends
 * the value only when it is non-null.
 */
export function formatScheduledWake(at: string): string | null {
  return clockTime(at);
}

/**
 * The one place a visible session cost decides its digits: whole cents need
 * two decimals, fractional cents need four, and the omit band shows nothing.
 * The bands come from the shared cost-shape classifier so speech and visuals
 * switch at the same boundary. `null` means the surface shows no cost at all.
 */
function visibleCostAmount(
  microdollars: number | null | undefined
): { usd: number; fractionDigits: number } | null {
  const shape = classifySessionCostShape(microdollars);
  if (shape.kind === 'omit') {
    return null;
  }
  return {
    usd: shape.usd,
    fractionDigits: shape.kind === 'whole-cents' ? 2 : 4,
  };
}

/**
 * One visible cost in the canonical shape: the sign leads the digits in every
 * language, the digits, their separators and the minus glyph stay the
 * language's own, and the whole run is wrapped in a left-to-right isolate
 * (U+2066 … U+2069) because `$` is a neutral character a right-to-left
 * paragraph would otherwise move behind the number.
 */
function prefixedVisibleCost(
  microdollars: number | null | undefined,
  locale: string = i18n.language
): string | null {
  const amount = visibleCostAmount(microdollars);
  if (amount === null) {
    return null;
  }
  return isolateLtrBidiText(
    formatPrefixedUsd(amount.usd, locale, {
      minimumFractionDigits: amount.fractionDigits,
      maximumFractionDigits: amount.fractionDigits,
    })
  );
}

/**
 * Canonical visible cost for every mobile session surface (list row, detail
 * header, context sheet total).
 *
 * Returns `null` whenever the surface should not display a cost — caller
 * omits the segment/row entirely. Inputs that are `null`, `undefined`, zero,
 * non-positive, or not finite all collapse to `null`.
 *
 * Conversion: microdollars → USD. At or above half a cent (`>= 5000` µ$),
 * two-decimal dollars (e.g. `$0.01`, `$1.23`). Below half a cent, four
 * decimals (e.g. `$0.0031`); values that would render `$0.0000` (1..49 µ$)
 * are omitted instead of a false zero.
 *
 * The string carries the sign in front of the digits in every language, so a
 * right-to-left locale reads the same `$0.0005` the rest of the screen paints
 * rather than its own suffix shape (`0.0005 $`). The digits, their separators
 * and the minus glyph stay the language's own, and the run is wrapped in an
 * LTR isolate (U+2066 … U+2069) because `$` is a neutral character an RTL
 * paragraph would otherwise move behind the number.
 */
export function formatSessionTotalCost(
  microdollars: number | null | undefined,
  locale: string = i18n.language
): string | null {
  return prefixedVisibleCost(microdollars, locale);
}

/**
 * The header pill's cost slot: the same canonical string as
 * `formatSessionTotalCost` (sign in front of the digits in every language, the
 * digits and separators the language's own, the run in an LTR isolate), kept
 * as its own slot-named export so the pill names the value it shows.
 */
export function formatSessionCostBadge(
  microdollars: number | null | undefined,
  locale: string = i18n.language
): string | null {
  return prefixedVisibleCost(microdollars, locale);
}

/**
 * Derive the canonical session total (max of persisted DB µ$ and live client
 * USD sum) plus the sanitized live breakdown input.
 *
 * Session cost is monotonically non-decreasing, so both inputs are lower
 * bounds and `max` is strictly closer to truth. `breakdownCostUsd` is always
 * the sanitized live sum — never the combined total — so per-model breakdown
 * math stays aligned with the live message stream.
 */
export function selectSessionCostInputs(
  persistedMicrodollars: number | null | undefined,
  liveUsd: number
) {
  const persisted =
    persistedMicrodollars != null && Number.isFinite(persistedMicrodollars)
      ? Math.max(0, persistedMicrodollars)
      : 0;
  const live = Number.isFinite(liveUsd) ? Math.max(0, Math.round(liveUsd * 1_000_000)) : 0;
  const total = Math.max(persisted, live);
  return {
    totalMicrodollars: total > 0 ? total : null,
    breakdownCostUsd: Number.isFinite(liveUsd) ? Math.max(0, liveUsd) : 0,
  };
}

/**
 * Compose the visible `meta` string for a stored session row by folding an
 * optional cost segment in front of the relative timestamp. `cost === null`
 * means the row should render the timestamp alone (the common case for
 * in-progress, old, or zero-cost sessions).
 */
export function composeStoredSessionVisibleMeta(cost: string | null, timeMeta: string): string {
  return composeActiveSessionVisibleMeta(cost, timeMeta) ?? '';
}

/**
 * Compose the spoken `meta` string for a stored session row's accessibility
 * label. When `cost === null`, the spoken meta is just the time phrase.
 * Otherwise cost is spoken first ("cost 12 cents, 5 minutes ago"), matching
 * the visible "$0.12 · 5M AGO" order.
 */
export function composeStoredSessionSpokenMeta(cost: string | null, timeSpoken: string): string {
  return composeActiveSessionSpokenMeta(cost, timeSpoken) ?? '';
}

/**
 * Compose the visible `meta` string for an active-session row by folding an
 * optional cost segment in front of the relative timestamp. All four quadrants:
 *   - both → `$cost · timeMeta`
 *   - cost only → `cost`
 *   - time only → `timeMeta`
 *   - neither → `undefined`
 *
 * Used in `RemoteSessionRow` where `timeMeta` comes from `remoteMeta()` (may
 * return `undefined` when no timestamp exists — bare-live dot).
 */
export function composeActiveSessionVisibleMeta(
  cost: string | null,
  timeMeta: string | undefined
): string | undefined {
  if (cost && timeMeta) {
    return `${cost} · ${timeMeta}`;
  }
  if (cost) {
    return cost;
  }
  if (timeMeta) {
    return timeMeta;
  }
  return undefined;
}

/**
 * Compose the spoken `meta` string for an active-session row's accessibility
 * label. All four quadrants:
 *   - both → `cost <costSpoken>, <timeSpoken>`
 *   - cost only → `cost <costSpoken>`
 *   - time only → `timeSpoken`
 *   - neither → `null`
 *
 * The `cost` param is the `formatSpokenCost` phrase (e.g. `"12 cents"`), never
 * the visible `"$"` string, matching the convention in
 * `composeStoredSessionSpokenMeta`.
 */
export function composeActiveSessionSpokenMeta(
  cost: string | null,
  timeSpoken: string | null
): string | null {
  if (cost && timeSpoken) {
    return i18n.t('agents.sessionRow.costSpokenWithTime', { cost, time: timeSpoken });
  }
  if (cost) {
    return i18n.t('agents.sessionRow.costSpoken', { cost });
  }
  if (timeSpoken) {
    return timeSpoken;
  }
  return null;
}

export function selectRemoteRowSpokenMeta(params: {
  variant: 'card' | 'list';
  scheduled: boolean;
  scheduledWake: string | null;
  needsInput: boolean;
  costSpoken: string | null;
  timeSpoken: string | null;
}): string | null {
  if (params.variant === 'list') {
    const parts = [
      params.scheduledWake,
      composeActiveSessionSpokenMeta(params.costSpoken, params.timeSpoken),
    ].filter(Boolean);
    // Intl unit lists still add a conjunction in Arabic; the outer label owns its connector.
    return parts.join(i18n.t('common.listJoiner')) || null;
  }
  if (params.scheduled) {
    return params.scheduledWake;
  }
  if (params.needsInput) {
    return null;
  }
  return composeActiveSessionSpokenMeta(params.costSpoken, params.timeSpoken);
}

/**
 * Pinned-tray label for an active session. Reuses `platformLabel` when the
 * origin is known, otherwise falls back to 'LIVE'. An undefined, empty, or
 * 'unknown' origin is treated as unknown and returns 'LIVE' rather than a
 * definitive (and potentially wrong) label: this row is live, so the word
 * names its state and the row draws the live glyph beside it. A stored row
 * never takes this path — `storedSessionEyebrowLabel` shows the neutral origin
 * label instead.
 *
 * The word is catalog copy, so its text changes per locale. A row that renders
 * it takes its tint from {@link remoteAgentState}, never from the string.
 */
export function remoteAgentLabel(createdOnPlatform: string | undefined): string {
  if (remoteAgentState(createdOnPlatform) === 'live') {
    return i18n.t('agents.sessionList.live');
  }
  return platformLabel(createdOnPlatform);
}

/**
 * Timestamp for an active-row meta line: prefer last agent activity, fall back
 * to row `updatedAt`. Absent both → `undefined` (live dot alone).
 */
export function activeSessionMetaTimestamp(session: {
  updatedAt?: string;
  lastActivityAt?: string;
}): string | undefined {
  return session.lastActivityAt ?? session.updatedAt;
}

/**
 * Pinned-tray meta line for an active session. Prefers `lastActivityAt`, falls
 * back to `updatedAt`; otherwise `undefined` so `SessionRow` renders the live
 * dot alone. Never the CLI status — status words in the timestamp slot were a
 * defect (BUSY/IDLE/RETRY). `nowMs` is the caller's sampled clock, so a
 * memoized row ages its own label (see {@link formatMeta}).
 */
export function remoteMeta(
  session: {
    updatedAt?: string;
    lastActivityAt?: string;
  },
  nowMs?: number
): string | undefined {
  const ts = activeSessionMetaTimestamp(session);
  return ts ? formatMeta(ts, nowMs) : undefined;
}

/**
 * Pure helper: extract the repo's last path segment from a git URL, using the
 * same SSH/https handling as the list-grouping logic. Returns null when the
 * URL is missing so callers can fall back to a platform label. Exposed for the
 * unified row wrappers' eyebrow label and its unit tests.
 */
export function repoNameFromGitUrl(gitUrl: string | null | undefined): string | null {
  if (!gitUrl) {
    return null;
  }
  const project = formatGitUrlProject(gitUrl);
  const parts = project.split('/');
  return parts.at(-1) ?? project;
}

/**
 * Canonical eyebrow label for a stored session: repo name (uppercased) when
 * a git URL is present, else the origin label from `platformLabel`. A stored
 * row has no live state, so an unrecorded origin reads the neutral origin
 * label, never "LIVE".
 */
export function storedSessionEyebrowLabel(session: {
  git_url: string | null;
  created_on_platform: string;
}): string {
  const repo = repoNameFromGitUrl(session.git_url);
  return repo ? repo.toLocaleUpperCase(i18n.language) : platformLabel(session.created_on_platform);
}

/**
 * Canonical eyebrow label for a remote (active) session: repo name
 * (uppercased) when a git URL is present, else the LIVE/CLI origin fallback
 * via `remoteAgentLabel` (preserves the origin-not-heartbeat behavior — live
 * CLI sessions start with origin 'unknown' and get the neutral 'LIVE' label).
 */
export function remoteSessionEyebrowLabel(session: {
  gitUrl?: string | null;
  createdOnPlatform?: string;
}): string {
  const repo = repoNameFromGitUrl(session.gitUrl);
  return repo ? repo.toLocaleUpperCase(i18n.language) : remoteAgentLabel(session.createdOnPlatform);
}

/**
 * Tint key for a remote row's eyebrow, next to the label it belongs to: `live`
 * for a state word, `platform` for the kind of agent the row ran on, and
 * `repository` when the eyebrow names the repository it ran in.
 */
export function remoteSessionEyebrowState(session: {
  gitUrl?: string | null;
  createdOnPlatform?: string;
}): 'live' | 'platform' | 'repository' {
  return repoNameFromGitUrl(session.gitUrl)
    ? 'repository'
    : remoteAgentState(session.createdOnPlatform);
}

/**
 * Tint key for a stored row's eyebrow, next to {@link storedSessionEyebrowLabel}:
 * `repository` when the eyebrow names the repository the row ran in, `unknown`
 * for the placeholder of an origin the row cannot name, and `platform` when it
 * names only the kind of agent the row ran on.
 */
export function storedSessionEyebrowState(session: {
  git_url: string | null;
  created_on_platform: string;
}): 'unknown' | 'platform' | 'repository' {
  if (repoNameFromGitUrl(session.git_url)) {
    return 'repository';
  }
  return isUnknownOrigin(session.created_on_platform) ? 'unknown' : 'platform';
}

/**
 * Whether the Active now row's long-press menu may offer Exit session.
 * Cloud-agent rows carry the sentinel `connectionId` and have no CLI
 * connection to receive `exit_cli`; only real CLI rows can be exited.
 */
export function canExitSessionFromList(session: { connectionId: string }): boolean {
  return session.connectionId !== CLOUD_AGENT_CONNECTION_ID;
}
