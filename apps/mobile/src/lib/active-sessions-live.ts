/* eslint-disable max-lines -- one pure helper module: payload parsing, the enrichment-preserving merges, and the status/ordering helpers share the cached-row contracts their callers and tests read together */
/**
 * Pure helpers for the app-level active-sessions live-sync owner.
 *
 * WS payloads lack enrichment fields (`createdOnPlatform`/`createdAt`/
 * `updatedAt`) and `organizationId`; the merge helpers preserve those
 * fields for ids already in the cache while letting every other field
 * (including `connectionId`) come from the latest WS payload, so session
 * ownership can transfer between CLI connections. Once a row has been
 * through a tRPC fetch the cached DB title is sticky too — heartbeats
 * never carry a cloud rename. `session.updated` (ingest title write) does
 * apply. `capabilities` is the hybrid exception: the WS value wins when
 * present (upgrade or downgrade), and the cached value is preserved only
 * when the WS row omits the field (a CLI that predates the capability or
 * has not reported it yet). The functions here never touch React,
 * the network, or a QueryClient — they are pure and exhaustively
 * unit-tested alongside this file.
 *
 * Status resolution for live rows: CLI heartbeats/snapshots often report
 * only idle/busy while `cli_sessions_v2` holds question/permission. A
 * held attention status is sticky across WS snapshots and heartbeats;
 * only an explicit `session.status.updated` (or disconnect) clears it.
 */

import { parseTimestamp } from '@kilocode/app-shared/utils';
import {
  CLOUD_AGENT_CONNECTION_ID,
  effectiveActiveSessionStatus,
  isAttentionStatusKind,
} from '@kilocode/app-shared/cloud-agent';
import {
  type CliConnectionData,
  cliConnectionDataSchema,
  type HeartbeatData,
  heartbeatDataSchema,
  sessionRowEventPayloadSchema,
  type SessionsListData,
  sessionsListDataSchema,
  type SessionStatusUpdatedPayload,
  sessionStatusUpdatedPayloadSchema,
} from '@kilocode/cloud-agent-sdk/schemas';

import { buildActiveSessionsInput } from '@/lib/agent-session-input';
import { type ActiveSession } from '@/lib/hooks/use-agent-sessions';
import { type ActiveSessionsStormReason } from '@/lib/telemetry/active-sessions-storm';

export { CLOUD_AGENT_CONNECTION_ID };

/**
 * Tray list input: the org context plus the cloud-merge opt-in. The live-sync
 * mount and the useAgentSessions hook MUST build identical keys — the WS
 * owner writes into this key, so any mismatch silently splits the cache.
 */
export function buildActiveSessionsTrayInput(organizationId: string | null | undefined) {
  return { ...buildActiveSessionsInput(organizationId), includeCloudAgentSessions: true as const };
}

/** Incoming WS row; carries `parentSessionId` for the root filter. */
type IncomingWsSession = {
  id: string;
  status: string;
  title: string;
  gitUrl?: string;
  gitBranch?: string;
  parentSessionId?: string;
  connectionId?: string;
  capabilities?: { attachments?: boolean };
  /**
   * ISO-8601 wake time. Only a `scheduled` row carries one, and even then the
   * CLI may omit it. Declared so a heartbeat / sessions.list cannot drop the
   * field the glanceable snapshot reads for the soonest wake.
   */
  scheduledAt?: string;
};

/** Cached active session (tRPC output); enrichment fields preserved across WS. */
export type CachedActiveSession = ActiveSession;

export type CachedActiveSessionsData = {
  sessions: CachedActiveSession[];
};

/** The three fields that mark a row as having been through a tRPC fetch. */
const ENRICHMENT_FIELDS = ['createdOnPlatform', 'createdAt', 'updatedAt'] as const;

/** Structured question/permission — the Active Now "NEEDS INPUT" badge. */
export function isAttentionStatus(status: string | null | undefined): boolean {
  return isAttentionStatusKind(status);
}

/**
 * Prefer stored attention over live idle/busy so released-CLI heartbeats
 * do not clear NEEDS INPUT. Non-attention stored values yield to live.
 */
export function effectiveStatus(
  live: string | null | undefined,
  stored: string | null | undefined
): string {
  return effectiveActiveSessionStatus(live, stored);
}

function isRootWsSession(session: IncomingWsSession): boolean {
  return !session.parentSessionId;
}

export function selectRootWsSessions<T extends IncomingWsSession>(sessions: readonly T[]): T[] {
  return sessions.filter(session => isRootWsSession(session));
}

// ── Payload parsing (WS trust boundary) ──────────────────────────────

type HeartbeatPayload = {
  connectionId: string;
  sessions: HeartbeatData['sessions'];
};

export function parseHeartbeatPayload(value: unknown): HeartbeatPayload | null {
  const parsed = heartbeatDataSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  return {
    connectionId: parsed.data.connectionId,
    sessions: parsed.data.sessions,
  };
}

export function parseSessionsListPayload(value: unknown): SessionsListData['sessions'] | null {
  const parsed = sessionsListDataSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  return parsed.data.sessions;
}

export function parseCliConnectionPayload(value: unknown): CliConnectionData | null {
  const parsed = cliConnectionDataSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  return parsed.data;
}

type SessionStatusUpdate = {
  sessionId: string;
  status: string;
  scheduledAt?: string | null;
  /** ISO 8601 status-change time; absent when the payload's value is null or unparseable. */
  statusUpdatedAt?: string;
};

/** Hermes cannot parse a PostgreSQL timestamp, so a status time enters the cache normalized. */
function toIsoStatusTime(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  const at = parseTimestamp(value).getTime();
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined;
}

/**
 * Dual-shaped `session.status.updated` (full session row vs lightweight
 * sessionId). Null payload status becomes `''` for the cache string field.
 */
export function parseSessionStatusUpdatedPayload(value: unknown): SessionStatusUpdate | null {
  const parsed = sessionStatusUpdatedPayloadSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  const data: SessionStatusUpdatedPayload = parsed.data;
  const statusUpdatedAt = toIsoStatusTime(data.statusUpdatedAt);
  if ('session' in data) {
    return {
      sessionId: data.session.sessionId,
      status: data.status ?? data.session.status ?? '',
      scheduledAt: data.scheduledAt ?? data.session.scheduledAt,
      statusUpdatedAt,
    };
  }
  return {
    sessionId: data.sessionId,
    status: data.status ?? '',
    scheduledAt: data.scheduledAt,
    statusUpdatedAt,
  };
}

// ── Enrichment-preserving merge helpers ──────────────────────────────

type PreservedFields = {
  createdOnPlatform: string | undefined;
  createdAt: string | undefined;
  updatedAt: string | undefined;
  /**
   * Sticky like the three above: WS payloads never carry activity time.
   * Not part of `ENRICHMENT_FIELDS` — the router always sets those three,
   * but `lastActivityAt` may be legitimately absent (NULL in DB).
   */
  lastActivityAt: string | undefined;
  /** Sticky like the three above: WS payloads never carry an org id. */
  organizationId: string | null | undefined;
  /**
   * Sticky: WS payloads never carry total cost. Preserved only when a
   * numeric value exists — absent when the poll never set it (no invented
   * null preservation, exactly the `lastActivityAt` pattern with a number
   * guard).
   */
  totalCostMicrodollars: number | undefined;
  /**
   * Sticky: WS payloads never carry the associated PR. Preserved so the
   * tray `#N` mark and PR search survive a heartbeat and a snapshot.
   */
  associatedPr: ActiveSession['associatedPr'];
  /**
   * Sticky: WS payloads never carry the Cloud Agent runtime id, and it is what
   * a sandbox terminal addresses its session by. Losing it to a heartbeat
   * would close the only route to a live sandbox.
   */
  cloudAgentSessionId: string | undefined;
};

function readEnrichment(current: CachedActiveSession | undefined): PreservedFields {
  return {
    // Every field here is already `T | undefined` on ActiveSession (the
    // router declares them `.optional()`), so a direct optional-chain read
    // is the field's exact contract — no narrowing needed. `organizationId`
    // is the one exception worth calling out: `null` means "the server said
    // personal" and must pass through as-is, never collapsed to undefined.
    createdOnPlatform: current?.createdOnPlatform,
    createdAt: current?.createdAt,
    updatedAt: current?.updatedAt,
    lastActivityAt: current?.lastActivityAt,
    organizationId: current?.organizationId,
    totalCostMicrodollars: current?.totalCostMicrodollars,
    associatedPr: current?.associatedPr,
    cloudAgentSessionId: current?.cloudAgentSessionId,
  };
}

type WithoutConnectionId<T> = Omit<T, 'connectionId'>;

function capabilitiesAreEqual(
  a: CachedActiveSession['capabilities'],
  b: CachedActiveSession['capabilities']
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return a.attachments === b.attachments;
}

function withEnrichmentAndConnectionId(
  row: WithoutConnectionId<IncomingWsSession>,
  current: CachedActiveSession | undefined,
  connectionId: string
): CachedActiveSession {
  const enrichment = readEnrichment(current);
  const status = effectiveStatus(row.status, current?.status);
  const title = current && isEnriched(current) ? current.title : row.title;
  const capabilities = row.capabilities ?? current?.capabilities;
  const statusUpdatedAt = status === current?.status ? current.statusUpdatedAt : undefined;
  const scheduledAt = row.scheduledAt;
  if (
    current !== undefined &&
    current.id === row.id &&
    current.status === status &&
    current.title === title &&
    current.gitUrl === row.gitUrl &&
    current.gitBranch === row.gitBranch &&
    current.connectionId === connectionId &&
    capabilitiesAreEqual(current.capabilities, capabilities) &&
    current.statusUpdatedAt === statusUpdatedAt &&
    current.scheduledAt === scheduledAt
  ) {
    return current;
  }
  return {
    id: row.id,
    status,
    // The tray title is DB-authoritative (the router enriches it from
    // cli_sessions_v2), so once a row has been through a tRPC fetch a heartbeat's
    // CLI title must not overwrite it — nothing propagates a cloud rename back to
    // the CLI, which is what made a renamed session flash its old name. An
    // unenriched row (never joined) still takes the wire title so a just-spawned
    // session shows something immediately.
    title: current && isEnriched(current) ? current.title : row.title,
    gitUrl: row.gitUrl,
    gitBranch: row.gitBranch,
    connectionId,
    capabilities,
    ...enrichment,
    // Socket statuses are undated; a changed status cannot inherit the cached time.
    statusUpdatedAt,
    // Wire wins, including omission: a CLI that reports `scheduled` with no
    // wake time must show scheduled with no time, not a cached timestamp.
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
  };
}

/**
 * Merge a `sessions.list` WS snapshot into the cache. Snapshot rows own the
 * CLI channel only: enrichment/attention/`capabilities` rules match the prior
 * wholesale merge, but cloud-agent sentinel rows absent from the snapshot are
 * preserved. Cloud rows are added/dropped exclusively by tRPC fetches — a
 * CLI-only snapshot must never wipe them.
 */
export function mergeSnapshotForActiveSessions(
  current: readonly CachedActiveSession[],
  snapshot: SessionsListData['sessions']
): CachedActiveSession[] {
  const currentById = new Map<string, CachedActiveSession>();
  for (const row of current) {
    currentById.set(row.id, row);
  }
  const snapshotIds = new Set<string>();
  const merged = snapshot.map(row => {
    snapshotIds.add(row.id);
    return withEnrichmentAndConnectionId(row, currentById.get(row.id), row.connectionId);
  });
  const preservedCloud = current.filter(
    row => row.connectionId === CLOUD_AGENT_CONNECTION_ID && !snapshotIds.has(row.id)
  );
  return [...merged, ...preservedCloud];
}

/**
 * Heartbeat merge: id-unique with latest-payload-wins.
 *
 * Stronger than web's `applyActiveSessionsHeartbeat`: in addition to
 * dropping cached rows whose `connectionId` matches the payload's
 * connectionId, this also drops cached rows whose session id appears in
 * the payload under a DIFFERENT connectionId — so ownership transfer
 * between CLIs (same session id, new owner) reflects the new owner on
 * the next heartbeat without leaving a stale copy under the old one.
 *
 * A non-attention heartbeat status does not overwrite a currently-held
 * attention status (sticky overlay for released CLIs).
 *
 * No cloud-sentinel special case needed: heartbeat payloads never carry
 * `connectionId === CLOUD_AGENT_CONNECTION_ID`, and the keep-loop already
 * retains foreign-connection rows (including the sentinel).
 */
export function mergeHeartbeatForActiveSessions(
  current: readonly CachedActiveSession[],
  payload: HeartbeatPayload
): CachedActiveSession[] {
  const currentById = new Map<string, CachedActiveSession>();
  for (const row of current) {
    currentById.set(row.id, row);
  }
  const payloadIds = new Set<string>();
  for (const row of payload.sessions) {
    payloadIds.add(row.id);
  }

  const result: CachedActiveSession[] = [];
  for (const row of payload.sessions) {
    const enriched = withEnrichmentAndConnectionId(
      row,
      currentById.get(row.id),
      payload.connectionId
    );
    result.push(enriched);
  }
  for (const row of current) {
    if (row.connectionId !== payload.connectionId && !payloadIds.has(row.id)) {
      result.push(row);
    }
  }
  if (result.length === current.length && result.every((row, index) => row === current[index])) {
    return current as CachedActiveSession[];
  }
  return result;
}

/**
 * Apply an explicit status transition (including leaving attention).
 * Unknown session ids are ignored — live cache only holds active rows. The
 * transition's own time replaces the row's `statusUpdatedAt`. An undated
 * transition preserves the cached time only when the status is unchanged.
 */
export function applySessionStatusUpdated(
  current: readonly CachedActiveSession[],
  update: SessionStatusUpdate
): CachedActiveSession[] {
  const scheduledAt = update.status === 'scheduled' ? (update.scheduledAt ?? undefined) : undefined;
  const statusUpdatedAt = update.statusUpdatedAt;
  const updateAt =
    statusUpdatedAt === undefined ? undefined : parseTimestamp(statusUpdatedAt).getTime();
  return current.map(row => {
    if (row.id !== update.sessionId) {
      return row;
    }
    // A delayed event that predates the row the server already returned must
    // not undo that newer status: the event says "needs input" while the row
    // already moved on, and applying it would hold the row there until the next
    // refresh. An event without a usable time keeps the old behaviour.
    if (updateAt !== undefined && Number.isFinite(updateAt) && row.statusUpdatedAt !== undefined) {
      const rowAt = parseTimestamp(row.statusUpdatedAt).getTime();
      if (Number.isFinite(rowAt) && updateAt < rowAt) {
        return row;
      }
    }
    if (
      row.status === update.status &&
      row.scheduledAt === scheduledAt &&
      (statusUpdatedAt === undefined || row.statusUpdatedAt === statusUpdatedAt)
    ) {
      return row;
    }
    const next: CachedActiveSession = { ...row, status: update.status };
    if (scheduledAt === undefined) {
      delete next.scheduledAt;
    } else {
      next.scheduledAt = scheduledAt;
    }
    if (statusUpdatedAt !== undefined) {
      next.statusUpdatedAt = statusUpdatedAt;
    } else if (row.status !== update.status) {
      delete next.statusUpdatedAt;
    }
    return next;
  });
}

/**
 * Optimistic tray rename. Unknown session ids are ignored — the live cache only
 * holds active rows.
 */
export function applyActiveSessionTitle(
  current: readonly CachedActiveSession[],
  sessionId: string,
  title: string
): CachedActiveSession[] {
  return current.map(row =>
    row.id === sessionId && row.title !== title ? { ...row, title } : row
  );
}

/**
 * Keep only the rows belonging to the selected personal/org context:
 * `undefined` = no filter, `null` = personal, a uuid = that organization.
 *
 * The router attributes every row it returns (`null` for a session with no
 * `cli_sessions_v2` row), so an absent `organizationId` here means the row was
 * inserted by the WS push path, which cannot carry one. Such a row is hidden in
 * ANY filtered context — strict equality against a `string | null` context drops
 * it — and reappears once the next tRPC fetch attributes it. Treating unknown as
 * personal instead would re-admit an out-of-context session on every heartbeat,
 * for the whole life of that session (D6).
 */
export function filterActiveSessionsByOrganization<T extends { organizationId?: string | null }>(
  sessions: readonly T[],
  organizationId: string | null | undefined
): T[] {
  if (organizationId === undefined) {
    return [...sessions];
  }
  return sessions.filter(session => session.organizationId === organizationId);
}

/**
 * Ids of every row in the active-sessions cache, WITHOUT the org-context
 * filter. Used to exclude active sessions from stored history the moment the
 * live state exists in the cache — including WS-written rows not yet
 * org-attributed — so a live session never renders as a stored-history twin
 * while it waits for enrichment. The pinned tray itself stays org-filtered,
 * so the pinned set is always a subset of this exclusion set.
 */
export function selectActiveExclusionIds(sessions: readonly { id: string }[]): Set<string> {
  return new Set(sessions.map(s => s.id));
}

/**
 * Drop rows for a disconnected CLI connection. No cloud-sentinel special
 * case needed: CLI disconnect ids never equal `CLOUD_AGENT_CONNECTION_ID`.
 */
export function removeActiveSessionsForConnection(
  current: readonly CachedActiveSession[],
  connectionId: string
): CachedActiveSession[] {
  return current.filter(row => row.connectionId !== connectionId);
}

/**
 * Heuristic: a row counts as "enriched" when at least one enrichment
 * field is set. Empty `createdOnPlatform` (e.g. `'unknown'`) is still a
 * real value from the tRPC router and counts as enriched; the trpc
 * pipeline is the source of truth for "the DB row has been joined in".
 * `organizationId` is sticky too but does NOT count — WS-inserted rows
 * never carry it, and the enrichment-retry cadence must not shift.
 */
export function isEnriched(row: CachedActiveSession): boolean {
  return ENRICHMENT_FIELDS.some(field => row[field] !== undefined);
}

export function hasUnenrichedLiveId(rows: readonly CachedActiveSession[]): boolean {
  return rows.some(row => !isEnriched(row));
}

/** Actions produced by routing a live-sync system event. */
type LiveSystemEventAction =
  | { type: 'write'; updater: (current: readonly CachedActiveSession[]) => CachedActiveSession[] }
  | {
      type: 'refresh';
      reason: Extract<ActiveSessionsStormReason, 'cli-connected' | 'cli-disconnected'>;
    };

/**
 * Pure routing for ActiveSessionsLiveSync system events. session.status.updated
 * and session.updated are included here so the owner can handle them via
 * onSystemEvent only. Blank `session.updated` titles are ignored so a
 * heartbeat-sticky row is never blanked.
 */
export function planLiveSystemEventActions(event: {
  event: string;
  data: unknown;
}): LiveSystemEventAction[] {
  if (event.event === 'sessions.list') {
    const sessions = parseSessionsListPayload(event.data);
    if (!sessions) {
      return [];
    }
    const roots = selectRootWsSessions(sessions);
    return [{ type: 'write', updater: current => mergeSnapshotForActiveSessions(current, roots) }];
  }
  if (event.event === 'sessions.heartbeat') {
    const payload = parseHeartbeatPayload(event.data);
    if (!payload) {
      return [];
    }
    const roots = selectRootWsSessions(payload.sessions);
    return [
      {
        type: 'write',
        updater: current =>
          mergeHeartbeatForActiveSessions(current, {
            connectionId: payload.connectionId,
            sessions: roots,
          }),
      },
    ];
  }
  if (event.event === 'session.status.updated') {
    const payload = parseSessionStatusUpdatedPayload(event.data);
    if (!payload) {
      return [];
    }
    return [
      {
        type: 'write',
        updater: current => applySessionStatusUpdated(current, payload),
      },
    ];
  }
  if (event.event === 'session.updated') {
    const parsed = sessionRowEventPayloadSchema.safeParse(event.data);
    const title = parsed.success ? parsed.data.session.title : null;
    if (!parsed.success || title == null || title.trim().length === 0) {
      return [];
    }
    return [
      {
        type: 'write',
        updater: current => applyActiveSessionTitle(current, parsed.data.session.sessionId, title),
      },
    ];
  }
  if (event.event === 'cli.disconnected') {
    const payload = parseCliConnectionPayload(event.data);
    if (!payload) {
      return [];
    }
    return [
      {
        type: 'write',
        updater: current => removeActiveSessionsForConnection(current, payload.connectionId),
      },
      { type: 'refresh', reason: 'cli-disconnected' },
    ];
  }
  if (event.event === 'cli.connected' && parseCliConnectionPayload(event.data)) {
    return [{ type: 'refresh', reason: 'cli-connected' }];
  }
  return [];
}
