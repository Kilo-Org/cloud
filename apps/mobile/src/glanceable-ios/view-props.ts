/* eslint-disable max-lines -- one props boundary: the surface props, the widget timeline frames, the Live Activity state, and the neutral placeholder share the same Home-only data and copy */
import {
  buildGlanceableSnapshot,
  GLANCEABLE_STALE_MS,
  type GlanceableAgentsSnapshot,
  type GlanceableStatusKind,
  isTerminalGlanceableStatus,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  buildHomeWidgetPresentationTimeline,
  emptyHomeWidgetDetails,
  glanceableSessionTitle,
  type HomeWidgetData,
  type HomeWidgetPresentation,
  type HomeWidgetSessionRow,
} from '@kilocode/app-shared/home-widget';
import { parseTimestamp } from '@kilocode/app-shared/utils';
import { type GlanceableLiveActivityContentState } from '@kilocode/notifications/schemas';

import { formatGlanceableCount } from '@/lib/glanceable/count-format';
import {
  glanceableCountLines,
  glanceableScheduledAt,
  glanceableSpokenLabel,
  type GlanceableStatus,
  glanceableStatusCopyKey,
  type GlanceableSurfaceFlags,
  primaryGlanceableCount,
  resolveGlanceableStatus,
} from '@/lib/glanceable/presentation';
import {
  getSurfaceExtras,
  type GlanceableActionFeedback,
  type GlanceableSurfaceExtras,
} from '@/lib/glanceable/surface-extras';

/** One translated count line. `kind` picks the glyph and the color. */
type GlanceableCount = { label: string; kind: GlanceableStatusKind; count: number };

/** Generic accessory props and a separate Home-only presentation. */
export type GlanceableViewProps = {
  /** Home-only titles and retained counts never enter accessory rendering. */
  home?: HomeWidgetPresentation;
  /** Translated locked copy; null while counts show (happy). Stale carries both. */
  statusLine: string | null;
  /** Non-zero count lines in rank order (needs-input, running, scheduled, idle). */
  countLines: GlanceableCount[];
  /** Top-ranked count label for compact surfaces; null when no eligible work. */
  primaryLabel: string | null;
  /** Top-ranked count state for compact surfaces; null when no eligible work. */
  primaryKind: GlanceableStatusKind | null;
  /** Top-ranked count value for compact surfaces; 0 when no eligible work. */
  primaryCount: number;
  /**
   * The reserved slot under the counts: the newest session's title, the
   * in-flight action's progress or failure line, or null. Only the Home Screen
   * families draw it. The title never enters the snapshot (privacy contract):
   * it rides in the surface extras every surface reads on redraw (see
   * surface-extras), and the props builder owns the translated copy.
   */
  newestTitle: string | null;
  /**
   * The in-flight Approve's state on a content card, or null. The Home layout
   * owns the copy and the placement: Approving… replaces the Approve control,
   * and a failure keeps Approve and prints its line in the detail or footer.
   */
  actionFeedback: GlanceableActionFeedback;
  /** The two in-place actions the state offers. Disabled actions draw no button. */
  actions: { approve: boolean; newAgent: boolean };
  /**
   * ISO timestamp of the longest-running needs-input wait, or null when
   * nothing waits. Only the needs-input row carries a duration: a wait is the
   * one interval the user can act on. Only `systemMedium` is wide enough to
   * draw it.
   */
  needsInputSince: string | null;
  /**
   * ISO timestamp of the soonest scheduled wake, or null when nothing is
   * scheduled or no scheduled row carried a wake time. Only the scheduled
   * count row carries it; the medium and large Home Screen cards are wide
   * enough to draw it.
   */
  scheduledAt: string | null;
  /**
   * Kind of the most recent agent state change, or null while no counts show.
   * The locked frames (waiting/empty/expired/signed-out/privacy) report no
   * work at all, so their card draws only the status line.
   */
  newestResultKind: GlanceableStatusKind | null;
  /**
   * The translated label for that kind, taken from the matching `countLines`
   * row, so the footer can never name the work differently from the count
   * above it.
   */
  newestResultLabel: string | null;
  /** ISO timestamp of that newest change; null on the same locked frames. */
  newestResultAt: string | null;
  /** Spoken label: status word, numeric counts, then Open agents. Never a title or id. */
  accessibilityLabel: string;
};

/**
 * The marker a widget button's App Intent patches into the pressed entry's
 * props, until the app answers: `pendingAction` names the action to run. The
 * app clears it the moment it picks the press up, so a crash or a second sweep
 * can never run the same press twice.
 */
export type GlanceableWidgetAction = 'approve' | 'new-agent';

export type GlanceableWidgetProps = Partial<GlanceableViewProps> & {
  pendingAction?: GlanceableWidgetAction;
  /** The exact request the pressed Approve displayed. */
  pendingApprovalKey?: string;
  /**
   * When the press happened (ms since epoch), recorded by the button's press
   * patch and preserved by the extension across timeline rebuilds. A carried
   * marker older than `PENDING_ACTION_TTL_MS` is dropped instead of run, so a
   * press from an earlier session can never fire. Absent only for a marker no
   * press patch wrote, which reads as fresh.
   */
  pendingActionAt?: number;
};

/**
 * The reserved slot line: the newest session's title, or the in-flight action's
 * progress or failure while one is being answered.
 *
 * The slot is visible on the two count statuses, the ones that can offer the
 * in-place Approve, because its progress and failure have nowhere else to
 * appear. A locked or empty surface stays titleless.
 */
function newestTitleFor(
  extras: GlanceableSurfaceExtras,
  status: GlanceableStatus,
  translate: (key: string) => string
): string | null {
  if (status !== 'happy' && status !== 'stale') {
    return null;
  }
  if (extras.actionFeedback === 'approving') {
    return translate('glanceable.approving');
  }
  if (extras.actionFeedback === 'couldNotApprove') {
    return translate('glanceable.couldNotApprove');
  }
  const title = extras.newestSessionTitle;
  if (title === null) {
    return null;
  }
  // The translator owns the word order around the placeholder. The replacer is
  // a function so a title containing `$&` or `$'` is inserted literally
  // instead of being read as a replacement pattern.
  return translate('glanceable.newestSession').replace('{{title}}', () => title);
}

/** Build the surface props from a snapshot, surface flags, and a translator. */
// eslint-disable-next-line max-params -- snapshot, flags, the translator, separately scoped Home-only data, and the frame time
export function buildGlanceableViewProps(
  snapshot: GlanceableAgentsSnapshot,
  flags: GlanceableSurfaceFlags,
  translate: (key: string) => string,
  homeData?: HomeWidgetData,
  now = Date.now()
): GlanceableViewProps {
  const statusKey = glanceableStatusCopyKey(snapshot, flags);
  const primary = primaryGlanceableCount(snapshot);
  // Only these two statuses draw rows; the rest draw their status line, so the
  // locked frames carry no count payload at all.
  const status = resolveGlanceableStatus(snapshot, flags);
  const showCounts = status === 'happy' || status === 'stale';
  const countLines = (showCounts ? glanceableCountLines(snapshot) : []).map(line => ({
    label: translate(line.key),
    kind: line.kind,
    count: line.count,
  }));
  const newestResultKind = showCounts ? snapshot.newestResultKind : null;
  // The label comes from the row above rather than a second translation of the
  // same word, so the footer and the count can never be worded differently.
  const newestResultLabel =
    newestResultKind === null
      ? null
      : (countLines.find(line => line.kind === newestResultKind)?.label ?? null);

  // The empty surface offers `New agent`, so its copy says what that action is
  // about — nothing waiting — instead of the generic no-work copy.
  const copy = (key: string): string =>
    key === 'glanceable.empty' ? translate('glanceable.noneWaiting') : translate(key);

  const extras = getSurfaceExtras();
  const newestTitle = newestTitleFor(extras, status, translate);
  const home = buildHomeWidgetPresentation(
    flags.signedOut || flags.orgInvalid
      ? {
          snapshot: { ...snapshot, status: flags.signedOut ? 'signed_out' : 'privacy' },
          details: emptyHomeWidgetDetails(),
        }
      : (homeData ?? { snapshot, details: emptyHomeWidgetDetails() }),
    now
  );
  return {
    home,
    statusLine: statusKey === null ? null : copy(statusKey),
    countLines,
    primaryLabel: primary === null ? null : translate(primary.key),
    primaryKind: primary === null ? null : primary.kind,
    primaryCount: primary === null ? 0 : primary.count,
    newestTitle,
    actionFeedback: home.status === 'content' ? extras.actionFeedback : null,
    actions: { approve: home.canApprove, newAgent: home.canCreate },
    needsInputSince: showCounts && snapshot.needsInput > 0 ? snapshot.needsInputSince : null,
    // The shared helper decides the wake, so a scheduled count with no usable
    // time is represented the same way on this surface as on every other.
    scheduledAt: showCounts ? glanceableScheduledAt(snapshot) : null,
    newestResultKind,
    newestResultLabel,
    newestResultAt: newestResultKind === null ? null : snapshot.newestResultAt,
    accessibilityLabel: glanceableSpokenLabel(snapshot, flags, copy, formatGlanceableCount),
  };
}

/** One record with its null fields dropped; the caller owns the resulting shape. */
function withoutNulls<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null)) as T;
}

/**
 * Drop the null fields before a widget write.
 *
 * `updateTimeline` stores the props in the shared `UserDefaults`, which rejects
 * a null value and throws an Objective-C exception out through the host
 * function. An absent key reads back as `undefined`, which every layout already
 * defaults, so omitting the field is the lossless form.
 */
export function toWidgetProps(props: GlanceableViewProps): Partial<GlanceableViewProps> {
  const widgetProps = withoutNulls(props);
  const { home } = props;
  if (home === undefined) {
    return widgetProps;
  }
  // The shared title rule runs here, so a session with no user-facing name
  // loses its title; UserDefaults then rejects each remaining null.
  return Object.assign(widgetProps, {
    home: {
      ...withoutNulls({ ...home, primaryTitle: glanceableSessionTitle(home.primaryTitle) }),
      waitingAgents: home.waitingAgents.map(row =>
        withoutNulls({ ...row, title: glanceableSessionTitle(row.title) })
      ),
      scheduledAgents: home.scheduledAgents.map(row =>
        withoutNulls({ ...row, title: glanceableSessionTitle(row.title) })
      ),
    },
  });
}

/**
 * The widget's stale frame: the same counts under the delayed copy, for the
 * timeline entry that lands once a whole stale window has passed with no
 * refresh. The counts stay — they are still the last thing the device knew —
 * and only the claim that they are current is dropped.
 */
function buildStaleWidgetProps(
  snapshot: GlanceableAgentsSnapshot,
  translate: (key: string) => string
): Partial<GlanceableViewProps> {
  return toWidgetProps(buildGlanceableViewProps({ ...snapshot, status: 'stale' }, {}, translate));
}

/**
 * The sample the widget gallery draws: the approved Needs input layout with
 * two waiting agents and others working, scheduled and idle, checked at 9:41.
 * The gallery is inside the unlocked app, so sample titles are allowed; no
 * account data is read.
 */
const GALLERY_SESSIONS: HomeWidgetSessionRow[] = [
  { status: 'permission', title: 'Review the release', approvalKey: '0'.repeat(64) },
  { status: 'question', title: 'Pick a color for the badge' },
  { status: 'busy' },
  { status: 'busy' },
  { status: 'busy' },
  { status: 'scheduled' },
  { status: 'idle' },
  { status: 'idle' },
];

/** Props for the gallery preview kind the widget extension draws in the picker. */
export function buildGalleryPreviewProps(
  translate: (key: string) => string,
  now = Date.now()
): Partial<GlanceableViewProps> {
  const checked = new Date(now);
  checked.setHours(9, 41, 0, 0);
  const input = {
    sessions: GALLERY_SESSIONS,
    userId: 'gallery',
    organizationId: null,
    now: checked.getTime(),
  };
  const snapshot = buildGlanceableSnapshot(input);
  return toWidgetProps({
    ...buildGlanceableViewProps(
      snapshot,
      {},
      translate,
      buildHomeWidgetData(input),
      checked.getTime()
    ),
    // An Approve in flight belongs to the placed widget, never the sample.
    actionFeedback: null,
  });
}

/**
 * Props for an entry with no data yet: WidgetKit's placeholder, an empty or
 * cleared stored timeline, and a first add before the app writes a frame. No
 * Home presentation and no count: the layout draws the neutral locked copy.
 * That is everything this widget process knows — a sign-out is the app's fact
 * to state, and it writes `home.status = 'signed_out'` when it happens.
 */
export function buildWidgetPlaceholderProps(
  translate: (key: string) => string
): Partial<GlanceableViewProps> {
  const copy = translate('glanceable.privacy');
  return {
    statusLine: copy,
    countLines: [],
    primaryCount: 0,
    actions: { approve: false, newAgent: false },
    accessibilityLabel: copy,
  };
}

/**
 * The delayed frame, when there is a claim worth retracting. Counts only: an
 * empty or waiting surface asserts nothing that can go out of date, and a
 * `stale` frame after `expiresAt` would only undo the expiry frame behind it.
 */
export function staleTimelineFrame(
  snapshot: GlanceableAgentsSnapshot,
  translate: (key: string) => string
): { date: Date; props: Partial<GlanceableViewProps> }[] {
  if (snapshot.status !== 'happy') {
    return [];
  }
  const staleAt = parseTimestamp(snapshot.updatedAt).getTime() + GLANCEABLE_STALE_MS;
  return staleAt >= parseTimestamp(snapshot.expiresAt).getTime()
    ? []
    : [{ date: new Date(staleAt), props: buildStaleWidgetProps(snapshot, translate) }];
}

/** Accessory expiry retracts its counts; Home retains the same confirmed work. */
export function buildExpiredWidgetProps(
  snapshot: GlanceableAgentsSnapshot,
  translate: (key: string) => string
): Partial<GlanceableViewProps> {
  return toWidgetProps(
    buildGlanceableViewProps(
      {
        ...snapshot,
        status: 'expired',
        running: 0,
        needsInput: 0,
        idle: 0,
        scheduled: 0,
        needsInputSince: null,
        scheduledAt: null,
      },
      {},
      translate,
      { snapshot, details: emptyHomeWidgetDetails() },
      parseTimestamp(snapshot.expiresAt).getTime()
    )
  );
}

/**
 * The Live Activity content-state plus the two facts the widget extension
 * cannot derive: whether the recorded ask is one Approve can answer, and the
 * one-line notice a retryable Approve leaves on the card. Both fields are
 * additive — a server-written state omits them, and the layout reads an absent
 * notice as "nothing to say".
 */
export type GlanceableLiveActivityProps = GlanceableLiveActivityContentState & {
  canApprove?: boolean;
  /** Translated failure line for the next update; omitted when there is none. */
  notice?: string;
  /** An Approve pressed on the card is in flight; omitted otherwise. */
  approving?: boolean;
};

/** The status a later timeline frame draws: expired at expiry, stale once the window lapses. */
function frameStatus(
  snapshot: GlanceableAgentsSnapshot,
  time: number
): GlanceableAgentsSnapshot['status'] {
  if (time >= parseTimestamp(snapshot.expiresAt).getTime()) {
    return 'expired';
  }
  if (time >= parseTimestamp(snapshot.updatedAt).getTime() + GLANCEABLE_STALE_MS) {
    return 'stale';
  }
  return snapshot.status;
}

/**
 * Every writer supplies the same current/stale/expiry/wake frames. Home counts
 * remain last-known at activity expiry; accessories still expire privately.
 * Terminal auth/privacy writes replace the entire timeline with one blank.
 */
// eslint-disable-next-line max-params -- snapshot, the current props, the translator, and separately scoped Home-only data
export function widgetTimelineFrames(
  snapshot: GlanceableAgentsSnapshot,
  props: Partial<GlanceableViewProps>,
  translate: (key: string) => string,
  homeData?: HomeWidgetData
): { date: Date; props: Partial<GlanceableViewProps> }[] | null {
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return null;
  }
  const data = homeData ?? { snapshot, details: emptyHomeWidgetDetails() };
  const now = Date.now();
  // WidgetKit renders the newest entry at or before `now` and never rewinds, so
  // a frame whose date has already passed sits behind the current one and only
  // leaves the timeline unsorted. A press on a widget whose last snapshot
  // lapsed while the app was away therefore keeps the single current frame.
  const boundaries = [
    ...staleTimelineFrame(snapshot, translate).map(entry => entry.date.getTime()),
    ...buildHomeWidgetPresentationTimeline(data, now).map(entry => entry.at),
    parseTimestamp(snapshot.expiresAt).getTime(),
  ];
  const later = [...new Set(boundaries)]
    .filter(time => Number.isFinite(time) && time > now)
    // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; filter already copies so nothing shared is mutated
    .sort((left, right) => left - right)
    .map(time => ({
      date: new Date(time),
      props: toWidgetProps({
        ...buildGlanceableViewProps(
          { ...snapshot, status: frameStatus(snapshot, time) },
          {},
          translate,
          data,
          time
        ),
        ...(time >= parseTimestamp(snapshot.expiresAt).getTime()
          ? { countLines: [], primaryCount: 0, primaryKind: null, primaryLabel: null }
          : {}),
        home: buildHomeWidgetPresentation(data, time),
      }),
    }));
  return [{ date: new Date(now), props }, ...later];
}

/**
 * Build the Live Activity content-state from a snapshot. The server pushes the
 * same raw shape, so the widget extension's `active-agents-live-activity.tsx`
 * renders it directly with inlined English copy (the server cannot translate).
 * `canApprove` and `notice` are included only when the caller can decide them;
 * a server-written state omits both.
 *
 * The approvable count rides only here, never in `GlanceableViewProps`: the
 * widget's own in-place buttons read it from the snapshot while `actions` is
 * built, and the Lock Screen / Watch Smart Stack layout draws its Approve
 * control from this content state. The snapshot schema defaults the count to
 * zero, so a zero count hides both controls rather than offering an Approve
 * the service could not complete.
 */
export function buildGlanceableLiveActivityContentState(
  snapshot: GlanceableAgentsSnapshot,
  canApprove?: boolean,
  notice?: string
): GlanceableLiveActivityProps {
  return {
    status: snapshot.status,
    running: snapshot.running,
    needsInput: snapshot.needsInput,
    needsApproval: snapshot.needsApproval,
    idle: snapshot.idle,
    updatedAt: snapshot.updatedAt,
    needsInputSince: snapshot.needsInputSince,
    scheduled: snapshot.scheduled,
    scheduledAt: snapshot.scheduledAt,
    ...(canApprove === undefined ? {} : { canApprove }),
    ...(notice === undefined ? {} : { notice }),
  };
}
