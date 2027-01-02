import { i18n } from '@/i18n';
import {
  calendarDayCandidate,
  calendarDayIndex,
  isCalendarDayStartInDay,
} from '@/lib/device-calendar-day';
import { dateTimeFormat, deviceTimeZone } from '@/lib/intl-cache';
import {
  type AgentSessionSortBy,
  getAgentSessionTimestamp,
  parseAgentSessionSortBy,
} from './agent-session-sort';
import { parseTimestamp } from '@/lib/utils';

type SessionTimestamps = { created_at: string; updated_at: string };

export type AgentSessionDateGroup<T extends SessionTimestamps> = {
  label: string;
  sessions: T[];
  /** The shared local calendar day of the grouping clock, for the rows under
   * this heading to reuse instead of recomputing it per row. */
  todayIndex: number;
};

export type PreparedAgentSession<T extends SessionTimestamps> = {
  session: T;
  ms: number;
};

export type GroupPreparedAgentSessionsOptions = {
  todayIndex: number;
  inWindowCount: number;
  inWindowDayIndices: number[];
  timeZone?: string;
  language?: string;
};

/** A weekday section covers the previous seven days at most. */
const WEEKDAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function getWeekdayName(date: Date, timeZone: string, language: string): string {
  // The active language, not en-US: a day heading in the session list must
  // read in the language the rest of the list reads in. The zone is explicit
  // for the same reason the day index is: `Date`'s local getters keep the zone
  // the runtime started in, and a heading must name the day the device shows.
  return dateTimeFormat(language, { weekday: 'long', timeZone }).format(date);
}

/**
 * Parse each session's selected timestamp once and sort newest-first. This
 * stage depends only on the rows and sort field, so it can be memoized across
 * clock ticks and calendar changes. Unreadable timestamps sort after finite
 * ones so they land deterministically at the end of the list.
 */
export function prepareAgentSessionsForDateGrouping<T extends SessionTimestamps>(
  sessions: T[],
  sortBy: AgentSessionSortBy
): PreparedAgentSession<T>[] {
  // Defensive: tolerate callers (e.g. older call sites) that pass an unknown
  // string here, the same way parseAgentSessionSortBy would have.
  const resolvedSort = parseAgentSessionSortBy(sortBy);
  // Parse each selected timestamp once and pair it with its session, so the
  // sort comparator below is a numeric subtraction and the bucketing loop
  // reads the same value instead of parsing again. Hermes' string dates and
  // the date-only branch of `parseTimestamp` make a parse the expensive part.
  const prepared = sessions.map(session => ({
    session,
    ms: parseTimestamp(getAgentSessionTimestamp(session, resolvedSort)).getTime(),
  }));
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; `prepared` is a local copy, so the caller's array is untouched
  prepared.sort((a, b) => {
    const aUnreadable = Number.isNaN(a.ms);
    const bUnreadable = Number.isNaN(b.ms);
    if (aUnreadable || bUnreadable) {
      if (aUnreadable && bUnreadable) {
        return 0;
      }
      return aUnreadable ? 1 : -1;
    }
    return b.ms - a.ms;
  });
  return prepared;
}

/**
 * Count the prefix of `prepared` that falls within the 7-day weekday window
 * (or is future-dated). `prepared` is sorted newest-first, so the qualifying
 * rows form a prefix and a binary search answers in `O(log N)` without
 * reading any session timestamp again.
 */
export function countAgentSessionsInWeekdayWindow<T extends SessionTimestamps>(
  prepared: PreparedAgentSession<T>[],
  nowMs: number
): number {
  const cutoff = nowMs - WEEKDAY_WINDOW_MS;
  let low = 0;
  let high = prepared.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const ms = prepared[mid]?.ms;
    if (ms !== undefined && ms >= cutoff) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * Resolve the local calendar day of each in-window row. Only rows inside the
 * seven-day window need calendar formatting; rows older than the window land
 * in Older without calling `Intl.DateTimeFormat`.
 */
export function computeInWindowDayIndices<T extends SessionTimestamps>(
  prepared: PreparedAgentSession<T>[],
  inWindowCount: number,
  timeZone: string
): number[] {
  const count = Math.max(0, Math.min(inWindowCount, prepared.length));
  const indices: number[] = [];
  // Newest-first rows usually share a local day, so keep one call-scoped
  // candidate for the current day and only verify it once a following row
  // actually claims to be inside it. A single-row day never pays for the
  // verification, and no state survives this call.
  let active: { index: number; startMs: number; sampleMs: number; verified: boolean } | undefined =
    undefined;
  let fallbackToPerRow = false;
  for (let position = 0; position < count; position += 1) {
    const entry = prepared[position];
    if (entry === undefined) {
      break;
    }
    const { ms } = entry;
    let dayIndex: number | undefined = undefined;
    if (
      !fallbackToPerRow &&
      active !== undefined &&
      Number.isFinite(ms) &&
      ms >= active.startMs &&
      ms <= active.sampleMs
    ) {
      if (active.verified) {
        dayIndex = active.index;
      } else if (isCalendarDayStartInDay(active, timeZone)) {
        active.verified = true;
        dayIndex = active.index;
      } else {
        // The local day's start moved across the sampled row's offset: stop
        // trusting guards for the rest of this call and format each row.
        fallbackToPerRow = true;
        active = undefined;
      }
    }

    if (dayIndex === undefined) {
      if (!fallbackToPerRow && Number.isFinite(ms)) {
        const candidate = calendarDayCandidate(new Date(ms), timeZone);
        if (candidate !== undefined) {
          active = {
            index: candidate.index,
            startMs: candidate.startMs,
            sampleMs: ms,
            verified: false,
          };
          dayIndex = candidate.index;
        }
      }
      if (dayIndex === undefined) {
        active = undefined;
        dayIndex = calendarDayIndex(new Date(ms), timeZone);
      }
    }

    indices.push(dayIndex);
  }
  return indices;
}

/**
 * Bucket pre-parsed, pre-indexed sessions into the existing Today / Yesterday
 * / weekday / Older sections. The input order is preserved within each bucket,
 * so no section needs a second sort.
 */
export function groupPreparedAgentSessionsByDate<T extends SessionTimestamps>(
  prepared: PreparedAgentSession<T>[],
  options: GroupPreparedAgentSessionsOptions
): AgentSessionDateGroup<T>[] {
  if (prepared.length === 0) {
    return [];
  }
  const timeZone = options.timeZone ?? deviceTimeZone();
  const language = options.language ?? i18n.language;
  const { todayIndex, inWindowCount, inWindowDayIndices } = options;
  const todayLabel = i18n.t('chat.conversationList.today');
  const yesterdayLabel = i18n.t('chat.conversationList.yesterday');
  const olderLabel = i18n.t('chat.conversationList.older');

  const buckets = new Map<string, T[]>();
  const bucketOrder: string[] = [];
  const weekdayLabels = new Map<number, string>();

  function addToBucket(label: string, session: T) {
    const existing = buckets.get(label);
    if (existing) {
      existing.push(session);
    } else {
      buckets.set(label, [session]);
      bucketOrder.push(label);
    }
  }

  function resolveBucketLabel(index: number, ms: number): string {
    if (index >= inWindowCount) {
      return olderLabel;
    }

    const dayIndex = inWindowDayIndices[index] ?? Number.NaN;
    // A row dated after today, and a calendar the formatter could not read,
    // both leave the two nameable sections alone: the elapsed window above
    // decides, exactly as it did before the sections read the calendar. A
    // future row keeps its own weekday heading, and a row with no readable
    // date cannot be claimed as today's or yesterday's.
    if (dayIndex === todayIndex) {
      return todayLabel;
    }
    if (dayIndex === todayIndex - 1) {
      return yesterdayLabel;
    }
    const date = new Date(ms);
    if (Number.isNaN(dayIndex)) {
      return getWeekdayName(date, timeZone, language);
    }

    const cached = weekdayLabels.get(dayIndex);
    if (cached !== undefined) {
      return cached;
    }
    const formatted = getWeekdayName(date, timeZone, language);
    weekdayLabels.set(dayIndex, formatted);
    return formatted;
  }

  for (const [index, entry] of prepared.entries()) {
    addToBucket(resolveBucketLabel(index, entry.ms), entry.session);
  }

  return bucketOrder.map(label => ({
    label,
    sessions: buckets.get(label) ?? [],
    todayIndex,
  }));
}

/**
 * Bucket sessions into the existing Today / Yesterday / weekday / Older
 * sections, sorted newest-first by the selected timestamp. The input array
 * is never mutated — callers can hand in the tRPC query result directly.
 *
 * Each session's selected timestamp is parsed exactly once, before sorting:
 * the sort, the section boundary checks and the in-section order all read
 * that one millisecond value, so the work stays linear in the retained
 * history instead of growing with the comparison count.
 *
 * Server-side ordering is authoritative for cross-page consistency, but
 * every section boundary check uses the same timestamp the row's relative
 * meta label will display, so a session can never end up in a section that
 * contradicts the timestamp it shows.
 *
 * `now` and `timeZone` decide the calendar. Both are inputs, not reads: the
 * caller passes the ticked clock and the zone `Intl` resolves now, so opening
 * the list before a zone change or a midnight cannot freeze its sections in
 * the calendar the process started in.
 */
export function groupAgentSessionsByDate<T extends SessionTimestamps>(
  sessions: T[],
  sortBy: AgentSessionSortBy,
  options: { now?: Date; timeZone?: string } = {}
): AgentSessionDateGroup<T>[] {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? deviceTimeZone();
  const prepared = prepareAgentSessionsForDateGrouping(sessions, sortBy);
  const nowMs = now.getTime();
  const inWindowCount = countAgentSessionsInWeekdayWindow(prepared, nowMs);
  const inWindowDayIndices = computeInWindowDayIndices(prepared, inWindowCount, timeZone);
  const todayIndex = inWindowCount > 0 ? calendarDayIndex(now, timeZone) : Number.NaN;
  return groupPreparedAgentSessionsByDate(prepared, {
    todayIndex,
    inWindowCount,
    inWindowDayIndices,
    timeZone,
  });
}
