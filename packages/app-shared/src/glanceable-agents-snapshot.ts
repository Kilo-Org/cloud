import {
  SESSION_LIVE_COMMAND_LIMIT,
  sessionLiveSummarySchema,
} from '@kilocode/session-ingest-contracts/session-live-summary';
import { z } from 'zod';

import { CLOUD_AGENT_CONNECTION_ID, isAttentionStatusKind } from './active-session';
import { approvalKeySchema } from './approval-key';
import { epochMsToIso, timestampMs } from './utils';

/**
 * One durable, privacy-minimal, versioned snapshot for every glanceable
 * surface (Live Activity, Dynamic Island, Home Screen widget, Android
 * widget, Android ongoing notification).
 *
 * Privacy contract: the snapshot carries generic status, counts, safe
 * timestamps, and an opaque scope key only. It must never carry a session
 * title, prompt, excerpt, organization name, repository name, generated
 * text, secret, or a raw account/session id.
 */

export const GLANCEABLE_SNAPSHOT_SCHEMA_VERSION = 1;
/**
 * ActivityKit ends a Live Activity after at most 8 hours, so nothing a card
 * carries may outlive this window. Every glanceable budget counts from here.
 */
export const LIVE_ACTIVITY_MAX_LIFETIME_MS = 8 * 60 * 60_000;
/**
 * How long a snapshot may claim the card it feeds. It is the whole Live
 * Activity lifetime: a snapshot older than the card it describes has nothing
 * left to say.
 */
export const GLANCEABLE_SNAPSHOT_EXPIRY_MS = LIVE_ACTIVITY_MAX_LIFETIME_MS;
/**
 * Later happy updates are coalesced for at most this long. A tray with many
 * running sessions heartbeats every few seconds, and each emit re-renders the
 * native surfaces, so a counts-only change may lag by at most one window. An
 * actionable needs-input change never waits (the publisher emits it at once).
 */
export const GLANCEABLE_COALESCE_MS = 10_000;
/** Terminal empty lasts at most this long before the activity ends. */
export const GLANCEABLE_TERMINAL_MS = 8000;
/**
 * A Live Activity that has taken no update for this long reads as unknown, not
 * as current: ActivityKit dims stale content. Every real transition pushes an
 * update well inside the window, and an idle card is already gone by then.
 */
export const GLANCEABLE_STALE_MS = 1_800_000;
/**
 * The one display-title cut every glanceable surface shares: a title is trimmed
 * to a single line of what it draws, then capped at this many characters.
 * `glanceableTitle` owns the cut; the Home widget's stored details and the
 * session-card content schema bound their titles with this same value, so the
 * cap cannot drift between the surfaces.
 */
export const GLANCEABLE_TITLE_LIMIT = 120;
export const ACTIVE_AGENTS_LIVE_ACTIVITY_NAME = 'ActiveAgentsLiveActivity';
/**
 * The session card's registered Live Activity type name. The notifications
 * service puts it in each APNs content-state envelope, and the mobile widget
 * extension registers its factory under the same name.
 */
export const SESSION_LIVE_ACTIVITY_NAME = 'SessionLiveActivity';
/** A finished session card stays on the Lock Screen this long (spec "Ending" rule 1). */
export const SESSION_CARD_FINISHED_DISMISS_MS = 15 * 60_000;

/**
 * The facts the web snapshot route reads for one followed session. `row` is
 * null when the session is gone or no longer in the scope.
 */
export const sessionCardSourceSchema = z.object({
  sessionId: z.string().min(1),
  row: z
    .object({
      title: z.string().nullable(),
      status: z.string(),
      statusUpdatedAt: z.string().nullable(),
      scheduledAt: z.string().nullable(),
      approvalKey: approvalKeySchema,
      /** The small derived summary the ingest service stored, or null. */
      summary: sessionLiveSummarySchema.nullable().optional(),
      /** The command of the request Approve answers, trimmed; null without one. */
      permissionCommand: z.string().max(SESSION_LIVE_COMMAND_LIMIT).nullable().optional(),
      /** ISO 8601; the last activity the server saw. */
      lastActivityAt: z.string().nullable().optional(),
      /** The cost so far, in microdollars. */
      costMicrodollars: z.number().int().nonnegative().nullable().optional(),
      /** ISO 8601; when the session started. */
      startedAt: z.string().nullable().optional(),
      /** True when the session has an open pull request. */
      prOpened: z.boolean().optional(),
    })
    .nullable(),
});
export type SessionCardSource = z.infer<typeof sessionCardSourceSchema>;

export const GLANCEABLE_SNAPSHOT_STATUSES = [
  'waiting',
  'empty',
  'happy',
  'stale',
  'expired',
  'signed_out',
  'privacy',
] as const;

export type GlanceableAgentsSnapshotStatus = (typeof GLANCEABLE_SNAPSHOT_STATUSES)[number];

/**
 * The statuses a caller may force on a built snapshot. `happy` and `empty` are
 * not among them: those two come from the counts alone, so a forced value
 * could only contradict the counts and details built beside it. A caller that
 * wants one of them omits the override.
 */
export type GlanceableSnapshotStatusOverride = Exclude<
  GlanceableAgentsSnapshotStatus,
  'happy' | 'empty'
>;

/** The one kind vocabulary every surface reads (membership only; consumers own presentation order). */
export const GLANCEABLE_STATUS_KINDS = ['needsInput', 'running', 'idle', 'scheduled'] as const;

/** What a session's status means to a user: the one vocabulary every surface reads. */
export type GlanceableStatusKind = (typeof GLANCEABLE_STATUS_KINDS)[number];

/**
 * Presentation rank order: what the user must act on, then what is making
 * progress, then what will wake later, then what is only connected. Compact
 * surfaces show the first row only, so this one order decides what a glance
 * says on shared, in-app, and native surfaces alike. It stays separate from
 * `GLANCEABLE_STATUS_KINDS` so membership order cannot be mistaken for rank.
 */
export const GLANCEABLE_STATUS_KIND_RANK = [
  'needsInput',
  'running',
  'scheduled',
  'idle',
] as const satisfies readonly GlanceableStatusKind[];

/**
 * The rank covers every kind: adding a member to `GLANCEABLE_STATUS_KINDS`
 * without placing it here fails to compile instead of silently dropping it
 * from rank-driven surfaces.
 */
declare const _glanceableStatusKindRankCoversEveryKind: AssertTrue<
  Exclude<GlanceableStatusKind, (typeof GLANCEABLE_STATUS_KIND_RANK)[number]> extends never
    ? true
    : false
>;

/** Session statuses that mean the agent waits on the user and cannot go on alone. */
export const GLANCEABLE_NEEDS_INPUT_STATUSES = ['question', 'permission', 'retry'] as const;

export type GlanceableNeedsInputKind = (typeof GLANCEABLE_NEEDS_INPUT_STATUSES)[number];

/**
 * The snapshot fields, declared apart from the schema below so the
 * cross-field refinement can read their types and so a variant can spread the
 * same fields. The newest-result pairing is enforced once, by
 * `refineNewestResultPair`.
 *
 * A refined object cannot be reshaped: zod refuses `.omit` on it, and
 * `.extend` silently drops the refinement. A variant that needs a narrower or
 * wider snapshot spreads this shape and applies the same refiner itself.
 */
export const glanceableAgentsSnapshotShape = {
  schemaVersion: z.literal(GLANCEABLE_SNAPSHOT_SCHEMA_VERSION),
  revision: z.number().int().min(1),
  /** Snapshot write time; producers emit the `epochMsToIso` UTC form. */
  updatedAt: z.string(),
  /** When the snapshot stops being eligible work; `updatedAt + GLANCEABLE_SNAPSHOT_EXPIRY_MS`. */
  expiresAt: z.string(),
  /** Opaque scope key; never a raw user or organization id. */
  scopeKey: z.string().min(1),
  /**
   * Client-set local auth epoch. Optional on the wire: old and server
   * producers omit it; the client sets the current local epoch when it
   * applies a remote snapshot. Remove the optional when every producer
   * sends it.
   */
  accountEpoch: z.number().int().optional(),
  organizationBound: z.boolean(),
  status: z.enum(GLANCEABLE_SNAPSHOT_STATUSES),
  /** Sessions actively doing something. */
  running: z.number().int().min(0),
  /** Sessions waiting on the user, including one whose CLI dropped mid-question. */
  needsInput: z.number().int().min(0),
  /**
   * Sessions waiting on a permission prompt: the needs-input rows that can be
   * approved without choosing an option. Optional on input with a zero
   * default — an older producer omits it — so the parsed snapshot carries a
   * total count like the push schema.
   */
  needsApproval: z.number().int().min(0).default(0),
  /** Sessions connected but doing nothing. */
  idle: z.number().int().min(0),
  /**
   * Sessions scheduled to wake later and doing nothing now. Optional on input
   * with a zero default: a version-1 snapshot persisted by the release before
   * this count carried no such key, and every reader treats absent as 0.
   * Remove the default when every producer sends it.
   */
  scheduled: z.number().int().min(0).default(0),
  /**
   * ISO 8601 timestamp or null: when the longest-waiting needs-input session
   * entered that state. Null when nothing needs input, or when no row carried
   * a status timestamp. Only needs-input carries a duration, because a wait is
   * the one interval the user can act on — see `oldestNeedsInputSince`.
   */
  needsInputSince: z.string().nullable(),
  /**
   * ISO 8601 timestamp or null: the soonest wake among scheduled sessions.
   * Null when nothing is scheduled, or when no scheduled row carried a usable
   * `scheduledAt`. A `scheduled` count with no wake time is representable.
   * Optional on input with a null default for the same reason as `scheduled`.
   */
  scheduledAt: z.string().nullable().default(null),
  /**
   * The kind of the most recent agent state change, in the one vocabulary every
   * surface shows. Null when no row carried a usable status timestamp. A
   * completed or unknown status folds into `running`, the same fold the counts
   * use, so the newest-result line can never disagree with the row above it —
   * see `newestGlanceableResult`.
   *
   * Optional on input with a null default: a version-1 snapshot persisted by
   * the release before this fact carried no such key, and every reader treats
   * absent as null. Remove the optional and the default when every producer
   * sends it.
   */
  newestResultKind: z.enum(GLANCEABLE_STATUS_KINDS).nullable().default(null),
  /**
   * ISO 8601 timestamp or null: when that newest change happened. Null exactly
   * when `newestResultKind` is null, a pairing that `refineNewestResultPair`
   * enforces. Optional on input with a null default for the same reason as the
   * kind.
   */
  newestResultAt: z.string().nullable().default(null),
};

/**
 * The shape's own type, so the refinement below reads the field types from the
 * shape.
 */
const glanceableAgentsSnapshotShapeSchema = z.object(glanceableAgentsSnapshotShape);

/**
 * `newestResultKind` and `newestResultAt` answer one question: which agent
 * changed state, and when. A payload that sets one without the other describes
 * a line the card cannot draw — a kind with no instant to show, or an instant
 * with no kind to label it. The builder (`buildGlanceableSnapshot`) takes the
 * pair from one row, so this check never rejects what the repository itself
 * produces; it rejects a payload assembled anywhere else.
 */
export function refineNewestResultPair(
  data: z.infer<typeof glanceableAgentsSnapshotShapeSchema>,
  ctx: z.RefinementCtx
): void {
  if ((data.newestResultKind === null) !== (data.newestResultAt === null)) {
    ctx.addIssue({
      code: 'custom',
      path: ['newestResultAt'],
      message: 'newestResultAt is present exactly when newestResultKind is not null',
    });
  }
}

export const glanceableAgentsSnapshotSchema =
  glanceableAgentsSnapshotShapeSchema.superRefine(refineNewestResultPair);

export type GlanceableAgentsSnapshot = z.infer<typeof glanceableAgentsSnapshotSchema>;

/**
 * The snapshot fields that describe the frame rather than the work in it.
 * Content equality ignores these while full equality compares every field
 * declared in `glanceableAgentsSnapshotShape`.
 */
const GLANCEABLE_SNAPSHOT_EQUALITY_FRAME_FIELDS = [
  'schemaVersion',
  'revision',
  'updatedAt',
  'expiresAt',
  'scopeKey',
  'accountEpoch',
  'organizationBound',
] as const satisfies readonly (keyof GlanceableAgentsSnapshot)[];

const glanceableSnapshotEqualityFrameFields: ReadonlySet<string> = new Set(
  GLANCEABLE_SNAPSHOT_EQUALITY_FRAME_FIELDS
);

const GLANCEABLE_SNAPSHOT_FIELD_KEYS = Object.keys(
  glanceableAgentsSnapshotShape
) as (keyof GlanceableAgentsSnapshot)[];

const GLANCEABLE_SNAPSHOT_CONTENT_FIELD_KEYS = GLANCEABLE_SNAPSHOT_FIELD_KEYS.filter(
  key => !glanceableSnapshotEqualityFrameFields.has(key)
);

function sameGlanceableSnapshotFields(
  a: GlanceableAgentsSnapshot,
  b: GlanceableAgentsSnapshot,
  keys: readonly (keyof GlanceableAgentsSnapshot)[]
): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  for (const key of keys) {
    // An absent legacy optional value and an explicit null describe the same
    // absence, so compare both as null.
    if ((left[key] ?? null) !== (right[key] ?? null)) {
      return false;
    }
  }
  return true;
}

/** Compare every field declared in `glanceableAgentsSnapshotShape`, frame included. */
export function sameGlanceableAgentsSnapshot(
  a: GlanceableAgentsSnapshot,
  b: GlanceableAgentsSnapshot
): boolean {
  return sameGlanceableSnapshotFields(a, b, GLANCEABLE_SNAPSHOT_FIELD_KEYS);
}

/**
 * Compare every non-frame snapshot field, so a newly added work/content field
 * is compared automatically. Frame fields are revision, timestamps, scope and
 * auth metadata only.
 */
export function hasSameGlanceableSnapshotContent(
  a: GlanceableAgentsSnapshot,
  b: GlanceableAgentsSnapshot
): boolean {
  return sameGlanceableSnapshotFields(a, b, GLANCEABLE_SNAPSHOT_CONTENT_FIELD_KEYS);
}

export type GlanceableCounts = {
  running: number;
  needsInput: number;
  idle: number;
  scheduled: number;
};

/**
 * The snapshot fields that describe the frame rather than the work in it. A
 * blank-work record must cover every other field of the snapshot, optional ones
 * included, so a work field added to the schema fails to compile here until it
 * is either listed as non-work or blanked by `NO_GLANCEABLE_WORK`.
 */
type GlanceableFrameField =
  | 'schemaVersion'
  | 'revision'
  | 'updatedAt'
  | 'expiresAt'
  | 'scopeKey'
  | 'accountEpoch'
  | 'organizationBound'
  | 'status'
  | 'newestResultKind'
  | 'newestResultAt';

/**
 * The blank-work record: a value for every work field of the snapshot. The keys
 * come from an explicit union rather than from `Omit`, and a mapping over an
 * explicit key union always emits required properties — `Omit` keeps an
 * optional field's modifier, which is how an optional work fact used to escape
 * this record. `-?` states that intent.
 */
type GlanceableBlankWork<T = GlanceableAgentsSnapshot> = {
  [K in Exclude<keyof T, GlanceableFrameField>]-?: T[K];
};

/**
 * The mapping above is the whole guard, so one assertion pins it: a snapshot
 * widened with an optional work field must still require that field, so leaving
 * it out is not a blank-work record. The check is an ambient declaration, so it
 * compiles away and emits no runtime value.
 */
type AssertTrue<T extends true> = T;
type OptionalWorkSnapshot = GlanceableAgentsSnapshot & { queued?: number };
declare const _blankWorkRequiresOptionalWorkFields: AssertTrue<
  Omit<
    GlanceableBlankWork<OptionalWorkSnapshot>,
    'queued'
  > extends GlanceableBlankWork<OptionalWorkSnapshot>
    ? false
    : true
>;

/**
 * The work fields a frame carries when it asserts no work at all: one that has
 * lapsed, and one built for a terminal scope. Both producers spread this one
 * record instead of listing the fields again, so no path can blank a field the
 * other keeps.
 */
export const NO_GLANCEABLE_WORK: GlanceableBlankWork = {
  running: 0,
  needsInput: 0,
  needsApproval: 0,
  idle: 0,
  scheduled: 0,
  needsInputSince: null,
  scheduledAt: null,
};

/**
 * One session row, as every producer reads it from the active-sessions list.
 * The two timestamps share one absence policy: a row that does not carry the
 * fact omits it, and a producer that serializes an absent value may carry an
 * explicit `null` — the readers (`timestampMs`, the helpers below) treat
 * `null`, absent and unparseable exactly the same, so a shape may widen in
 * either direction without a branch at the read site.
 */
export type GlanceableSessionRow = {
  status: string;
  /** Backend timestamp; when this session's status last changed. Absent on old rows. */
  statusUpdatedAt?: string | null;
  /**
   * Backend wake time. Only a `scheduled` row carries one, and even then the
   * CLI may omit it — `scheduled` with no time is representable.
   */
  scheduledAt?: string | null;
};

/**
 * The needs-input kind of a session status, or null when the status is not a
 * needs-input one. The one lookup every needs-input branch reads. Callers must
 * not fall back to a default kind: an unknown status drops the row rather than
 * mislabelling it as a wait.
 */
export function glanceableNeedsInputKind(status: string): GlanceableNeedsInputKind | null {
  return (GLANCEABLE_NEEDS_INPUT_STATUSES as readonly string[]).includes(status)
    ? (status as GlanceableNeedsInputKind)
    : null;
}

export const GLANCEABLE_TERMINAL_STATUSES = [
  'signed_out',
  'privacy',
] as const satisfies readonly GlanceableAgentsSnapshotStatus[];

export type GlanceableTerminalStatus = (typeof GLANCEABLE_TERMINAL_STATUSES)[number];

/**
 * The snapshot statuses that end the surface. Every terminal-status decision
 * reads this one predicate, so the data payload, presentation, refresh cadence
 * and timeline cannot disagree, and it narrows its caller to the terminal
 * vocabulary so a presentation cannot label one terminal member as another.
 */
export function isTerminalGlanceableStatus(
  status: GlanceableAgentsSnapshotStatus
): status is GlanceableTerminalStatus {
  return (GLANCEABLE_TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * Map one session status to the kind the glanceable surfaces and the session
 * lists both show. Total on strings: needs-input statuses → `needsInput`,
 * `idle` → `idle`, the literal `scheduled` → `scheduled`, everything else →
 * `running` (starting, empty, unknown included). A session is idle only when
 * the agent says so, so a working or unrecognized session can never render
 * idle and a row can never disagree with the widget beside it.
 */
export function glanceableStatusKind(status: string): GlanceableStatusKind {
  if (glanceableNeedsInputKind(status) !== null) {
    return 'needsInput';
  }
  if (status === 'idle') {
    return 'idle';
  }
  if (status === 'scheduled') {
    return 'scheduled';
  }
  return 'running';
}

/**
 * The one scheduled-membership rule: the scheduled count, the soonest-wake
 * selector, and the widget's scheduled list all read it, so no surface can
 * disagree about which rows are scheduled. It reads `glanceableStatusKind`, so
 * a status folded into the scheduled kind is picked up everywhere at once.
 */
export function isScheduledSessionRow(session: GlanceableSessionRow): boolean {
  return glanceableStatusKind(session.status) === 'scheduled';
}

/**
 * Map session rows to the glanceable counts.
 *
 * `retry` folds into needs-input because it means one thing to the user: the
 * agent is waiting and cannot go on alone. Session-ingest writes it when a CLI
 * disconnects while that session was waiting on an answer, and the CLI writes
 * it while backing off after a provider error.
 */
export function countGlanceableSessions(
  sessions: readonly GlanceableSessionRow[]
): GlanceableCounts {
  const counts = { running: 0, needsInput: 0, idle: 0, scheduled: 0 };
  for (const session of sessions) {
    counts[glanceableStatusKind(session.status)] += 1;
  }
  return counts;
}

/**
 * The first status kind in presentation rank order with a positive count, or
 * null when there is no eligible work. Takes the counts shape so a snapshot
 * satisfies it structurally, and both shared presentation and mobile surfaces
 * read this one ranking.
 */
export function primaryGlanceableStatusKind(counts: GlanceableCounts): GlanceableStatusKind | null {
  return GLANCEABLE_STATUS_KIND_RANK.find(kind => counts[kind] > 0) ?? null;
}

/**
 * The one approvable-status rule: a `permission` wait is the only needs-input
 * kind the user can clear without choosing an option, so a `question` or
 * `retry` row is never approvable, whatever else it carries. The `needsApproval`
 * count, the Home widget's approving row and the server's front-permission row
 * all read this one rule, so they cannot drift.
 */
export function isApprovableGlanceableStatus(status: string): boolean {
  return status === 'permission';
}

/** The row shape the shared waiting and front-approval rankers read. */
export type GlanceableRankableRow = GlanceableSessionRow & {
  id?: string;
  connectionId?: string | null;
};

/** True when the row came from the cloud-agent control plane. */
export function isCloudAgentGlanceableRow(row: { connectionId?: string | null }): boolean {
  return row.connectionId === CLOUD_AGENT_CONNECTION_ID;
}

/**
 * The waiting session the action surfaces should name, or null when nothing
 * waits. Only canonical attention rows (`question`/`permission`) with a session
 * id qualify. A cloud-agent permission outranks every other wait; within one
 * rank the oldest `statusUpdatedAt` wins, missing or unparseable times rank
 * after every dated row, and list order breaks ties.
 */
export function selectGlanceableWaitingSession<T extends GlanceableRankableRow>(
  rows: readonly T[]
): (T & { id: string }) | null {
  let chosen: (T & { id: string }) | null = null;
  let chosenApprovable = false;
  let chosenAt = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (row.id === undefined || !isAttentionStatusKind(row.status)) {
      continue;
    }
    const approvable = isApprovableGlanceableStatus(row.status) && isCloudAgentGlanceableRow(row);
    const at = timestampMs(row.statusUpdatedAt) ?? Number.POSITIVE_INFINITY;
    const ranksHigher = approvable && !chosenApprovable;
    const sameRankOlder = approvable === chosenApprovable && at < chosenAt;
    if (chosen === null || ranksHigher || sameRankOlder) {
      chosen = row as T & { id: string };
      chosenApprovable = approvable;
      chosenAt = at;
    }
  }
  return chosen;
}

/**
 * Every permission row, front first. A cloud-agent permission outranks an
 * older non-cloud permission; within one rank the earliest parseable
 * `statusUpdatedAt` wins, missing or unparseable times rank last, and list
 * order breaks ties. The mobile wrist control, the widget's approval
 * candidates, and the web snapshot server's approval-key binding all read this
 * one ranking.
 */
export function rankApprovableSessions<T extends GlanceableRankableRow>(rows: readonly T[]): T[] {
  const ranked: { row: T; cloud: boolean; at: number; index: number }[] = [];
  for (const [index, row] of rows.entries()) {
    if (!isApprovableGlanceableStatus(row.status)) {
      continue;
    }
    ranked.push({
      row,
      cloud: isCloudAgentGlanceableRow(row),
      at: timestampMs(row.statusUpdatedAt) ?? Number.POSITIVE_INFINITY,
      index,
    });
  }
  // `ranked` is a local copy; Hermes does not implement Array.prototype.toSorted.
  // eslint-disable-next-line unicorn/no-array-sort
  ranked.sort(
    (a, b) =>
      Number(b.cloud) - Number(a.cloud) || (a.at === b.at ? 0 : a.at - b.at) || a.index - b.index
  );
  return ranked.map(entry => entry.row);
}

/** The first row of `rankApprovableSessions`, or null when no permission waits. */
export function pickFrontApprovableSession<T extends GlanceableRankableRow>(
  rows: readonly T[]
): T | null {
  return rankApprovableSessions(rows)[0] ?? null;
}

/**
 * The number of session rows whose status is exactly `permission`, so the
 * wrist control offers Approve only against this count.
 *
 * Deliberately narrower than `needsInput`: a `question` needs an answer, and a
 * `retry` needs the provider to come back, so neither is approvable.
 */
export function countGlanceableApprovals(sessions: readonly GlanceableSessionRow[]): number {
  let approvals = 0;
  for (const session of sessions) {
    if (isApprovableGlanceableStatus(session.status)) {
      approvals += 1;
    }
  }
  return approvals;
}

/**
 * Order two rows by one of their timestamps. `extreme` uses the vocabulary the
 * package owns for its extreme-row selector: 'earliest' is oldest first,
 * 'latest' is newest first. A missing or unparseable time ranks after every
 * known time in both directions, so the rule is stated once here and not
 * restated per sort; a tie compares 0, so the caller's stable sort keeps source
 * order. This is the sort-facing view of the ordering that
 * `extremeTimestampRow` applies when it picks one winner.
 */
export function compareSessionInstant<T extends GlanceableSessionRow>(
  read: (row: T) => string | null | undefined,
  extreme: 'earliest' | 'latest'
): (a: T, b: T) => number {
  return (a, b) => {
    const left = timestampMs(read(a));
    const right = timestampMs(read(b));
    if (left === null || right === null) {
      return Number(left === null) - Number(right === null);
    }
    return extreme === 'earliest' ? left - right : right - left;
  };
}

/**
 * The row whose chosen timestamp is the earliest or the latest among the rows
 * that `qualifies` admits, or null when no admitted row carries a parseable
 * time.
 *
 * A row with a missing or unparseable timestamp is skipped rather than read as
 * now, which would understate a wait or overstate how new a change is — the
 * selector skips what the sort-facing `compareSessionInstant` would rank last.
 * Only a strictly earlier or strictly later value replaces the winner, so the
 * first row of a tie stays the winner.
 */
function extremeTimestampRow(
  sessions: readonly GlanceableSessionRow[],
  qualifies: (session: GlanceableSessionRow) => boolean,
  readTimestamp: (session: GlanceableSessionRow) => string | null | undefined,
  extreme: 'earliest' | 'latest'
): { at: number; session: GlanceableSessionRow } | null {
  let winner: { at: number; session: GlanceableSessionRow } | null = null;
  for (const session of sessions) {
    if (!qualifies(session)) {
      continue;
    }
    const at = timestampMs(readTimestamp(session));
    if (at === null) {
      continue;
    }
    if (winner !== null && (extreme === 'earliest' ? at >= winner.at : at <= winner.at)) {
      continue;
    }
    winner = { at, session };
  }
  return winner;
}

/**
 * The earliest `statusUpdatedAt` among the needs-input sessions as an ISO 8601
 * timestamp, or null when none waits or none carried a usable timestamp.
 *
 * The counts are aggregates, so a single duration can only honestly describe
 * the oldest wait: it is a floor on how long the user has kept an agent
 * blocked.
 */
export function oldestNeedsInputSince(sessions: readonly GlanceableSessionRow[]): string | null {
  const oldest = extremeTimestampRow(
    sessions,
    session => glanceableNeedsInputKind(session.status) !== null,
    session => session.statusUpdatedAt,
    'earliest'
  );
  return oldest === null ? null : epochMsToIso(oldest.at);
}

/**
 * The earliest parseable `scheduledAt` among scheduled sessions as an ISO 8601
 * timestamp, or null when none is scheduled or none carried a usable wake time.
 * A scheduled row with no wake time still counts as scheduled — only the
 * timestamp is absent.
 */
export function soonestScheduledAt(sessions: readonly GlanceableSessionRow[]): string | null {
  const soonest = extremeTimestampRow(
    sessions,
    isScheduledSessionRow,
    session => session.scheduledAt,
    'earliest'
  );
  return soonest === null ? null : epochMsToIso(soonest.at);
}

/**
 * The most recent status change across the rows as an ISO 8601 timestamp, or
 * null when no row carried a usable timestamp.
 *
 * The counts and the newest-result line must agree, so the kind maps through
 * `glanceableStatusKind`: a completed or unknown status reads as `running`
 * exactly as it counts.
 */
export function newestGlanceableResult(
  sessions: readonly GlanceableSessionRow[]
): { kind: GlanceableStatusKind; at: string } | null {
  const newest = extremeTimestampRow(
    sessions,
    () => true,
    session => session.statusUpdatedAt,
    'latest'
  );
  return newest === null
    ? null
    : { kind: glanceableStatusKind(newest.session.status), at: epochMsToIso(newest.at) };
}

// FNV-1a 32-bit over UTF-16 code units (two bytes each). Deterministic across
// Node and Hermes and not reversible to the input, so the raw ids never appear
// in the key.
function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hash = Math.imul(hash ^ (code & 0xff), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ ((code >>> 8) & 0xff), 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Opaque, stable scope key for a user + optional organization pair. The
 * client also fences remote snapshots on the local auth epoch, so the epoch
 * deliberately does not enter this key.
 */
export function buildOpaqueScopeKey(input: {
  userId: string;
  organizationId: string | null;
}): string {
  // Length-delimited by a NUL separator so `user=ab,org=c` and `user=a,org=bc`
  // cannot hash to the same key. A missing or empty organization id is the
  // personal scope, and `buildGlanceableSnapshot` normalizes both to null
  // before it derives `organizationBound`, so the key and the flag cannot
  // disagree.
  const joined = `${input.userId}\u0000${input.organizationId ?? ''}`;
  const hash = fnv1a32(joined);
  return hash.toString(16).padStart(8, '0');
}

export type BuildGlanceableSnapshotInput = {
  sessions: readonly GlanceableSessionRow[];
  userId: string;
  organizationId: string | null;
  /** Epoch milliseconds. */
  now: number;
  previousRevision?: number;
  accountEpoch?: number;
  /** Overrides the happy/empty derivation for waiting, stale, expired, signed_out, privacy. */
  status?: GlanceableSnapshotStatusOverride;
};

/**
 * Build a snapshot from the current session rows. Revision increases by one
 * on every build. `needsInputSince` comes straight from the rows, so it needs
 * no carry-forward across revisions: it is data, not a latch. The newest-result
 * fact reads the rows the same way.
 */
export function buildGlanceableSnapshot(
  input: BuildGlanceableSnapshotInput
): GlanceableAgentsSnapshot {
  const counts = countGlanceableSessions(input.sessions);
  const organizationId = input.organizationId || null;
  // Idle and scheduled counts: a connected agent doing nothing, or one that
  // will wake later, is still something the user wants on the Lock Screen.
  const eligible = isEligibleGlanceableWork(counts);
  const now = input.now;
  const updatedAt = epochMsToIso(now);
  const newest = newestGlanceableResult(input.sessions);

  return {
    schemaVersion: GLANCEABLE_SNAPSHOT_SCHEMA_VERSION,
    revision: (input.previousRevision ?? 0) + 1,
    updatedAt,
    expiresAt: epochMsToIso(now + GLANCEABLE_SNAPSHOT_EXPIRY_MS),
    scopeKey: buildOpaqueScopeKey({ userId: input.userId, organizationId }),
    ...(input.accountEpoch === undefined ? {} : { accountEpoch: input.accountEpoch }),
    organizationBound: organizationId !== null,
    status: input.status ?? (eligible ? 'happy' : 'empty'),
    running: counts.running,
    needsInput: counts.needsInput,
    needsApproval: countGlanceableApprovals(input.sessions),
    idle: counts.idle,
    scheduled: counts.scheduled,
    needsInputSince: oldestNeedsInputSince(input.sessions),
    scheduledAt: soonestScheduledAt(input.sessions),
    newestResultKind: newest?.kind ?? null,
    newestResultAt: newest?.at ?? null,
  };
}

/**
 * True when the given counts contain any connected agent, whether working,
 * waiting, idle, or scheduled. Takes the counts shape so the snapshot builder
 * and snapshot-level callers share one rule; a snapshot satisfies it
 * structurally. A narrower counts object (for example followed-session
 * counts) works too.
 */
export function isEligibleGlanceableWork(counts: GlanceableCounts): boolean {
  return counts.running + counts.needsInput + counts.idle + counts.scheduled > 0;
}

/**
 * True when an agent is working, waiting on the user, or scheduled to wake.
 * Only this may raise a Live Activity: idle work is worth keeping one alive,
 * never worth interrupting the Lock Screen for. A scheduled session is worth
 * a card and must not be treated as idle-only, or the widget would offer
 * `New agent` and the iOS Live Activity would not raise. The client sink and
 * the APNs push-to-start share the rule, so neither can resurrect a surface
 * the other retired. Takes the same counts shape as the eligible rule; the
 * Home-widget refresh policy calls it instead of restating the sum.
 */
export function isStartableGlanceableWork(counts: GlanceableCounts): boolean {
  return counts.running + counts.needsInput + counts.scheduled > 0;
}

/** True when every connected agent is idle: eligible work, but nothing happening. */
export function isIdleOnlyGlanceableWork(counts: GlanceableCounts): boolean {
  return isEligibleGlanceableWork(counts) && !isStartableGlanceableWork(counts);
}

/**
 * True when `incoming` must be discarded in favour of `current`: a strictly
 * lower revision, or the same revision with an older `updatedAt`. The tie is
 * settled on the parsed instants so any ISO 8601 form orders chronologically;
 * when either instant does not parse, the raw strings decide, matching the
 * behavior before instants were parsed.
 */
export function shouldDiscardGlanceableRevision(
  incoming: GlanceableAgentsSnapshot,
  current: GlanceableAgentsSnapshot
): boolean {
  if (incoming.revision < current.revision) {
    return true;
  }
  if (incoming.revision === current.revision) {
    const incomingAt = timestampMs(incoming.updatedAt);
    const currentAt = timestampMs(current.updatedAt);
    if (incomingAt !== null && currentAt !== null) {
      return incomingAt < currentAt;
    }
    return incoming.updatedAt < current.updatedAt;
  }
  return false;
}
