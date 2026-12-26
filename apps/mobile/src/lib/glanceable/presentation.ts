import {
  GLANCEABLE_STALE_MS,
  GLANCEABLE_STATUS_KIND_RANK,
  type GlanceableAgentsSnapshot,
  type GlanceableStatusKind,
  primaryGlanceableStatusKind,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { type TOptions } from 'i18next';

/**
 * Maps the snapshot plus optional surface flags to the locked copy keys, the
 * compact primary count, and the spoken-label shape. Precedence:
 * signed-out, then privacy/lost-org, then the snapshot's own status.
 */

export type GlanceableStatus = GlanceableAgentsSnapshot['status'];

/** Locked copy key per non-happy status. Happy shows counts, not a status line. */
export const GLANCEABLE_STATUS_COPY_KEY = {
  waiting: 'glanceable.waiting',
  empty: 'glanceable.empty',
  stale: 'glanceable.stale',
  expired: 'glanceable.expired',
  signed_out: 'glanceable.signedOut',
  privacy: 'glanceable.privacy',
} as const satisfies Record<Exclude<GlanceableStatus, 'happy'>, string>;

type GlanceableCountKey =
  | 'common.working'
  | 'glanceable.needsInput'
  | 'common.idle'
  | 'common.scheduled';

/**
 * The one mobile status-copy source: the aggregate copy key, the count noun,
 * and the whole count-line message for each shared status kind. Each field is
 * keyed by `GlanceableStatusKind` and `satisfies Record<…>`, so a new shared
 * kind must be given copy before typecheck passes, and in-app, widget, layout,
 * and notification builders all read these keys through the helpers below.
 */
const GLANCEABLE_STATUS_LABEL_KEY = {
  needsInput: 'glanceable.needsInput',
  running: 'common.working',
  scheduled: 'common.scheduled',
  idle: 'common.idle',
} as const satisfies Record<GlanceableStatusKind, GlanceableCountKey>;

const GLANCEABLE_COUNT_NOUN_KEY = {
  needsInput: 'glanceable.countNoun.needsInput',
  running: 'glanceable.countNoun.running',
  scheduled: 'glanceable.countNoun.scheduled',
  idle: 'glanceable.countNoun.idle',
} as const satisfies Record<GlanceableStatusKind, string>;

const GLANCEABLE_COUNT_MESSAGE_KEY = {
  needsInput: 'glanceable.count.needsInput',
  running: 'glanceable.count.running',
  scheduled: 'glanceable.count.scheduled',
  idle: 'glanceable.count.idle',
} as const satisfies Record<GlanceableStatusKind, string>;

/** The aggregate copy key for one status kind. */
export function glanceableStatusLabelKey(kind: GlanceableStatusKind): GlanceableCountKey {
  return GLANCEABLE_STATUS_LABEL_KEY[kind];
}

export type GlanceableCountLine = {
  key: GlanceableCountKey;
  kind: GlanceableStatusKind;
  count: number;
};

/**
 * The translator a glanceable surface passes in. Type-only: this module stays
 * free of the i18n runtime, so the shared policy can run in a test, a headless
 * widget task, or the iOS extension without loading a catalog.
 */
export type GlanceableTranslate = (key: string, options?: TOptions) => string;

/** The language's formatting of a count, injected so no formatter is imported here. */
export type GlanceableCountFormat = (value: number) => string;

/** A clock time, with the date added when `at` is not today. */
export type GlanceableClockFormat = (at: string) => string;

/**
 * The checked-time footer shared by the widget and ongoing notification: null
 * when no usable timestamp exists, otherwise the checked or last-known line.
 */
// eslint-disable-next-line max-params -- checked state, stale flag, translator and injected clock formatter
export function glanceableFooterLine(
  checkedAt: string | null,
  stale: boolean,
  translate: GlanceableTranslate,
  formatClock: GlanceableClockFormat
): string | null {
  if (checkedAt === null || !Number.isFinite(parseTimestamp(checkedAt).getTime())) {
    return null;
  }
  return translate(stale ? 'glanceable.footer.lastKnown' : 'glanceable.footer.checked', {
    time: formatClock(checkedAt),
  });
}

/**
 * The count's noun, in the form its own number selects. No placeholder: the
 * split layouts draw the number and its noun as two separately styled text
 * nodes — the hero's numeral beside its label — where a whole sentence cannot
 * be one string, and each node still has to agree with the other.
 *
 * Only the Android Home copy builder reads these; the notification and the
 * one-string surfaces read the whole-line family below. The iOS widget
 * layouts still draw the uninflected noun: its native store rebuilds every
 * count label from a kind-to-copy map (`HomeWidgetRefreshStore.swift`), so a
 * plural-selected label chosen here would not survive the write. The
 * cross-platform props therefore keep `translate(key)` for the count labels
 * until that native map carries a form per number.
 */
export function glanceableCountNoun(
  kind: GlanceableStatusKind,
  count: number,
  t: GlanceableTranslate
): string {
  return t(GLANCEABLE_COUNT_NOUN_KEY[kind], { count });
}

/**
 * The whole count line for `kind`: `formatCount`'s rendering of the number in
 * the message's `{{displayCount}}`, with the plural form selected from `count`.
 */
// eslint-disable-next-line max-params -- kind, count, the injected number formatter and the translator are the four facts a count line is made of
export function glanceableCountMessage(
  kind: GlanceableStatusKind,
  count: number,
  formatCount: GlanceableCountFormat,
  t: GlanceableTranslate
): string {
  return t(GLANCEABLE_COUNT_MESSAGE_KEY[kind], {
    count,
    displayCount: formatCount(count),
  });
}

/**
 * All four counts in rank order, zeros included.
 *
 * A zero row still draws: dropping it would move every remaining row as work
 * changes state, and a surface the user only glances at must not reflow. The
 * surfaces show these rows only while some work exists — a snapshot with three
 * zeros carries the `empty` status and draws its status line instead.
 */
export function glanceableCountLines(snapshot: GlanceableAgentsSnapshot): GlanceableCountLine[] {
  return GLANCEABLE_STATUS_KIND_RANK.map(kind => ({
    key: glanceableStatusLabelKey(kind),
    kind,
    count: snapshot[kind],
  }));
}

/**
 * The single ranked count for compact surfaces; null when nothing is eligible.
 * Zero rows are skipped here: one number on the Dynamic Island must be a
 * number worth showing.
 */
export function primaryGlanceableCount(
  snapshot: GlanceableAgentsSnapshot
): GlanceableCountLine | null {
  const kind = primaryGlanceableStatusKind(snapshot);
  return kind === null
    ? null
    : { key: glanceableStatusLabelKey(kind), kind, count: snapshot[kind] };
}

/**
 * The soonest wake a surface renders, or null when nothing is scheduled.
 * A scheduled count with no usable wake time is representable, so a surface
 * that draws a time reads this rather than `snapshot.scheduledAt` directly.
 */
export function glanceableScheduledAt(snapshot: GlanceableAgentsSnapshot): string | null {
  return snapshot.scheduled > 0 ? snapshot.scheduledAt : null;
}

export type GlanceableSurfaceFlags = {
  /** Forced by the auth context when signed out. */
  signedOut?: boolean;
  /** Forced by the org fence when the selected org is no longer in the list. */
  orgInvalid?: boolean;
};

/**
 * Age a snapshot for a widget render at `now`: only `happy` and `stale`
 * snapshots age. At or past `expiresAt` (or with an unparseable expiry) the
 * activity snapshot expires and drops its counts; a `happy` snapshot whose
 * confirmation has lapsed becomes `stale`. Other statuses are returned as-is.
 */
export function ageGlanceableSnapshot(
  snapshot: GlanceableAgentsSnapshot,
  now: number
): GlanceableAgentsSnapshot {
  if (snapshot.status !== 'happy' && snapshot.status !== 'stale') {
    return snapshot;
  }
  const expiresAt = parseTimestamp(snapshot.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) {
    return {
      ...snapshot,
      status: 'expired',
      running: 0,
      needsInput: 0,
      idle: 0,
      scheduled: 0,
      needsInputSince: null,
      scheduledAt: null,
    };
  }
  const updatedAt = parseTimestamp(snapshot.updatedAt).getTime();
  if (
    snapshot.status === 'happy' &&
    Number.isFinite(updatedAt) &&
    updatedAt + GLANCEABLE_STALE_MS <= now
  ) {
    return { ...snapshot, status: 'stale' };
  }
  return snapshot;
}

/** Resolve the display status under the surface precedence list. */
export function resolveGlanceableStatus(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags = {}
): GlanceableStatus {
  if (flags.signedOut) {
    return 'signed_out';
  }
  if (flags.orgInvalid) {
    return 'privacy';
  }
  return snapshot.status;
}

/** The top-line copy key for the snapshot, or null for happy (counts only). */
export function glanceableStatusCopyKey(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags = {}
): string | null {
  const status = resolveGlanceableStatus(snapshot, flags);
  return status === 'happy' ? null : GLANCEABLE_STATUS_COPY_KEY[status];
}

/**
 * Translated status, numeric counts in rank order, then the Open agents action.
 * The surface's own formatter draws the counts, and the catalog's list joiner
 * separates the parts.
 */
// eslint-disable-next-line max-params -- the surface supplies its own translator and count formatter so a label cannot disagree with the row it describes
export function glanceableSpokenLabel(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags,
  translate: (key: string) => string,
  formatCount: GlanceableCountFormat
): string {
  const status = resolveGlanceableStatus(snapshot, flags);
  const parts: string[] = [];
  if (status !== 'happy') {
    parts.push(translate(GLANCEABLE_STATUS_COPY_KEY[status]));
  }
  if (status === 'happy' || status === 'stale') {
    for (const { key, count } of glanceableCountLines(snapshot).filter(line => line.count > 0)) {
      parts.push(`${formatCount(count)} ${translate(key)}`);
    }
  }
  parts.push(translate('glanceable.openAgents'));
  return parts.join(translate('common.listJoiner'));
}
