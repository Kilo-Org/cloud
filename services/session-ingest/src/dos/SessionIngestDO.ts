import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import {
  PUBLIC_SHARED_WORKSPACE_DIRECTORY,
  collectPublicShareWorkspaceDirectories,
  createPublicShareTextProjector,
  decodeKiloSdkMessagesCursor,
  getSessionShareExpiresAt,
  hasPotentialPrivateWorkspaceMarker,
  projectPrivateWorkspaceObject,
  sessionIdSchema,
  sessionShareDurationSchema,
  sessionLiveSummarySchema,
  type SessionShareDuration,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import { MAX_SESSION_MODEL_ID_LENGTH } from '@kilocode/worker-utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import {
  desc,
  eq,
  getTableName,
  ne,
  gt,
  gte,
  lt,
  lte,
  and,
  or,
  inArray,
  isNull,
  isNotNull,
  like,
  sql,
  type SQL,
} from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';

import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cli_session_ingest_publications, cli_sessions_v2 } from '@kilocode/db/schema';
import {
  isSessionRetired,
  readCommittedSessionRetirement,
} from '../services/session-creation-fence';
import { RETHROW_UNTOUCHED, reportDbFailureOnce, retryDbOperation } from '../util/db-failure';
import { persistWorkspaceActivityForWorktree } from '../services/workspace-activity';
import { ingestItems, ingestMeta, agentNotificationDispatch } from '../db/sqlite-schema';
import {
  afterIngestOrderCursor,
  exportMessagePageWhere,
  ingestOrderCursor,
  type IngestOrderCursor,
} from './export-cursor';
import type { Env } from '../env';
import { MAX_INGEST_ITEM_BYTES, CLONE_WINDOW_MAX_BYTES } from '../util/ingest-limits';
import type { IngestBatch } from '../types/session-sync';
import { lockScopedUploadAccess } from '../ingest/scoped-upload';
import type { SessionDataItem } from '../types/session-sync';
import {
  MESSAGE_ITEM_ID_PREFIX,
  getAgentNotificationItemIdentity,
  getItemIdentity,
  getMessageItemIdentity,
  getPreviousPartItemIdentity,
  parseMessageItemIdentity,
  streamMessagePartRows,
} from '../util/compaction';
import { isItemWithinMessageCut } from '../util/message-cut';
import { cloneSourceRowBytes } from '../util/clone-window';
import { errorClass } from '../util/error-class';
import {
  extractNormalizedGitBranchFromItem,
  extractNormalizedGitUrlFromItem,
  extractNormalizedOrgIdFromItem,
  extractNormalizedParentIdFromItem,
  extractNormalizedPlatformFromItem,
  extractNormalizedTitleFromItem,
  extractSessionPrLink,
  extractStatusFromItem,
  extractStatusOccurredAtFromItem,
  extractStatusTransitionIdFromItem,
  assignExtractedPrLink,
  emptyPrLinkIncoming,
  type PrLinkChangeKey,
} from './session-ingest-extractors';
import {
  assistantExcerptIsComplete,
  attentionKindForNeedsInputStatus,
  buildAssistantExcerpt,
  completedAssistantMessageIdFromItemData,
  extractTextFromPartItemData,
  isCompletedStatus,
  isNeedsInputStatus,
  type AttentionSignal,
} from './session-ingest-attention';
import {
  adjustRunningAssistantCostUsd,
  assistantMessageCostUsd,
  computeSessionMetrics,
  COST_DIVERGENCE_TOLERANCE_USD,
  COST_PERSIST_THROTTLE_MS,
  decideLivePersist,
  missingActivityReason,
  INACTIVITY_TIMEOUT_MS,
  POST_CLOSE_DRAIN_MS,
  RUNNING_ASSISTANT_COST_META_KEY,
  runningAssistantCostMicrodollars,
  storedAssistantMessageCostUsd,
  storedMessageCostUsd,
  terminationReasonForClose,
  type TerminationReason,
} from './session-metrics';
import {
  readSessionMetricsWindow,
  SESSION_METRICS_WINDOW_MAX_BYTES,
  SESSION_METRICS_WINDOW_MAX_ROWS,
} from './session-metrics-window';
import {
  advanceRunningCostSeed,
  RUNNING_COST_SEED_CURSOR_META_KEY,
  RUNNING_COST_SEED_TOTAL_META_KEY,
  seedStoredRunningAssistantCostUsd,
} from './running-cost-seed';
import migrations from '../../drizzle/migrations';
import { migrationsCurrent } from '@kilocode/worker-utils';
import { hasStoredTable } from './migrations';
import { refreshGlanceableSessions } from '../remote-session-notifications';
import {
  applySessionLiveSummaryStatus,
  decideLiveSummaryPersist,
  EMPTY_SESSION_LIVE_SUMMARY_STATE,
  foldSessionLiveSummary,
  sessionLiveSummaryChanged,
  type SessionLiveSummaryState,
} from './session-live-summary';
import {
  MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES,
  PersonalDiffVerificationCache,
  createPreviousPartLayoutChecker,
  personalDiffVersion,
  readKiloSdkMessages,
  readKiloSdkSessionSnapshot,
  readLatestAssistantResult,
  readProvenPersonalDiff,
  readSessionDiff,
  type KiloSdkSessionSnapshotRead,
  type StoredSessionDiffRead,
} from './kilo-sdk-materialization';
import { mayReleaseStagedObject } from './staged-object-release';
import { precedesStatusTransition, resetAttentionStatusOnCliDisconnect } from '../ingest/metadata';
import {
  BRIEFING_MAX_INLINE_BYTES,
  BRIEFING_MAX_EXCERPT_SOURCE_ROWS,
  briefingExcerptUpdate,
  buildBriefingExcerpt,
  completedBriefingResponse,
  isFinalizedBriefingText,
  type BriefingExcerpt,
} from '../ingest/briefing-excerpt';
import { laterLastActivityAt } from '../ingest/last-activity';
import { enqueueProjectedR2Stream } from './public-share-stream';
import { higherTotalCostMicrodollars } from '../ingest/total-cost';
import {
  SHARE_INFO_KEY_PREFIX,
  shareInfoKey,
  readShareInfo,
  projectSharedSessionInfo,
  type ShareInfoMetaKey,
} from './session-share-info';

type LiveThrottleMetaKey =
  | 'lastActivityValueMs'
  | 'lastActivityPersistedAtMs'
  | 'lastActivityPersistedValueMs'
  | 'lastCostPersistedAtMs'
  | 'lastCostPersistedMicrodollars'
  | 'lastLiveSummaryPersistedAtMs';

type AlarmMetaKey = 'metricsAlarmAt' | 'replayCleanupAt';

type NumericMetaKey =
  | LiveThrottleMetaKey
  | AlarmMetaKey
  | typeof RUNNING_ASSISTANT_COST_META_KEY
  | typeof RUNNING_COST_SEED_CURSOR_META_KEY
  | typeof RUNNING_COST_SEED_TOTAL_META_KEY;

type IngestMetaKey =
  | ExtractableMetaKey
  | 'kiloUserId'
  | 'sessionId'
  | 'ingestVersion'
  | 'closeReason'
  | 'metricsEmitted'
  | 'deleted'
  | 'personalDiffOrganizationFence'
  | 'pendingPersonalDiffReceipt'
  | 'provenPersonalDiffVersion'
  | 'provenPersonalDiffUpload'
  | 'sessionReadyNotified'
  | 'liveSummaryState'
  | 'lastLiveSummaryPersisted'
  | 'lastBriefingExcerptPersisted'
  | 'metricsOrganizationId'
  | NumericMetaKey
  | ShareInfoMetaKey;

export const SHARE_INFO_TOO_LARGE_ERROR = 'Share snapshot is too large';

type ExtractableMetaKey =
  | 'title'
  | 'parentId'
  | 'platform'
  | 'orgId'
  | 'gitUrl'
  | 'gitBranch'
  | 'status'
  | 'statusOccurredAt'
  | 'statusTransitionId'
  | PrLinkChangeKey;

function writeIngestMetaIfChanged(
  db: DrizzleSqliteDODatabase,
  params: { key: IngestMetaKey; incomingValue: string | null }
): { changed: boolean; value: string | null } {
  const existing = db
    .select({ value: ingestMeta.value })
    .from(ingestMeta)
    .where(eq(ingestMeta.key, params.key))
    .get();
  const currentValue = existing?.value ?? null;

  if (currentValue === params.incomingValue) {
    return { changed: false, value: params.incomingValue };
  }

  db.insert(ingestMeta)
    .values({ key: params.key, value: params.incomingValue })
    .onConflictDoUpdate({ target: ingestMeta.key, set: { value: params.incomingValue } })
    .run();

  return { changed: true, value: params.incomingValue };
}

function hasIngestMeta(db: DrizzleSqliteDODatabase, key: IngestMetaKey): boolean {
  return (
    db.select({ value: ingestMeta.value }).from(ingestMeta).where(eq(ingestMeta.key, key)).get() !==
    undefined
  );
}

function readIngestMetaValue(db: DrizzleSqliteDODatabase, key: IngestMetaKey): string | null {
  const row = db
    .select({ value: ingestMeta.value })
    .from(ingestMeta)
    .where(eq(ingestMeta.key, key))
    .get();
  return row?.value ?? null;
}

const REPLAY_PREFIX = 'replayableDiff/';
const RETIRED_PREFIX = 'retired:';
const QUEUE_TERMINAL_PREFIX = 'terminalIngestUpload/';
const QUEUE_TERMINAL_TTL_MS = 14 * 24 * 60 * 60_000;
const REPLAY_CLEANUP_DELAY_MS = 60_000;
const REPLAY_STAGED_PREFIX = 'replayStagedAt/';
/** The offloaded diff shape whose staging is tracked by a `replayableDiff/` row. */
function isReplayableDiffKey(key: string): boolean {
  return key.includes('/session_diff/replayable/');
}
/** A replay object is not retired while its upload may still be materializing. */
const REPLAY_SOURCE_GRACE_MS = 10 * 60_000;

/**
 * How long a certified upload may wait for the queue to publish its proof. The queue retries for
 * at least three five-minute delays and backlog can delay a delivery past that, so the window is a
 * generous six hours from the first materialization. A late first delivery still gets a receipt.
 */
export const PERSONAL_DIFF_PENDING_MS = 6 * 60 * 60_000;

function pendingDiffProof(value: string | null) {
  if (value === null) return null;
  const separator = value.indexOf(':');
  const uploadSeparator = value.indexOf(':', separator + 1);
  if (separator <= 0 || uploadSeparator <= separator + 1) return null;
  const expiresAt = Number(value.slice(0, separator));
  const receipt = value.slice(separator + 1, uploadSeparator);
  const uploadKey = value.slice(uploadSeparator + 1);
  if (!Number.isSafeInteger(expiresAt) || !uploadKey || Date.now() >= expiresAt) return null;
  return { receipt, uploadKey, expiresAt };
}

function writeIngestMetaValue(
  db: DrizzleSqliteDODatabase,
  key: IngestMetaKey,
  value: string
): void {
  db.insert(ingestMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: ingestMeta.key, set: { value } })
    .run();
}

/** The running summary the previous batches left, or the empty value. */
function readLiveSummaryState(db: DrizzleSqliteDODatabase): SessionLiveSummaryState {
  const raw = readIngestMetaValue(db, 'liveSummaryState');
  if (raw === null) return EMPTY_SESSION_LIVE_SUMMARY_STATE;
  const parsed = sessionLiveSummarySchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : EMPTY_SESSION_LIVE_SUMMARY_STATE;
}

/** The value the last successful persist wrote, or null when none did. */
function readLiveSummaryPersisted(db: DrizzleSqliteDODatabase): SessionLiveSummary | null {
  const raw = readIngestMetaValue(db, 'lastLiveSummaryPersisted');
  if (raw === null) return null;
  const parsed = sessionLiveSummarySchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

type BriefingExcerptIdentity = Pick<BriefingExcerpt, 'messageId' | 'completedAt'>;

/** The excerpt identity the last live persist handed to Postgres, or null when none did. */
function readBriefingExcerptPersisted(db: DrizzleSqliteDODatabase): BriefingExcerptIdentity | null {
  const raw = readIngestMetaValue(db, 'lastBriefingExcerptPersisted');
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { messageId, completedAt } = parsed as { messageId?: unknown; completedAt?: unknown };
  if (typeof messageId !== 'string' || messageId.length === 0) return null;
  if (typeof completedAt !== 'string') return null;
  return { messageId, completedAt };
}

/**
 * Mirrors the SQL ordering in `briefingExcerptUpdate`: a candidate is newer on a later
 * `completedAt`, or on an equal one and a greater `messageId`. Both times are canonical ISO
 * strings, so comparing them as text matches comparing them as timestamps. The SQL guard orders
 * the ids with `COLLATE "C"`, which is byte order, so the ids are compared as their UTF-8 bytes
 * rather than by UTF-16 code unit.
 */
function briefingExcerptIsNewer(
  next: BriefingExcerptIdentity,
  last: BriefingExcerptIdentity | null
): boolean {
  if (last === null) return true;
  if (next.completedAt !== last.completedAt) return next.completedAt > last.completedAt;
  const left = new TextEncoder().encode(next.messageId);
  const right = new TextEncoder().encode(last.messageId);
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return left.length > right.length;
}

/** Records the excerpt the object is sending, so the next identical batch adds no column. */
function writeBriefingExcerptPersisted(
  db: DrizzleSqliteDODatabase,
  identity: BriefingExcerptIdentity
): void {
  writeIngestMetaValue(
    db,
    'lastBriefingExcerptPersisted',
    JSON.stringify({ messageId: identity.messageId, completedAt: identity.completedAt })
  );
}

function readIngestMetaNumber(db: DrizzleSqliteDODatabase, key: NumericMetaKey): number | null {
  const row = db
    .select({ value: ingestMeta.value })
    .from(ingestMeta)
    .where(eq(ingestMeta.key, key))
    .get();
  if (row?.value === null || row?.value === undefined) return null;
  const n = Number(row.value);
  return Number.isFinite(n) ? n : null;
}

function writeIngestMetaNumber(
  db: DrizzleSqliteDODatabase,
  key: NumericMetaKey,
  value: number
): void {
  const serialized = String(value);
  db.insert(ingestMeta)
    .values({ key, value: serialized })
    .onConflictDoUpdate({ target: ingestMeta.key, set: { value: serialized } })
    .run();
}

/**
 * Drops the incomplete-seed cursor and partial total in one statement, so every caller that
 * writes the complete running total leaves no seed progress behind.
 */
function clearRunningCostSeedMeta(db: DrizzleSqliteDODatabase): void {
  db.delete(ingestMeta)
    .where(
      inArray(ingestMeta.key, [RUNNING_COST_SEED_CURSOR_META_KEY, RUNNING_COST_SEED_TOTAL_META_KEY])
    )
    .run();
}

type CloneMetaKey =
  | 'cloneSourceSessionId'
  | 'cloneDestinationSessionId'
  | 'cloneNextCursor'
  | 'cloneRollingDigest'
  | 'cloneCopiedItemCount'
  | 'cloneCompleteSourceId'
  | 'cloneUpToMessageId'
  | 'cloneVerifyCursor'
  | 'cloneVerifyChain'
  | 'cloneVerifyRows';

function readCloneMeta(db: DrizzleSqliteDODatabase, key: CloneMetaKey): string | null {
  const row = db
    .select({ value: ingestMeta.value })
    .from(ingestMeta)
    .where(eq(ingestMeta.key, key))
    .get();
  return row?.value ?? null;
}

function writeCloneMeta(db: DrizzleSqliteDODatabase, key: CloneMetaKey, value: string): void {
  db.insert(ingestMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: ingestMeta.key, set: { value } })
    .run();
}

/**
 * Verification progress of a clone stage. It starts empty and advances one
 * source window at a time, so a source larger than one request budget is
 * verified over several requests instead of restarting.
 */
function readCloneVerification(db: DrizzleSqliteDODatabase): CloneVerificationProgress {
  const raw = readCloneMeta(db, 'cloneVerifyCursor');
  let verifyCursor: IngestOrderCursor | null = null;
  if (raw !== null) {
    try {
      verifyCursor = JSON.parse(raw) as IngestOrderCursor;
    } catch {
      verifyCursor = null;
    }
  }
  return {
    verifyCursor,
    verifyChain: readCloneMeta(db, 'cloneVerifyChain') ?? '',
    verifyRows: Number(readCloneMeta(db, 'cloneVerifyRows') ?? '0') || 0,
  };
}

function writeCloneVerification(
  db: DrizzleSqliteDODatabase,
  progress: CloneVerificationProgress
): void {
  writeCloneMeta(db, 'cloneVerifyCursor', JSON.stringify(progress.verifyCursor));
  writeCloneMeta(db, 'cloneVerifyChain', progress.verifyChain);
  writeCloneMeta(db, 'cloneVerifyRows', String(progress.verifyRows));
}

/**
 * Monotonic live-column write for cost, last_activity_at, and the session
 * card summary. Per-column CASE guards so concurrent waitUntil tasks commute.
 * Used by live ingest persists and the close-path emitSessionMetrics write.
 *
 * The summary has no order of its own, so it carries the activity time of
 * the batch that produced it (`atIso`) and is written only when that time is
 * not older than the stored activity. A slower in-flight write of an older
 * batch then leaves the newer summary in place, as the activity guard does.
 */
export async function persistLiveSessionColumns(
  connectionString: string,
  kiloUserId: string,
  sessionId: string,
  columns: {
    costMicrodollars?: number;
    lastActivityAtIso?: string;
    liveSummary?: { summary: SessionLiveSummary; atIso: string };
    briefingExcerpt?: { excerpt: BriefingExcerpt; receivedAtIso: string };
  },
  expectedOrganizationId?: string | null,
  onPersistedSession?: (session: { organizationId: string | null }) => void
): Promise<boolean> {
  const set: {
    total_cost_microdollars?: SQL;
    last_activity_at?: SQL;
    live_summary?: SQL;
    briefing_excerpt?: SQL;
  } = {};

  if (columns.costMicrodollars !== undefined) {
    set.total_cost_microdollars = higherTotalCostMicrodollars(columns.costMicrodollars);
  }

  if (columns.lastActivityAtIso !== undefined) {
    set.last_activity_at = laterLastActivityAt(columns.lastActivityAtIso);
  }

  if (columns.liveSummary !== undefined) {
    // Postgres reads every SET expression against the old row, so this guard
    // compares with the stored activity, not the value set beside it.
    const { summary, atIso } = columns.liveSummary;
    set.live_summary = sql`CASE
      WHEN ${cli_sessions_v2.last_activity_at} IS NULL
        OR ${cli_sessions_v2.last_activity_at} <= ${atIso}
      THEN ${JSON.stringify(summary)}::jsonb
      ELSE ${cli_sessions_v2.live_summary}
    END`;
  }

  if (columns.briefingExcerpt !== undefined) {
    const { excerpt, receivedAtIso } = columns.briefingExcerpt;
    set.briefing_excerpt = briefingExcerptUpdate(excerpt, receivedAtIso);
  }

  if (Object.keys(set).length === 0) return true;

  const db = getWorkerDb(connectionString);
  const update = (writer: Pick<typeof db, 'update'>) =>
    writer
      .update(cli_sessions_v2)
      .set(set)
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, kiloUserId))
      );
  let updatedSession:
    | { worktreeId: string | null; organizationId: string | null; parentSessionId: string | null }
    | undefined;
  const runUpdate = async (writer: Pick<typeof db, 'update'>) => {
    if (!columns.lastActivityAtIso && !onPersistedSession) {
      await update(writer);
      return;
    }
    const [row] = await update(writer).returning({
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      organizationId: cli_sessions_v2.organization_id,
      parentSessionId: cli_sessions_v2.parent_session_id,
    });
    updatedSession = row;
    if (row && onPersistedSession) {
      onPersistedSession({ organizationId: row.organizationId });
    }
  };
  if (expectedOrganizationId === undefined) {
    await runUpdate(db);
  } else {
    const updated = await db.transaction(async tx => {
      if (!(await lockScopedUploadAccess(tx, kiloUserId, sessionId, expectedOrganizationId))) {
        return false;
      }
      await runUpdate(tx);
      return true;
    });
    if (!updated) return false;
  }
  if (
    columns.lastActivityAtIso &&
    updatedSession?.worktreeId &&
    updatedSession.parentSessionId === null
  ) {
    await persistWorkspaceActivityForWorktree(
      db,
      kiloUserId,
      {
        worktreeId: updatedSession.worktreeId,
        organizationId: updatedSession.organizationId,
      },
      columns.lastActivityAtIso
    );
  }
  return true;
}

const INGEST_META_EXTRACTORS: Array<{
  key: ExtractableMetaKey;
  extract: (item: IngestBatch[number]) => string | null | undefined;
}> = [
  { key: 'title', extract: extractNormalizedTitleFromItem },
  { key: 'parentId', extract: extractNormalizedParentIdFromItem },
  { key: 'platform', extract: extractNormalizedPlatformFromItem },
  { key: 'orgId', extract: extractNormalizedOrgIdFromItem },
  { key: 'gitUrl', extract: extractNormalizedGitUrlFromItem },
  { key: 'gitBranch', extract: extractNormalizedGitBranchFromItem },
  { key: 'status', extract: extractStatusFromItem },
  { key: 'statusOccurredAt', extract: extractStatusOccurredAtFromItem },
  { key: 'statusTransitionId', extract: extractStatusTransitionIdFromItem },
];

type Changes = Array<{ name: ExtractableMetaKey; value: string | null }>;

export type IngestResult =
  | {
      accepted: true;
      changes: Changes;
      attentionSignals: AttentionSignal[];
      personalDiff?: { receipt: string; version: string };
    }
  | { accepted: false; reason: 'deleted' | 'scope_changed'; changes: never[] };
/** How many of the newest message rows to inspect when pairing an idle transition with the assistant turn that just finished. */
const COMPLETED_MESSAGE_SCAN_LIMIT = 50;

/**
 * Keys per `IN (...)` lookup. Durable Object SQLite binds at most 100 parameters per statement,
 * and the orphan cleanup looks up a whole `INGEST_CHUNK_MAX_ITEMS` (128) batch at once.
 */
const SCALAR_LOOKUP_MAX_KEYS = 90;

type PartExcerptRow = {
  id: number;
  ingested_at: number | null;
  item_id: string;
  item_data: string;
};

type PartExportRow = {
  id: number;
  ingested_at: number | null;
  item_id: string;
  item_data: string;
  item_data_r2_key: string | null;
};

type IngestLifecycleEvent =
  | { type: 'session_open' }
  | { type: 'session_close'; reason: TerminationReason };

export { afterIngestOrderCursor, ingestOrderCursor, type IngestOrderCursor };

export type CloneItemType = 'session' | 'message' | 'part' | 'session_diff';

export const CLONE_ITEM_TYPES: CloneItemType[] = ['session', 'message', 'part', 'session_diff'];

export type CloneBatchRow = {
  itemId: string;
  itemType: CloneItemType;
  itemData: string;
  itemDataR2Key: string | null;
  ingestedAt: number | null;
};

export type ExportCloneBatchResult = {
  rows: CloneBatchRow[];
  nextCursor: IngestOrderCursor | null;
  done: boolean;
};

/**
 * A clone stage is identified by source, destination, and the optional
 * inclusive message cut. Absent `upToMessageId` means the full transcript.
 */
export type CloneStageIdentity = {
  sourceSessionId: string;
  destinationSessionId: string;
  upToMessageId?: string;
};

export type StageCloneBatchParams = CloneStageIdentity & {
  rows: CloneBatchRow[];
  nextCursor: IngestOrderCursor | null;
  rollingDigest: string;
  copiedItemCount: number;
};

export type StageCloneBatchResult =
  | {
      status: 'staged';
      sourceSessionId: string;
      destinationSessionId: string;
      nextCursor: IngestOrderCursor | null;
      rollingDigest: string;
      copiedItemCount: number;
    }
  | { status: 'complete'; sourceSessionId: string; destinationSessionId: string }
  | {
      status: 'mismatch';
      storedSourceSessionId: string | null;
      storedDestinationSessionId: string | null;
    };

export type InspectCloneStageParams = CloneStageIdentity;

/** Verification progress a resumed clone request continues from. */
export type CloneVerificationProgress = {
  verifyCursor: IngestOrderCursor | null;
  verifyChain: string;
  verifyRows: number;
};

export type InspectCloneStageResult =
  | { status: 'empty' }
  | {
      /**
       * A finalized stage is trusted: the item count and digest it recorded are
       * returned so a repeat clone request never re-reads the source.
       */
      status: 'complete';
      sourceSessionId: string;
      destinationSessionId: string;
      rollingDigest: string;
      copiedItemCount: number;
    }
  | ({
      status: 'in_progress';
      sourceSessionId: string;
      destinationSessionId: string;
      nextCursor: IngestOrderCursor | null;
      rollingDigest: string;
      copiedItemCount: number;
    } & CloneVerificationProgress)
  | {
      status: 'mismatch';
      storedSourceSessionId: string | null;
      storedDestinationSessionId: string | null;
      storedStage: 'complete' | 'in_progress';
    };

export type StageCloneVerificationParams = CloneStageIdentity & CloneVerificationProgress;

export type StageCloneVerificationResult =
  | { status: 'staged' }
  | {
      status: 'mismatch';
      storedSourceSessionId: string | null;
      storedDestinationSessionId: string | null;
    };

export type FinalizeCloneStageParams = CloneStageIdentity & {
  finalDigest: string;
  finalItemCount: number;
};

export type FinalizeCloneStageResult =
  | { status: 'complete'; sourceSessionId: string; destinationSessionId: string }
  | {
      status: 'mismatch';
      storedSourceSessionId: string | null;
      storedDestinationSessionId: string | null;
    }
  | {
      status: 'digest_mismatch';
      expectedDigest: string;
      actualDigest: string;
      expectedItemCount: number;
      actualItemCount: number;
    }
  | { status: 'empty' };

type CloneStageState =
  | { kind: 'empty' }
  | {
      kind: 'complete';
      sourceSessionId: string;
      destinationSessionId: string;
      upToMessageId: string | null;
      rollingDigest: string;
      copiedItemCount: number;
    }
  | ({
      kind: 'in_progress';
      sourceSessionId: string;
      destinationSessionId: string;
      upToMessageId: string | null;
      nextCursor: IngestOrderCursor | null;
      rollingDigest: string;
      copiedItemCount: number;
    } & CloneVerificationProgress);

/** A stage built for another source, destination, or cut is a different clone. */
function isSameCloneStage(
  stage: Exclude<CloneStageState, { kind: 'empty' }>,
  params: CloneStageIdentity
): boolean {
  return (
    stage.sourceSessionId === params.sourceSessionId &&
    stage.destinationSessionId === params.destinationSessionId &&
    stage.upToMessageId === (params.upToMessageId ?? null)
  );
}

/**
 * One repeat of a scoped upload transaction whose retirement read hit a
 * transport fault, matching `readCommittedSessionRetirement`: the read runs
 * before any write in both scoped transactions, so the repeat never retries
 * an ambiguous write or commit.
 */
const SCOPED_RETIREMENT_READ_ATTEMPTS = 2;

/** No retirement read has failed in this attempt yet. */
const NO_RETIREMENT_READ_ERROR = Symbol('no retirement read error');

const LATEST_MIGRATION_MILLIS = migrations.journal.entries.at(-1)?.when ?? 0;

function emptySessionExportStream(): ReadableStream<Uint8Array> {
  const encoded = new TextEncoder().encode('{"info":{},"messages":[],"sessionDiff":[]}');
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoded);
      controller.close();
    },
  });
}

export class SessionIngestDO extends DurableObject<Env> {
  static {
    // Every marked method reads SQLite rows and, for the transcript reads, R2 bodies. None writes
    // storage, sets an alarm, or advances a cursor: a redelivered call returns the same answer.
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    retryable(
      this.prototype.isEmpty,
      this.prototype.isDeleted,
      this.prototype.hasMessageItem,
      this.prototype.inspectCloneStage,
      this.prototype.exportCloneBatch,
      this.prototype.readKiloSdkSessionSnapshot,
      this.prototype.readKiloSdkMessages,
      this.prototype.readLatestAssistantResult,
      this.prototype.readSessionDiff
    );
    /* oxlint-enable typescript/unbound-method */
  }

  private db: DrizzleSqliteDODatabase;
  private schemaReady = false;
  private migration: Promise<void> | undefined;
  private readonly activeR2Writes = new Set<Promise<unknown>>();
  private readonly replayStages = new Map<string, Set<Promise<unknown>>>();
  private readonly replayReleases = new Map<string, Promise<void>>();
  private cleanupOperation: Promise<void> | undefined;
  /** The excerpt a scheduled live persist carries, so an identical batch adds no column. */
  private briefingExcerptInFlight: BriefingExcerptIdentity | null = null;
  /** Count of live activity persists currently awaiting Postgres, so concurrent batches see them. */
  private activityPersistInFlightCount = 0;
  /** Monotonic row-mutation generation used to reject stale preselected history references. */
  private mutationGeneration = 0;
  private readonly personalDiffCache = new PersonalDiffVerificationCache();

  private bumpMutationGeneration(): void {
    this.mutationGeneration += 1;
  }

  private invalidatePersonalDiffCache(): void {
    this.personalDiffCache.invalidate();
  }

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = drizzle(state.storage, { logger: false });

    void state.blockConcurrencyWhile(async () => {
      if (migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) {
        this.schemaReady = true;
        return;
      }
      if (this.hasStoredSchema()) {
        await this.ensureMigrated();
      }
    });
  }

  private hasStoredSchema(): boolean {
    return this.schemaReady || hasStoredTable(this.db, getTableName(ingestItems));
  }

  private async ensureMigrated(): Promise<void> {
    if (this.schemaReady) return;
    this.migration ??= (async () => {
      if (!migrationsCurrent(this.db, LATEST_MIGRATION_MILLIS)) {
        await migrate(this.db, migrations);
      }
      this.schemaReady = true;
    })().catch((error: unknown) => {
      this.migration = undefined;
      throw error;
    });
    await this.migration;
  }

  /**
   * Runs one scoped upload transaction. Only a transport failure of the
   * retirement read repeats, once, on a fresh connection: `getWorkerDb`
   * builds a new single-use pool per call, and the read precedes the
   * publication upsert and the live write, so nothing ambiguous replays.
   * Every other failure (lock, upsert, live write, commit) propagates as-is.
   */
  private async runScopedUploadTransaction<T>(
    kiloUserId: string,
    sessionId: string,
    run: (
      db: WorkerDb,
      checkRetired: (tx: Pick<WorkerDb, 'select'>) => Promise<boolean>
    ) => Promise<T>
  ): Promise<T> {
    // Recorded per attempt, before the read rethrows: a rollback of the
    // broken transaction can reject with its own connection error and mask
    // the callback's, so the attempt classifies and reports this recorded
    // read failure instead of whatever the transaction boundary throws.
    let retirementReadError: unknown = NO_RETIREMENT_READ_ERROR;
    return retryDbOperation('session_retirement_read', {
      attempts: SCOPED_RETIREMENT_READ_ATTEMPTS,
      failureOf: () =>
        retirementReadError === NO_RETIREMENT_READ_ERROR ? RETHROW_UNTOUCHED : retirementReadError,
      run: () => {
        retirementReadError = NO_RETIREMENT_READ_ERROR;
        const checkRetired = async (tx: Pick<WorkerDb, 'select'>): Promise<boolean> => {
          try {
            return await isSessionRetired(tx, kiloUserId, sessionId);
          } catch (error) {
            retirementReadError = error;
            throw error;
          }
        };
        return run(getWorkerDb(this.env.HYPERDRIVE.connectionString), checkRetired);
      },
      onFinalFailure: (failure, attempt) => {
        reportDbFailureOnce('session_retirement_read', failure, { attempt });
        throw failure;
      },
    });
  }

  /**
   * Deletes the R2 blobs a refused scoped batch uploaded and no stored row
   * or replay record references. Every scoped refusal runs this, including
   * one decided by the local deletion marker before any transaction opens.
   */
  private cleanupRefusedScopedR2References(r2References: Record<string, string> | undefined): void {
    if (!r2References) return;
    const keys = Object.values(r2References);
    if (!this.hasStoredSchema()) {
      const orphaned = keys.filter(key => key.length > 0);
      if (orphaned.length > 0) {
        this.ctx.waitUntil(
          this.env.SESSION_INGEST_R2.delete(orphaned).catch(error => {
            console.error('Failed to clean up refused scoped ingest items', {
              errorClass: errorClass(error),
            });
          })
        );
      }
      return;
    }
    // Durable Object SQLite binds at most 100 parameters per statement, and one ingest RPC
    // may carry up to INGEST_CHUNK_MAX_ITEMS (128) keys, so the lookup splits to stay under
    // the ceiling; every chunk's hits have to land before a key counts as orphaned.
    const live = new Set<string>();
    for (let index = 0; index < keys.length; index += SCALAR_LOOKUP_MAX_KEYS) {
      const chunk = keys.slice(index, index + SCALAR_LOOKUP_MAX_KEYS);
      const referenced = this.db
        .select({ key: ingestItems.item_data_r2_key })
        .from(ingestItems)
        .where(inArray(ingestItems.item_data_r2_key, chunk))
        .all();
      for (const row of referenced) if (row.key !== null) live.add(row.key);
    }
    const orphaned = keys.filter(key => !live.has(key) && !this.replayableDiffRecord(key));
    if (orphaned.length > 0) {
      this.ctx.waitUntil(
        this.env.SESSION_INGEST_R2.delete(orphaned).catch(error => {
          console.error('Failed to clean up refused scoped ingest items', {
            errorClass: errorClass(error),
          });
        })
      );
    }
  }

  async ingestScoped(
    payload: IngestBatch,
    kiloUserId: string,
    sessionId: string,
    ingestVersion: number,
    ingestedAt: number,
    expectedOrganizationId: string | null,
    r2References?: Record<string, string>,
    personalUpload?: true | { uploadKey: string }
  ): Promise<IngestResult> {
    if (this.isDeleted()) {
      this.cleanupRefusedScopedR2References(r2References);
      return { accepted: false, reason: 'deleted', changes: [] };
    }
    const manifestSha256 = await sha256Hex(
      JSON.stringify({ payload, ingestVersion, ingestedAt, r2References, personalUpload })
    );

    let publicationRetired = false;
    const published = await this.runScopedUploadTransaction(
      kiloUserId,
      sessionId,
      (db, checkRetired) =>
        db.transaction(async tx => {
          publicationRetired = false;
          const authorization = await lockScopedUploadAccess(
            tx,
            kiloUserId,
            sessionId,
            expectedOrganizationId
          );
          // The row lock above serializes against a delete committing its retirement
          // rows, so this read on the transaction's own connection cannot miss a
          // retirement that committed while this ingest waited for the lock. It runs
          // before the authorization rejection because a completed delete already
          // removed the session row the lock looks for, leaving only the retirement
          // row: that batch is 'deleted', not 'scope_changed'.
          if (await checkRetired(tx)) {
            publicationRetired = true;
            return 'retired' as const;
          }
          if (!authorization) return false;
          const manifest = {
            publication_id: crypto.randomUUID(),
            organization_id: expectedOrganizationId,
            manifest_sha256: manifestSha256,
          };
          await tx
            .insert(cli_session_ingest_publications)
            .values({ session_id: sessionId, kilo_user_id: kiloUserId, ...manifest })
            .onConflictDoUpdate({
              target: [
                cli_session_ingest_publications.session_id,
                cli_session_ingest_publications.kilo_user_id,
              ],
              set: manifest,
            });
          return authorization;
        })
    ).catch((error: unknown) => {
      // A confirmed retirement ran no publication upsert, so a failure closing
      // this read-only transaction cannot make the batch ambiguous.
      if (publicationRetired) return 'retired' as const;
      throw error;
    });
    if (published === 'retired') {
      if (!this.schemaReady) await this.ensureMigrated();
      this.invalidatePersonalDiffCache();
      writeIngestMetaValue(this.db, 'deleted', 'true');
    }
    // An acknowledged writer commit authorizes this exact in-memory batch. A failed or
    // ambiguous commit cannot fall through to the live transcript.
    // Reacquire the same row revision and hold its lock through the synchronous SQLite write.
    const result: IngestResult =
      published === 'retired'
        ? { accepted: false, reason: 'deleted', changes: [] }
        : published
          ? await this.ingestBatch(
              payload,
              kiloUserId,
              sessionId,
              ingestVersion,
              ingestedAt,
              r2References,
              expectedOrganizationId,
              published.personalDiffEligible ? personalUpload : undefined,
              async apply => {
                let confirmedRetired = false;
                const applied = await this.runScopedUploadTransaction(
                  kiloUserId,
                  sessionId,
                  (db, checkRetired) =>
                    db.transaction(async tx => {
                      confirmedRetired = false;
                      const current = await lockScopedUploadAccess(
                        tx,
                        kiloUserId,
                        sessionId,
                        expectedOrganizationId
                      );
                      if (await checkRetired(tx)) {
                        confirmedRetired = true;
                        return false;
                      }
                      if (current === false || current.revision !== published.revision) {
                        return false;
                      }
                      return apply();
                    })
                ).catch((error: unknown) => {
                  // The retirement is a committed row this transaction only read,
                  // and `apply` never ran, so a failure closing the read-only
                  // transaction cannot make the batch ambiguous: it is refused
                  // as deleted. Any other failure keeps its original contract.
                  if (confirmedRetired) return false;
                  throw error;
                });
                // Outside the transaction's catch above, so a SQLite marker
                // failure propagates instead of reading as 'scope_changed'.
                if (confirmedRetired) {
                  this.invalidatePersonalDiffCache();
                  writeIngestMetaValue(this.db, 'deleted', 'true');
                }
                return applied;
              }
            )
          : { accepted: false, reason: 'scope_changed', changes: [] };

    if (!result.accepted) this.cleanupRefusedScopedR2References(r2References);
    return result;
  }

  async fencePersonalDiffForOrganization(): Promise<void> {
    if (this.isDeleted()) return;
    if (!this.schemaReady) await this.ensureMigrated();
    if (this.isDeleted()) return;
    this.writePersonalDiffOrganizationFence();
  }

  private writePersonalDiffOrganizationFence(): void {
    this.invalidatePersonalDiffCache();
    writeIngestMetaIfChanged(this.db, {
      key: 'personalDiffOrganizationFence',
      incomingValue: 'true',
    });
  }

  async ingest(
    payload: IngestBatch,
    kiloUserId: string,
    sessionId: string,
    ingestVersion = 0,
    ingestedAt?: number,
    r2References?: Record<string, string>,
    personalUpload?: true | { uploadKey: string }
  ): Promise<IngestResult> {
    return this.ingestBatch(
      payload,
      kiloUserId,
      sessionId,
      ingestVersion,
      ingestedAt,
      r2References,
      undefined,
      personalUpload
    );
  }

  private async ingestBatch(
    payload: IngestBatch,
    kiloUserId: string,
    sessionId: string,
    ingestVersion: number,
    ingestedAt?: number,
    r2References?: Record<string, string>,
    expectedOrganizationId?: string | null,
    personalUpload?: true | { uploadKey: string },
    withLiveWriteLock?: (apply: () => boolean) => Promise<boolean>
  ): Promise<IngestResult> {
    const diffCandidate =
      personalUpload && ingestedAt !== undefined
        ? payload.findLast(item => item.type === 'session_diff')
        : undefined;
    const candidateR2Key = diffCandidate ? r2References?.session_diff : undefined;
    const candidateBody =
      diffCandidate && !candidateR2Key ? JSON.stringify(diffCandidate.data) : undefined;
    const provenVersion =
      diffCandidate &&
      ingestedAt !== undefined &&
      (expectedOrganizationId === null ||
        (expectedOrganizationId === undefined && diffCandidate.orgId === null))
        ? await personalDiffVersion(ingestedAt, candidateBody ?? '{}', candidateR2Key)
        : null;
    let personalDiff: { receipt: string; version: string } | undefined;
    const refuseDeleted = async (): Promise<IngestResult> => {
      // Clean up any R2 blobs the caller uploaded for this now-deleted session
      if (r2References && expectedOrganizationId === undefined) {
        const keys = Object.values(r2References);
        if (keys.length > 0) {
          await this.env.SESSION_INGEST_R2.delete(keys);
        }
      }
      return { accepted: false, reason: 'deleted', changes: [] };
    };
    // A live write lock re-checks retirement inside its own transaction, after
    // its row lock, and gates the only side-effecting step (`applyLiveRows`)
    // below. Everything before that call is in-memory, so a scoped batch
    // needs only the local deletion marker here, not a standalone read.
    if (
      (withLiveWriteLock === undefined && (await this.isRetired(kiloUserId, sessionId))) ||
      this.isDeleted()
    ) {
      return refuseDeleted();
    }
    if (!this.schemaReady) {
      await this.ensureMigrated();
      if (
        (withLiveWriteLock === undefined && (await this.isRetired(kiloUserId, sessionId))) ||
        this.isDeleted()
      ) {
        return refuseDeleted();
      }
    }

    const incomingByKey: Record<ExtractableMetaKey, string | null | undefined> = {
      title: undefined,
      parentId: undefined,
      platform: undefined,
      orgId: undefined,
      gitUrl: undefined,
      gitBranch: undefined,
      status: undefined,
      statusOccurredAt: undefined,
      statusTransitionId: undefined,
      ...emptyPrLinkIncoming(),
    };

    const lifecycleEvents: IngestLifecycleEvent[] = [];
    const orphanedR2Keys: string[] = [];
    let retireReplacedDiff = false;
    // Executed upserts only (not stale-skipped). Activity = message|part; cost gate = message.
    let wroteActivityItem = false;
    let wroteAssistantMessageItem = false;
    // Sums of the message-row costs this batch replaces and stores, in USD. The running
    // session cost moves by (added - replaced) instead of re-reading the whole history.
    let replacedMessageCostUsd = 0;
    let addedMessageCostUsd = 0;
    // The same delta restricted to seeded rows already covered by an incomplete seed cursor.
    let seededReplacedMessageCostUsd = 0;
    let seededAddedMessageCostUsd = 0;
    // §4.10: in-batch {notificationId -> message} so the post-loop signal builder can
    // re-emit on replay without re-reading item_data from SQLite.
    const pendingAgentNotifications = new Map<string, string>();

    // The items this batch actually stored. The session card summary folds
    // only these: a stale item is an older version of a row the DO already
    // holds a newer one of, and folding it would move the summary back (an
    // old running state of a tool that already finished would revive its step).
    const storedItems: IngestBatch[number][] = [];

    // The stored rows and the running cost total commit together. A request that fails after
    // storing rows must not leave their contributions missing from the total: a retried batch
    // replaces identical rows, so it moves nothing, and a total that exists is never re-seeded.
    const writeLiveRows = () => {
      if (withLiveWriteLock && this.isDeleted()) return false;
      // A concurrent cleanup can retire a staged replay between the stage RPC and this write.
      // The key must never become the live diff after its body was handed to retirement.
      if (r2References) {
        for (const key of Object.values(r2References)) {
          if (!isReplayableDiffKey(key)) continue;
          const record = this.replayableDiffRecord(key);
          if (record === undefined || record.startsWith(RETIRED_PREFIX)) {
            throw new Error('Session ingest replay object was retired');
          }
        }
      }
      writeIngestMetaIfChanged(this.db, { key: 'kiloUserId', incomingValue: kiloUserId });
      writeIngestMetaIfChanged(this.db, { key: 'sessionId', incomingValue: sessionId });
      writeIngestMetaIfChanged(this.db, {
        key: 'ingestVersion',
        incomingValue: String(ingestVersion),
      });
      const priorRunningCostUsd = readIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY);
      const seedCursor =
        priorRunningCostUsd === null
          ? readIngestMetaNumber(this.db, RUNNING_COST_SEED_CURSOR_META_KEY)
          : null;
      let sawOrgHint = false;
      for (const item of payload) {
        const { item_id, item_type } = getItemIdentity(item);

        // The row this item replaces. A message row's contribution is stored beside the body
        // it was decided from, so this reads a column; only a row that predates the column
        // reads the body, which the projection returns for that case alone.
        const replacedMessageRow =
          item.type === 'message'
            ? this.db
                .select({
                  id: ingestItems.id,
                  ingested_at: ingestItems.ingested_at,
                  item_data_r2_key: ingestItems.item_data_r2_key,
                  cost_usd: ingestItems.cost_usd,
                  legacy_item_data: sql<
                    string | null
                  >`CASE WHEN ${ingestItems.cost_usd} IS NULL THEN ${ingestItems.item_data} END`,
                })
                .from(ingestItems)
                .where(eq(ingestItems.item_id, item_id))
                .get()
            : undefined;
        const replacedItemRow =
          item.type === 'message' || ingestedAt === undefined
            ? undefined
            : this.db
                .select({
                  ingested_at: ingestItems.ingested_at,
                  item_data_r2_key: ingestItems.item_data_r2_key,
                })
                .from(ingestItems)
                .where(eq(ingestItems.item_id, item_id))
                .get();
        const replacedRow = replacedMessageRow ?? replacedItemRow;

        // Check timestamp guard: skip if existing row has a newer ingested_at.
        // Also read the existing R2 key so we can clean up orphaned blobs.
        if (ingestedAt !== undefined) {
          const existingIngestedAt = replacedRow?.ingested_at;
          const existingR2Key = replacedRow?.item_data_r2_key;
          const previousItem =
            item.type === 'part'
              ? this.db
                  .select({ ingested_at: ingestItems.ingested_at })
                  .from(ingestItems)
                  .where(
                    and(
                      eq(
                        ingestItems.item_id,
                        getPreviousPartItemIdentity(item.data.messageID, item.data.id)
                      ),
                      eq(ingestItems.item_type, 'part')
                    )
                  )
                  .get()
              : undefined;
          const existingIsNewer =
            existingIngestedAt !== null &&
            existingIngestedAt !== undefined &&
            existingIngestedAt > ingestedAt;
          const previousIsNewer =
            previousItem?.ingested_at !== null &&
            previousItem?.ingested_at !== undefined &&
            previousItem.ingested_at > ingestedAt;
          if (existingIsNewer || previousIsNewer) {
            // Item is stale — if the caller wrote an R2 blob for it, that blob is orphaned
            const newR2Key = r2References?.[item_id];
            if (newR2Key && newR2Key !== existingR2Key && !this.replayableDiffRecord(newR2Key)) {
              orphanedR2Keys.push(newR2Key);
            }
            continue;
          }
          // If the existing row pointed to a different R2 blob, it will be orphaned after upsert
          const newR2Key = r2References?.[item_id] ?? null;
          if (existingR2Key && existingR2Key !== newR2Key) {
            const replay = this.replayableDiffRecord(existingR2Key);
            if (replay?.startsWith(RETIRED_PREFIX)) {
              retireReplacedDiff = true;
            } else if (replay === undefined) {
              orphanedR2Keys.push(existingR2Key);
            }
          }
        }

        const r2Key = r2References?.[item_id];
        let itemDataJson = '{}';
        if (!r2Key) itemDataJson = JSON.stringify(item.data);
        else if (item.type === 'part' && typeof item.data.type === 'string') {
          itemDataJson = item.data.type === 'text' ? '{"type":"text"}' : '{"type":"other"}';
        }
        const itemDataR2Key = r2Key ?? null;
        // A message row stores its contribution beside the body it was decided from, so a
        // later version of the row moves the running total without reading that body. An
        // offloaded body is not read by the recomputation either, so it contributes nothing.
        const itemCostUsd =
          item.type === 'message'
            ? itemDataR2Key === null
              ? assistantMessageCostUsd(item.data)
              : 0
            : null;

        this.db
          .insert(ingestItems)
          .values({
            item_id,
            item_type,
            item_data: itemDataJson,
            item_data_r2_key: itemDataR2Key,
            ingested_at: ingestedAt ?? null,
            cost_usd: itemCostUsd,
          })
          .onConflictDoUpdate({
            target: ingestItems.item_id,
            set: {
              item_type,
              item_data: itemDataJson,
              item_data_r2_key: itemDataR2Key,
              ingested_at: ingestedAt ?? null,
              cost_usd: itemCostUsd,
            },
          })
          .run();
        if (item.type === 'part') {
          // A part row can also exist under the older `<messageID>/<partID>` id. The row just
          // written supersedes it, so remove it to leave one row per part; the item-type and
          // timestamp guards keep the delete on a superseded copy of the same part.
          const superseded = this.db
            .delete(ingestItems)
            .where(
              and(
                eq(
                  ingestItems.item_id,
                  getPreviousPartItemIdentity(item.data.messageID, item.data.id)
                ),
                eq(ingestItems.item_type, 'part'),
                ingestedAt === undefined
                  ? undefined
                  : or(isNull(ingestItems.ingested_at), lte(ingestItems.ingested_at, ingestedAt))
              )
            )
            .returning({ item_data_r2_key: ingestItems.item_data_r2_key })
            .all();
          for (const row of superseded) {
            if (row.item_data_r2_key) orphanedR2Keys.push(row.item_data_r2_key);
          }
        }
        storedItems.push(item);

        if (item.type === 'message' || item.type === 'part') {
          wroteActivityItem = true;
        }
        // Cost gate is assistant-only (computeRunningAssistantCostUsd sums role:assistant).
        // data is looseObject — role is optional at the type level; cheap property check, no parse.
        if (item.type === 'message' && (item.data as { role?: unknown }).role === 'assistant') {
          wroteAssistantMessageItem = true;
        }
        // An offloaded body is not scanned, so it contributes nothing — the same rule the
        // full recomputation applies to a stored row.
        if (item.type === 'message') {
          const replacedCostUsd = storedMessageCostUsd(replacedMessageRow);
          const addedCostUsd = itemCostUsd ?? 0;
          replacedMessageCostUsd += replacedCostUsd;
          addedMessageCostUsd += addedCostUsd;
          // A row the incomplete seed already summed keeps its id when replaced, so move the
          // partial seed total by the same (new - old) delta the complete total uses.
          if (
            seedCursor !== null &&
            replacedMessageRow !== undefined &&
            replacedMessageRow.id <= seedCursor
          ) {
            seededReplacedMessageCostUsd += replacedCostUsd;
            seededAddedMessageCostUsd += addedCostUsd;
          }
        }

        // §4.10: agent_notification items carry no state transition, so the DO durably tracks
        // per-identity dispatch state alongside the item. Insert-if-absent keeps replays from
        // re-arming an already-pending identity; the row is only flipped to `dispatched` after
        // the caller reports a terminal local decision. The ingest response will emit the
        // signal below whenever this row's state is `pending`.
        if (item.type === 'agent_notification') {
          const identity = getAgentNotificationItemIdentity(item.data.id);
          const inserted = this.db
            .insert(agentNotificationDispatch)
            .values({ identity, state: 'pending', created_at: Date.now() })
            .onConflictDoNothing({ target: agentNotificationDispatch.identity })
            .returning({ state: agentNotificationDispatch.state })
            .get();
          // Insert-if-absent: only a fresh row (returning populated) is `pending` for this batch.
          // A replay where the row was already `dispatched` must not re-emit the signal.
          if (inserted) {
            pendingAgentNotifications.set(item.data.id, item.data.message);
          } else {
            const existing = this.db
              .select({ state: agentNotificationDispatch.state })
              .from(agentNotificationDispatch)
              .where(eq(agentNotificationDispatch.identity, identity))
              .get();
            if (existing?.state === 'pending') {
              pendingAgentNotifications.set(item.data.id, item.data.message);
            }
          }
        }

        const olderThanIncomingStatus =
          item.type === 'session_status' &&
          precedesStatusTransition(
            {
              occurredAt: item.data.occurredAt ?? null,
              transitionId: item.data.transitionId ?? null,
            },
            {
              occurredAt: incomingByKey.statusOccurredAt ?? null,
              transitionId: incomingByKey.statusTransitionId ?? null,
            }
          );
        if (
          item.type === 'session_diff' &&
          (expectedOrganizationId === undefined
            ? item.orgId != null
            : expectedOrganizationId !== null)
        ) {
          sawOrgHint = true;
        }
        for (const extractor of INGEST_META_EXTRACTORS) {
          if (
            expectedOrganizationId !== undefined &&
            (extractor.key === 'parentId' || extractor.key === 'orgId')
          )
            continue;
          if (
            olderThanIncomingStatus &&
            (extractor.key === 'status' ||
              extractor.key === 'statusOccurredAt' ||
              extractor.key === 'statusTransitionId')
          )
            continue;
          const maybeValue = extractor.extract(item);
          if (maybeValue !== undefined) {
            incomingByKey[extractor.key] = maybeValue;
          }
        }

        // session_pr_link emits the whole tuple atomically (or nothing), so the change
        // map always receives all five keys together.
        const prLink = extractSessionPrLink(item);
        if (prLink !== undefined) {
          assignExtractedPrLink(incomingByKey, prLink);
        }

        if (ingestVersion >= 1) {
          if (item.type === 'session_open') {
            lifecycleEvents.push({ type: 'session_open' });
          } else if (item.type === 'session_close') {
            lifecycleEvents.push({
              type: 'session_close',
              reason: terminationReasonForClose(item.data.reason),
            });
          }
        }
      }
      if (sawOrgHint) {
        this.writePersonalDiffOrganizationFence();
      }
      if (storedItems.some(item => item.type === 'session_diff')) {
        const version =
          provenVersion &&
          diffCandidate &&
          storedItems.includes(diffCandidate) &&
          this.isPersonalDiffSession()
            ? provenVersion
            : null;
        const pendingUpload = typeof personalUpload === 'object' ? personalUpload : undefined;
        const exactReplay =
          pendingUpload !== undefined &&
          version !== null &&
          readIngestMetaValue(this.db, 'provenPersonalDiffUpload') === pendingUpload.uploadKey &&
          readIngestMetaValue(this.db, 'provenPersonalDiffVersion') === version;
        if (!exactReplay) {
          const existingPending = pendingDiffProof(
            readIngestMetaValue(this.db, 'pendingPersonalDiffReceipt')
          );
          // The window starts when the diff is first materialized, so a first delivery that
          // arrives late still publishes. A redelivery of the same upload keeps its deadline.
          const expiresAt = pendingUpload
            ? existingPending?.uploadKey === pendingUpload.uploadKey
              ? existingPending.expiresAt
              : Date.now() + PERSONAL_DIFF_PENDING_MS
            : 0;
          if (
            pendingUpload &&
            version !== null &&
            Number.isSafeInteger(expiresAt) &&
            Date.now() < expiresAt
          ) {
            personalDiff = { receipt: crypto.randomUUID(), version };
          }
          writeIngestMetaIfChanged(this.db, {
            key: 'pendingPersonalDiffReceipt',
            incomingValue:
              personalDiff && pendingUpload
                ? `${expiresAt}:${personalDiff.receipt}:${pendingUpload.uploadKey}`
                : null,
          });
          writeIngestMetaIfChanged(this.db, {
            key: 'provenPersonalDiffVersion',
            incomingValue: personalUpload === true ? version : null,
          });
          writeIngestMetaIfChanged(this.db, {
            key: 'provenPersonalDiffUpload',
            incomingValue: null,
          });
        }
      }

      // Same transaction as the rows, so the total cannot miss a stored contribution.
      if (priorRunningCostUsd !== null && replacedMessageCostUsd !== addedMessageCostUsd) {
        writeIngestMetaNumber(
          this.db,
          RUNNING_ASSISTANT_COST_META_KEY,
          adjustRunningAssistantCostUsd(
            priorRunningCostUsd,
            replacedMessageCostUsd,
            addedMessageCostUsd
          )
        );
      } else if (
        priorRunningCostUsd === null &&
        seedCursor !== null &&
        seededReplacedMessageCostUsd !== seededAddedMessageCostUsd
      ) {
        const seedTotal = readIngestMetaNumber(this.db, RUNNING_COST_SEED_TOTAL_META_KEY) ?? 0;
        writeIngestMetaNumber(
          this.db,
          RUNNING_COST_SEED_TOTAL_META_KEY,
          adjustRunningAssistantCostUsd(
            seedTotal,
            seededReplacedMessageCostUsd,
            seededAddedMessageCostUsd
          )
        );
      }
      if (retireReplacedDiff && !hasIngestMeta(this.db, 'replayCleanupAt')) {
        writeIngestMetaNumber(this.db, 'replayCleanupAt', Date.now() + REPLAY_CLEANUP_DELAY_MS);
      }
      return true;
    };
    let activityInFlightClaimed = false;
    const releaseActivityInFlightClaim = () => {
      if (!activityInFlightClaimed) return;
      activityInFlightClaimed = false;
      this.activityPersistInFlightCount = Math.max(0, this.activityPersistInFlightCount - 1);
    };
    const applyLiveRows = () => {
      const ok = this.ctx.storage.transactionSync(writeLiveRows);
      if (ok) {
        this.bumpMutationGeneration();
        if (storedItems.some(item => item.type === 'session_diff')) {
          this.invalidatePersonalDiffCache();
        }
      }
      // Mark activity as in flight synchronously when rows commit to SQLite,
      // before any post-commit await (scoped Postgres COMMIT or scheduleAlarm)
      // can let a concurrent ingest observe stored rows with null activity meta.
      if (ok && wroteActivityItem && !activityInFlightClaimed) {
        this.activityPersistInFlightCount += 1;
        activityInFlightClaimed = true;
      }
      return ok;
    };
    try {
      const applied = withLiveWriteLock ? await withLiveWriteLock(applyLiveRows) : applyLiveRows();
      if (!applied) {
        return {
          accepted: false,
          reason: this.isDeleted() ? 'deleted' : 'scope_changed',
          changes: [],
        };
      }

      // Lifecycle side effects (metrics alarm, open/close meta) run before any incoming
      // metadata is committed, so a failed alarm write leaves that metadata unreported.
      if (this.isDeleted()) return { accepted: false, reason: 'deleted', changes: [] };
      if (ingestVersion >= 1) {
        // v1 clients send explicit open/close pairs. Only those events drive alarms.
        if (
          lifecycleEvents.length === 0 &&
          expectedOrganizationId !== undefined &&
          hasIngestMeta(this.db, 'metricsAlarmAt')
        ) {
          this.attributeMetricsTurn(expectedOrganizationId);
        }
        for (const event of lifecycleEvents) {
          if (this.isDeleted()) return { accepted: false, reason: 'deleted', changes: [] };
          if (event.type === 'session_open') {
            // New turn starting — clear prior emission so metrics are re-computed.
            this.db
              .delete(ingestMeta)
              .where(inArray(ingestMeta.key, ['metricsEmitted', 'closeReason']))
              .run();
            await this.scheduleAlarm(
              Date.now() + INACTIVITY_TIMEOUT_MS,
              expectedOrganizationId,
              true
            );
          } else {
            writeIngestMetaIfChanged(this.db, {
              key: 'closeReason',
              incomingValue: event.reason,
            });
            await this.scheduleAlarm(Date.now() + POST_CLOSE_DRAIN_MS, expectedOrganizationId);
          }
        }
        // Events without open/close (stragglers) don't touch the alarm.
      } else {
        // v0 (legacy): no open/close signals, rely on inactivity timeout.
        await this.scheduleAlarm(Date.now() + INACTIVITY_TIMEOUT_MS, expectedOrganizationId);
      }

      // Read before the write loop below persists incoming values: whether this session had ever
      // reported a status. The first-ever status write also registers as a change, and a
      // full-history backfill of an already-idle session must not push about an old turn.
      const hadPriorStatus = hasIngestMeta(this.db, 'status');
      const previousStatusOccurredAt = incomingByKey.statusOccurredAt
        ? readIngestMetaValue(this.db, 'statusOccurredAt')
        : null;
      const previousStatusTransitionId = incomingByKey.statusOccurredAt
        ? readIngestMetaValue(this.db, 'statusTransitionId')
        : null;
      const historicalStatus =
        incomingByKey.statusOccurredAt != null &&
        precedesStatusTransition(
          {
            occurredAt: incomingByKey.statusOccurredAt,
            transitionId: incomingByKey.statusTransitionId ?? null,
          },
          { occurredAt: previousStatusOccurredAt, transitionId: previousStatusTransitionId }
        );

      // Postgres owns validation and replay idempotency: every extracted metadata key
      // leaves the DO on every delivery, even when it equals the local value or a
      // previous write was refused. DO SQLite keeps only the local state it still
      // needs: status transition ordering, attention signals, live summary folding,
      // and the conservative orgId/personal-diff fence.
      const changes: Changes = [];
      let localStatusChange: { name: 'status'; value: string | null } | undefined;
      for (const key of Object.keys(incomingByKey) as ExtractableMetaKey[]) {
        const incoming = incomingByKey[key];
        if (incoming === undefined) continue;
        changes.push({ name: key, value: incoming });
        if (key === 'status' || key === 'statusOccurredAt' || key === 'statusTransitionId') {
          if (historicalStatus) continue;
          const meta = writeIngestMetaIfChanged(this.db, {
            key,
            incomingValue: incoming,
          });
          if (key === 'status' && meta.changed) {
            localStatusChange = { name: 'status', value: meta.value };
          }
        } else if (key === 'orgId') {
          writeIngestMetaIfChanged(this.db, { key, incomingValue: incoming });
        }
      }

      // Clean up orphaned R2 blobs after metadata is persisted. R2 is external I/O,
      // so awaiting it before metadata writes can let another DO request interleave
      // and then be overwritten by stale pre-await metadata from this request.
      if (orphanedR2Keys.length > 0) {
        this.ctx.waitUntil(
          this.env.SESSION_INGEST_R2.delete(orphanedR2Keys).catch(error => {
            console.error('Failed to delete orphaned session-ingest R2 blobs', {
              kiloUserId,
              sessionId,
              count: orphanedR2Keys.length,
              error: error instanceof Error ? error.message : String(error),
            });
          })
        );
      }
      if (retireReplacedDiff) {
        await this.scheduleAlarm();
        this.ctx.waitUntil(this.reclaimRetiredDiffs().catch(() => undefined));
      }

      // Live activity + cost Postgres persist (items 7 + 17). Not via applyMetadataChanges
      // (avoids per-tick WS fanout). Throttle meta advances only after a successful write.
      const statusChangeForLive = localStatusChange;
      const idleTransition =
        statusChangeForLive !== undefined && isCompletedStatus(statusChangeForLive.value);
      const statusValue = statusChangeForLive?.value ?? readIngestMetaValue(this.db, 'status');
      const nowMsLive = Date.now();

      // Session card summary: fold this batch into the running value and apply
      // the status transition. Only the derived summary leaves the DO.
      const priorLiveSummary = readLiveSummaryState(this.db);
      const foldedLiveSummary = foldSessionLiveSummary(priorLiveSummary, storedItems, statusValue);
      const currentLiveSummaryState =
        statusChangeForLive === undefined
          ? foldedLiveSummary
          : applySessionLiveSummaryStatus(foldedLiveSummary, statusChangeForLive.value);
      const currentLiveSummaryChanged = sessionLiveSummaryChanged(
        priorLiveSummary,
        currentLiveSummaryState
      );
      if (currentLiveSummaryChanged) {
        writeIngestMetaValue(this.db, 'liveSummaryState', JSON.stringify(currentLiveSummaryState));
      }
      const lastPersistedLiveSummary = readLiveSummaryPersisted(this.db);
      const currentLiveSummary = currentLiveSummaryState;
      const liveSummaryVisibleChanged = sessionLiveSummaryChanged(
        lastPersistedLiveSummary ?? EMPTY_SESSION_LIVE_SUMMARY_STATE,
        currentLiveSummary
      );
      const liveSummaryFailureChanged =
        (lastPersistedLiveSummary?.failure?.kind ?? null) !==
        (currentLiveSummary.failure?.kind ?? null);
      const liveSummaryDecision = decideLiveSummaryPersist({
        nowMs: nowMsLive,
        statusTransition: statusChangeForLive !== undefined,
        failureChanged: liveSummaryFailureChanged,
        lastPersistedAtMs: readIngestMetaNumber(this.db, 'lastLiveSummaryPersistedAtMs'),
      });

      // Only read the stored cost total when the cost-persist window is open (KB-3).
      // Window needs no cost value: idle forces (D17), else assistant upsert + 30s throttle.
      const nowMs = Date.now();
      const lastCostPersistedAtMs = readIngestMetaNumber(this.db, 'lastCostPersistedAtMs');
      const costWindowOpen =
        idleTransition ||
        (wroteAssistantMessageItem &&
          (lastCostPersistedAtMs === null ||
            nowMs - lastCostPersistedAtMs >= COST_PERSIST_THROTTLE_MS));

      // The running cost is committed with the rows, so a persist reads a stored total instead
      // of the session's message history. A session without one — created before the total
      // existed, or a clone destination — seeds it from its stored rows in bounded steps that
      // sum the stored contribution of every message row, reading a body only for a row that
      // predates the column. An incomplete step persists only its cursor and partial total so
      // the next request resumes; the running total lands after the step that completes the
      // scan, so the key marks a complete seed and a later batch never repeats it.
      let runningCostUsd = readIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY);
      if (runningCostUsd === null && costWindowOpen) {
        const storedSeedCursor = readIngestMetaNumber(this.db, RUNNING_COST_SEED_CURSOR_META_KEY);
        const storedSeedTotal = readIngestMetaNumber(this.db, RUNNING_COST_SEED_TOTAL_META_KEY);
        const seed = advanceRunningCostSeed(this.db, {
          cursor: storedSeedCursor,
          initialTotalCostUsd: storedSeedTotal ?? 0,
          budget: {
            maxRows: SESSION_METRICS_WINDOW_MAX_ROWS,
            maxBodyBytes: SESSION_METRICS_WINDOW_MAX_BYTES,
          },
        });
        if (seed.complete) {
          const completeTotalUsd = seed.totalCostUsd;
          runningCostUsd = completeTotalUsd;
          this.ctx.storage.transactionSync(() => {
            writeIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY, completeTotalUsd);
            // Small sessions that finish on their first step never wrote seed progress.
            if (storedSeedCursor !== null || storedSeedTotal !== null) {
              clearRunningCostSeedMeta(this.db);
            }
          });
        } else {
          this.ctx.storage.transactionSync(() => {
            if (seed.nextCursor !== null) {
              writeIngestMetaNumber(this.db, RUNNING_COST_SEED_CURSOR_META_KEY, seed.nextCursor);
            }
            writeIngestMetaNumber(this.db, RUNNING_COST_SEED_TOTAL_META_KEY, seed.totalCostUsd);
          });
        }
      }

      const currentCostMicrodollars =
        costWindowOpen && runningCostUsd !== null
          ? runningAssistantCostMicrodollars(runningCostUsd)
          : null;

      const lastActivityValueMs = ingestedAt ?? nowMs;
      const lastActivityPersistedValueMs = readIngestMetaNumber(
        this.db,
        'lastActivityPersistedValueMs'
      );
      const decision = decideLivePersist({
        nowMs,
        wroteActivityItem,
        wroteAssistantMessageItem,
        idleTransition,
        lastActivityValueMs,
        lastActivityPersistedAtMs: readIngestMetaNumber(this.db, 'lastActivityPersistedAtMs'),
        lastActivityPersistedValueMs,
        currentCostMicrodollars,
        lastCostPersistedAtMs,
        lastCostPersistedMicrodollars: readIngestMetaNumber(
          this.db,
          'lastCostPersistedMicrodollars'
        ),
      });
      // A session that did work but never wrote an activity time drops out of
      // the live list with no error anywhere: name it where persistence is
      // decided, once per offending batch, until activity lands. Guard against
      // in-flight activity writes, cloned sessions, and empty busy->idle turns.
      const activityPersistInFlight =
        this.activityPersistInFlightCount > (activityInFlightClaimed ? 1 : 0);
      const mayNeedMissingCheck =
        !decision.persistActivity &&
        lastActivityPersistedValueMs === null &&
        !activityPersistInFlight;
      const isClonedSession =
        mayNeedMissingCheck &&
        (readCloneMeta(this.db, 'cloneSourceSessionId') !== null ||
          readCloneMeta(this.db, 'cloneCompleteSourceId') !== null);
      const hasStoredActivityItem =
        mayNeedMissingCheck &&
        !isClonedSession &&
        idleTransition &&
        hadPriorStatus &&
        (wroteActivityItem ||
          this.db
            .select({ id: ingestItems.id })
            .from(ingestItems)
            .where(inArray(ingestItems.item_type, ['message', 'part']))
            .limit(1)
            .get() !== undefined);
      const missingActivity = missingActivityReason({
        decision,
        currentCostMicrodollars,
        lastActivityPersistedValueMs,
        activityPersistInFlight,
        isClonedSession,
        hasStoredActivityItem,
        idleTransition,
        hadPriorStatus,
      });
      if (missingActivity !== null) {
        console.warn(
          JSON.stringify({
            event: 'session_ingest_activity_missing',
            reason: missingActivity,
            sessionId,
          })
        );
      }

      const briefingResponseChanged = storedItems.some(
        item =>
          (item.type === 'message' && completedBriefingResponse(item.data) !== undefined) ||
          (item.type === 'part' && isFinalizedBriefingText(item.data))
      );
      if (decision.persistActivity || decision.persistCost || briefingResponseChanged) {
        const columns: {
          costMicrodollars?: number;
          lastActivityAtIso?: string;
          liveSummary?: { summary: SessionLiveSummary; atIso: string };
          briefingExcerpt?: { excerpt: BriefingExcerpt; receivedAtIso: string };
        } = {};
        if (decision.persistCost && currentCostMicrodollars !== null) {
          columns.costMicrodollars = currentCostMicrodollars;
        }
        if (decision.persistActivity) {
          columns.lastActivityAtIso = new Date(lastActivityValueMs).toISOString();
        }
        // The live summary rides the activity write: a summary change with no
        // activity (a metadata-only or lifecycle-only batch) must not open a
        // persist of its own, and the next activity carries the newer summary.
        if (decision.persistActivity && liveSummaryDecision) {
          columns.liveSummary = {
            summary: currentLiveSummary,
            atIso: new Date(lastActivityValueMs).toISOString(),
          };
        }
        const costToPersist = columns.costMicrodollars;
        const activityValueMs = decision.persistActivity ? lastActivityValueMs : undefined;
        const summaryToPersist = columns.liveSummary;
        // The excerpt gate runs before the write is scheduled: a batch that repeats a response the
        // object already persisted, or one a scheduled write still carries, adds no excerpt column.
        // The in-flight identity is memory, so it lapses with the instance and a write that never
        // runs leaves no trace.
        let excerptInFlight: BriefingExcerptIdentity | undefined;
        if (briefingResponseChanged) {
          try {
            const excerpt = this.latestBriefingExcerpt(storedItems);
            const inFlight = this.briefingExcerptInFlight;
            const alreadyInFlight =
              inFlight !== null &&
              inFlight.messageId === excerpt?.messageId &&
              inFlight.completedAt === excerpt?.completedAt;
            if (
              excerpt &&
              !alreadyInFlight &&
              briefingExcerptIsNewer(excerpt, readBriefingExcerptPersisted(this.db))
            ) {
              excerptInFlight = excerpt;
              this.briefingExcerptInFlight = excerpt;
              columns.briefingExcerpt = {
                excerpt,
                receivedAtIso: new Date(ingestedAt ?? nowMsLive).toISOString(),
              };
            }
          } catch (error) {
            console.error('SessionIngestDO failed to read completed briefing response', {
              kiloUserId,
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const connectionString = this.env.HYPERDRIVE.connectionString;
        let ownsActivityInFlight = false;
        if (activityValueMs !== undefined) {
          if (activityInFlightClaimed) {
            // Hand this batch's claim off to the detached waitUntil task so
            // ingestBatch's finally does not release it early.
            activityInFlightClaimed = false;
          } else {
            this.activityPersistInFlightCount += 1;
          }
          ownsActivityInFlight = true;
        }
        this.ctx.waitUntil(
          (async () => {
            try {
              if (this.isDeleted()) return;
              const persisted = await persistLiveSessionColumns(
                connectionString,
                kiloUserId,
                sessionId,
                columns,
                expectedOrganizationId
              );
              if (!persisted) {
                if (excerptInFlight !== undefined)
                  this.releaseBriefingExcerptInFlight(excerptInFlight);
                return;
              }
              if (this.isDeleted()) return;
              if (excerptInFlight !== undefined) {
                // Max-merge, so a slower batch that carried an older excerpt cannot replace the
                // identity of the newer one already recorded.
                if (
                  briefingExcerptIsNewer(excerptInFlight, readBriefingExcerptPersisted(this.db))
                ) {
                  writeBriefingExcerptPersisted(this.db, excerptInFlight);
                }
                this.releaseBriefingExcerptInFlight(excerptInFlight);
              }
              if (summaryToPersist !== undefined) {
                const prevSummaryAt = readIngestMetaNumber(this.db, 'lastLiveSummaryPersistedAtMs');
                if (prevSummaryAt === null || nowMsLive > prevSummaryAt) {
                  writeIngestMetaNumber(this.db, 'lastLiveSummaryPersistedAtMs', nowMsLive);
                  if (liveSummaryVisibleChanged) {
                    writeIngestMetaValue(
                      this.db,
                      'lastLiveSummaryPersisted',
                      JSON.stringify(summaryToPersist.summary)
                    );
                  }
                }
              }
              // Max-merge post-await so out-of-order concurrent ingests cannot regress throttle meta.
              if (activityValueMs !== undefined) {
                const prevAt = readIngestMetaNumber(this.db, 'lastActivityPersistedAtMs');
                if (prevAt === null || nowMs > prevAt) {
                  writeIngestMetaNumber(this.db, 'lastActivityPersistedAtMs', nowMs);
                }
                const prevPersistedValue = readIngestMetaNumber(
                  this.db,
                  'lastActivityPersistedValueMs'
                );
                if (prevPersistedValue === null || activityValueMs > prevPersistedValue) {
                  writeIngestMetaNumber(this.db, 'lastActivityPersistedValueMs', activityValueMs);
                }
                const prevActivityValue = readIngestMetaNumber(this.db, 'lastActivityValueMs');
                if (prevActivityValue === null || activityValueMs > prevActivityValue) {
                  writeIngestMetaNumber(this.db, 'lastActivityValueMs', activityValueMs);
                }
              }
              if (costToPersist !== undefined) {
                const prevCostAt = readIngestMetaNumber(this.db, 'lastCostPersistedAtMs');
                if (prevCostAt === null || nowMs > prevCostAt) {
                  writeIngestMetaNumber(this.db, 'lastCostPersistedAtMs', nowMs);
                }
                const prevCost = readIngestMetaNumber(this.db, 'lastCostPersistedMicrodollars');
                if (prevCost === null || costToPersist > prevCost) {
                  writeIngestMetaNumber(this.db, 'lastCostPersistedMicrodollars', costToPersist);
                }
              }
              // The card reads the persisted row, so refresh only after the write
              // landed and only when a card follows this session: the follow gate
              // saves the whole snapshot build for a session nobody watches.
              if (summaryToPersist !== undefined && liveSummaryVisibleChanged) {
                try {
                  await refreshGlanceableSessions(this.env, {
                    userId: kiloUserId,
                    cliSessionIds: [sessionId],
                    cardFollowSessionIds: [sessionId],
                  });
                } catch (refreshError) {
                  console.error('SessionIngestDO failed to refresh the session card', {
                    kiloUserId,
                    sessionId,
                    error:
                      refreshError instanceof Error ? refreshError.message : String(refreshError),
                  });
                }
              }
            } catch (error) {
              // Nothing was recorded, because the record is written after the statement. The
              // in-flight identity still has to go, or the next batch would skip the same excerpt.
              if (excerptInFlight !== undefined)
                this.releaseBriefingExcerptInFlight(excerptInFlight);
              console.error('SessionIngestDO failed to persist live session columns', {
                kiloUserId,
                sessionId,
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
              });
            } finally {
              if (ownsActivityInFlight) {
                this.activityPersistInFlightCount = Math.max(
                  0,
                  this.activityPersistInFlightCount - 1
                );
              }
            }
          })()
        );
      }

      const attentionSignals: AttentionSignal[] = [];

      const statusChange = statusChangeForLive;
      if (statusChange && isCompletedStatus(statusChange.value) && hadPriorStatus) {
        // An idle transition means the assistant finished its turn. Pair it with the most recent
        // completed assistant message so the signal carries that turn's excerpt; if none exists yet
        // (e.g. a fresh session reporting idle before any turn), emit nothing rather than a spurious
        // "Task completed" push.
        const completedMessageId = this.findLastCompletedAssistantMessageId();
        if (completedMessageId) {
          attentionSignals.push({
            signalId: completedMessageId,
            kind: 'completed',
            messageExcerpt: this.buildAssistantExcerptForMessage(completedMessageId),
          });
        }
      } else if (statusChange && isNeedsInputStatus(statusChange.value)) {
        attentionSignals.push({
          signalId: `status:${statusChange.value}:${ingestedAt ?? Date.now()}`,
          kind: 'needs_input',
          attentionKind: attentionKindForNeedsInputStatus(statusChange.value),
          messageExcerpt: '',
        });
      }

      // §4.10: include the agent_notification signal in the ingest response WHENEVER the
      // identity's state is `pending` — fresh insert or replay alike. The caller flips the
      // state to `dispatched` after a terminal local decision; only a thrown RPC/transport
      // error leaves the marker `pending` so a subsequent replay can re-emit.
      for (const [notificationId, message] of pendingAgentNotifications) {
        attentionSignals.push({ kind: 'agent_notification', notificationId, message });
      }

      return {
        accepted: true,
        changes,
        attentionSignals,
        ...(personalDiff && { personalDiff }),
      };
    } finally {
      releaseActivityInFlightClaim();
    }
  }

  /**
   * Flip a pending `agent_notification` dispatch identity to `dispatched`. Idempotent.
   * Called by the dispatching caller (queue-consumer / direct-ingest) at the post-commit
   * dispatch boundary once the attempt reaches a terminal local decision. A thrown
   * upstream RPC/transport error must NOT reach this call — leaving the row `pending`
   * is what allows a future replay to re-emit the signal.
   */
  markAgentNotificationDispatched(notificationId: string): void {
    if (!this.hasStoredSchema()) return;
    const identity = getAgentNotificationItemIdentity(notificationId);
    this.db
      .update(agentNotificationDispatch)
      .set({ state: 'dispatched' })
      .where(eq(agentNotificationDispatch.identity, identity))
      .run();
  }

  /**
   * Push "session ready to control from your phone" the first time it is
   * claimed for this session. The caller (UserConnectionDO) invokes this when
   * a CLI heartbeat first reports the session as remote-controllable; the
   * `sessionReadyNotified` meta row here makes the push once-ever durable —
   * CLI reconnects and UserConnectionDO evictions can't re-arm it. Push
   * failures are non-fatal: log and move on.
   */
  async claimSessionReadyPush(
    kiloUserId: string,
    sessionId: string,
    title?: string
  ): Promise<void> {
    if (this.isDeleted()) return;
    if (!this.schemaReady) await this.ensureMigrated();
    if (this.isDeleted()) return;

    const notified = writeIngestMetaIfChanged(this.db, {
      key: 'sessionReadyNotified',
      incomingValue: 'true',
    });
    if (!notified.changed) return;

    this.ctx.waitUntil(
      this.env.NOTIFICATIONS.sendSessionReadyNotification({
        userId: kiloUserId,
        cliSessionId: sessionId,
        title,
      }).catch((error: unknown) => {
        console.error('Failed to send session-ready push (non-fatal)', {
          errorClass: errorClass(error),
        });
      })
    );
  }

  /**
   * Clear a stored attention status when the owning CLI disconnects.
   * Metadata owner entry point — UserConnectionDO has no Postgres write path.
   * Attention check and conditional write live in `resetAttentionStatusOnCliDisconnect`.
   */
  async resetAttentionStatusOnCliDisconnect(kiloUserId: string, sessionId: string): Promise<void> {
    await resetAttentionStatusOnCliDisconnect(this.env, kiloUserId, sessionId, this.ctx);
  }

  /** Drops the in-flight identity, unless a later batch already replaced it. */
  private releaseBriefingExcerptInFlight(identity: BriefingExcerptIdentity): void {
    const inFlight = this.briefingExcerptInFlight;
    const sameIdentity =
      inFlight !== null &&
      inFlight.messageId === identity.messageId &&
      inFlight.completedAt === identity.completedAt;
    if (sameIdentity) this.briefingExcerptInFlight = null;
  }

  private latestBriefingExcerpt(items: IngestBatch): BriefingExcerpt | undefined {
    const messageIds = new Set<string>();
    for (const item of items) {
      if (item.type === 'message' && completedBriefingResponse(item.data)) {
        messageIds.add(item.data.id);
      } else if (item.type === 'part' && isFinalizedBriefingText(item.data)) {
        messageIds.add(item.data.messageID);
      }
      if (messageIds.size > BRIEFING_MAX_EXCERPT_SOURCE_ROWS) return undefined;
    }
    const encoder = new TextEncoder();
    let latestMessage: unknown;
    let latestMessageId = '';
    let latestCompletedAt = -Infinity;
    let messageBytes = 0;
    for (const messageId of messageIds) {
      const row = this.db
        .select({
          item_data: ingestItems.item_data,
          item_data_r2_key: ingestItems.item_data_r2_key,
        })
        .from(ingestItems)
        .where(
          and(
            eq(ingestItems.item_id, getMessageItemIdentity(messageId)),
            isNull(ingestItems.item_data_r2_key),
            sql`length(${ingestItems.item_data}) <= ${BRIEFING_MAX_INLINE_BYTES}`
          )
        )
        .get();
      if (!row || row.item_data_r2_key || row.item_data.length > BRIEFING_MAX_INLINE_BYTES)
        continue;
      const bytes = encoder.encode(row.item_data).byteLength;
      if (bytes > BRIEFING_MAX_INLINE_BYTES) continue;
      const message = completedBriefingResponse(JSON.parse(row.item_data));
      if (
        message &&
        (message.time.completed > latestCompletedAt ||
          (message.time.completed === latestCompletedAt && message.id > latestMessageId))
      ) {
        latestMessage = message;
        latestMessageId = message.id;
        latestCompletedAt = message.time.completed;
        messageBytes = bytes;
      }
    }
    if (latestMessage === undefined) return undefined;
    let fetchedRows = 0;
    let inlineBytes = messageBytes;
    const parts: unknown[] = [];
    for (const row of streamMessagePartRows<PartExportRow & { oversized_inline: number }>({
      messageId: latestMessageId,
      order: 'row-id',
      batchSize: BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1,
      fetchPage: (range, after, limit) => {
        const remaining = BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1 - fetchedRows;
        if (remaining <= 0) return [];
        const rows = this.db
          .select({
            id: ingestItems.id,
            ingested_at: ingestItems.ingested_at,
            item_id: ingestItems.item_id,
            item_data: sql<string>`CASE
              WHEN ${ingestItems.item_data_r2_key} IS NOT NULL
                OR length(${ingestItems.item_data}) > ${BRIEFING_MAX_INLINE_BYTES} THEN ''
              WHEN json_extract(${ingestItems.item_data}, '$.type') = 'text'
                THEN ${ingestItems.item_data}
              ELSE ''
            END`,
            item_data_r2_key: ingestItems.item_data_r2_key,
            oversized_inline: sql<number>`CASE
              WHEN ${ingestItems.item_data_r2_key} IS NULL
                AND length(${ingestItems.item_data}) > ${BRIEFING_MAX_INLINE_BYTES}
                THEN json_extract(${ingestItems.item_data}, '$.type') = 'text'
              ELSE 0
            END`,
          })
          .from(ingestItems)
          .where(
            and(
              eq(ingestItems.item_type, 'part'),
              gte(ingestItems.item_id, range.start),
              lt(ingestItems.item_id, range.end),
              after ? gt(ingestItems.id, after.id) : undefined
            )
          )
          .orderBy(ingestItems.id)
          .limit(Math.min(limit, remaining))
          .all();
        fetchedRows += rows.length;
        return rows;
      },
    })) {
      if (fetchedRows > BRIEFING_MAX_EXCERPT_SOURCE_ROWS || row.oversized_inline === 1) {
        return undefined;
      }
      if (row.item_data_r2_key || !row.item_data) continue;
      if (row.item_data.length > BRIEFING_MAX_INLINE_BYTES) return undefined;
      inlineBytes += encoder.encode(row.item_data).byteLength;
      if (inlineBytes > BRIEFING_MAX_INLINE_BYTES) return undefined;
      parts.push(JSON.parse(row.item_data));
    }
    return buildBriefingExcerpt(latestMessage, parts);
  }

  /**
   * Builds a text excerpt for a completed assistant message from its already-ingested text parts.
   *
   * This runs inside the status-change ingest request, so it is bounded like
   * `latestBriefingExcerpt`: at most `BRIEFING_MAX_EXCERPT_SOURCE_ROWS` text-part rows and
   * `BRIEFING_MAX_INLINE_BYTES` of text, and it stops as soon as the excerpt is complete. A
   * message may hold an arbitrary number of parts, and the push only ever shows the start of its
   * text, so a capped read still returns the excerpt of the text read so far: the caps drop only
   * text the snippet would not have shown.
   */
  private buildAssistantExcerptForMessage(messageId: string): string {
    const encoder = new TextEncoder();
    let fetchedRows = 0;
    let consumedRows = 0;
    let textBytes = 0;
    let text = '';
    for (const row of streamMessagePartRows<PartExcerptRow>({
      messageId,
      order: 'ingest',
      batchSize: BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1,
      fetchPage: (range, after, limit) => {
        const remaining = BRIEFING_MAX_EXCERPT_SOURCE_ROWS + 1 - fetchedRows;
        if (remaining <= 0) return [];
        const rows = this.db
          .select({
            id: ingestItems.id,
            ingested_at: ingestItems.ingested_at,
            item_id: ingestItems.item_id,
            item_data: ingestItems.item_data,
          })
          .from(ingestItems)
          .where(
            and(
              eq(ingestItems.item_type, 'part'),
              gte(ingestItems.item_id, range.start),
              lt(ingestItems.item_id, range.end),
              // Skip parts offloaded to R2 rather than fetching them for a best-effort excerpt.
              isNull(ingestItems.item_data_r2_key),
              // Only text parts carry excerpt text. Filtering them in SQL keeps every other part
              // body (tool arguments, tool output) out of the row cap and out of the DO's memory.
              sql`json_extract(${ingestItems.item_data}, '$.type') = 'text'`,
              after
                ? afterIngestOrderCursor({ ingestedAt: after.ingested_at, id: after.id })
                : undefined
            )
          )
          .orderBy(ingestItems.ingested_at, ingestItems.id)
          .limit(Math.min(limit, remaining))
          .all();
        fetchedRows += rows.length;
        return rows;
      },
    })) {
      if (++consumedRows > BRIEFING_MAX_EXCERPT_SOURCE_ROWS) break;
      const partText = extractTextFromPartItemData(row.item_data);
      if (!partText) continue;
      text += partText;
      textBytes += encoder.encode(partText).byteLength;
      if (textBytes >= BRIEFING_MAX_INLINE_BYTES || assistantExcerptIsComplete(text)) break;
    }

    return buildAssistantExcerpt([text]);
  }

  /**
   * Finds the most recent completed assistant message id, scanning messages newest-first. Used to
   * pair an idle transition with the assistant turn that just finished so the `completed` attention
   * signal carries that turn's excerpt. R2-offloaded message rows (inline '{}') are skipped.
   *
   * The scan is bounded: the turn that just finished is effectively always among the newest
   * messages, and an unbounded scan would load every message row on every turn end.
   */
  private findLastCompletedAssistantMessageId(): string | null {
    const rows = this.db
      .select({
        item_data: ingestItems.item_data,
      })
      .from(ingestItems)
      .where(and(eq(ingestItems.item_type, 'message'), isNull(ingestItems.item_data_r2_key)))
      .orderBy(desc(ingestItems.ingested_at), desc(ingestItems.id))
      .limit(COMPLETED_MESSAGE_SCAN_LIMIT)
      .all();
    for (const row of rows) {
      const messageId = completedAssistantMessageIdFromItemData(row.item_data);
      if (messageId) return messageId;
    }
    return null;
  }

  async readKiloSdkSessionSnapshot(): Promise<KiloSdkSessionSnapshotRead> {
    if (!this.hasStoredSchema()) return { kind: 'pending' };
    return readKiloSdkSessionSnapshot(this.db, this.env.SESSION_INGEST_R2);
  }

  async readKiloSdkMessages(params: { limit?: number; before?: string }) {
    if (!this.hasStoredSchema()) {
      const before =
        params.before === undefined ? undefined : decodeKiloSdkMessagesCursor(params.before);
      const requestedLimit = params.limit ?? 0;
      if (requestedLimit <= 0 && before !== undefined) return { kind: 'invalid_data' as const };
      return null;
    }
    return readKiloSdkMessages(this.db, this.env.SESSION_INGEST_R2, params, {
      getMutationGeneration: () => this.mutationGeneration,
    });
  }

  async readLatestAssistantResult() {
    if (!this.hasStoredSchema()) return { kind: 'value' as const, text: null };
    return readLatestAssistantResult(this.db, this.env.SESSION_INGEST_R2);
  }

  async readSessionDiff(): Promise<StoredSessionDiffRead> {
    if (!this.hasStoredSchema()) return { kind: 'value', files: [] };
    return readSessionDiff(this.db, this.env.SESSION_INGEST_R2);
  }

  private isPersonalDiffSession() {
    return (
      !this.isDeleted() &&
      !hasIngestMeta(this.db, 'orgId') &&
      !hasIngestMeta(this.db, 'personalDiffOrganizationFence')
    );
  }

  async publishPersonalDiff(receipt: string, version: string | null): Promise<void> {
    if (!this.hasStoredSchema()) return;
    const pending = pendingDiffProof(readIngestMetaValue(this.db, 'pendingPersonalDiffReceipt'));
    if (this.isPersonalDiffSession() && pending?.receipt === receipt) {
      writeIngestMetaIfChanged(this.db, {
        key: 'provenPersonalDiffVersion',
        incomingValue: version,
      });
      writeIngestMetaIfChanged(this.db, {
        key: 'provenPersonalDiffUpload',
        incomingValue: version === null ? null : pending.uploadKey,
      });
      writeIngestMetaIfChanged(this.db, {
        key: 'pendingPersonalDiffReceipt',
        incomingValue: null,
      });
    }
  }

  async abandonPendingPersonalDiff(uploadKey: string): Promise<void> {
    if (!this.hasStoredSchema()) return;
    const pending = pendingDiffProof(readIngestMetaValue(this.db, 'pendingPersonalDiffReceipt'));
    if (pending?.uploadKey === uploadKey) {
      writeIngestMetaIfChanged(this.db, { key: 'pendingPersonalDiffReceipt', incomingValue: null });
    }
  }

  async readPersonalSessionDiff(): Promise<StoredSessionDiffRead | null> {
    if (!this.hasStoredSchema()) return null;
    if (!this.isPersonalDiffSession()) return null;
    const version = readIngestMetaValue(this.db, 'provenPersonalDiffVersion');
    const pendingResult = (): StoredSessionDiffRead | null =>
      pendingDiffProof(readIngestMetaValue(this.db, 'pendingPersonalDiffReceipt'))
        ? { kind: 'retryable_failure' }
        : null;
    if (version === null) return pendingResult();
    const diff = await readProvenPersonalDiff(
      this.db,
      this.env.SESSION_INGEST_R2,
      version,
      this.personalDiffCache
    );
    if (!this.isPersonalDiffSession()) return null;
    const current = readIngestMetaValue(this.db, 'provenPersonalDiffVersion');
    if (current === null) return pendingResult();
    return current === version ? diff : { kind: 'retryable_failure' };
  }

  /**
   * Stream the session export. With `upToMessageId`, keep only messages inside
   * the inclusive cut (see `isItemWithinMessageCut`) and emit an empty
   * `sessionDiff`; without it the output is the full export.
   */
  async getAllStream(upToMessageId?: string): Promise<ReadableStream<Uint8Array> | null> {
    if (upToMessageId !== undefined && !this.hasMessageItem(upToMessageId)) {
      return null;
    }
    if (!this.hasStoredSchema()) return emptySessionExportStream();
    return this.buildSessionExportStream({ upToMessageId });
  }

  /**
   * Stream the full stored session for a user-data export, or null when this object has never
   * stored a session. Unlike `getAllStream`, a missing or uninitialized object is absent rather
   * than an empty transcript; a stored session with no messages still yields a stream.
   */
  async getStoredExportStream(): Promise<ReadableStream<Uint8Array> | null> {
    if (!this.hasStoredSchema()) return null;
    return this.buildSessionExportStream({});
  }

  /** Include later messages using the same session-info projection as snapshot shares. */
  async getLiveSharedSessionStream(): Promise<ReadableStream<Uint8Array>> {
    if (!this.hasStoredSchema()) return emptySessionExportStream();
    const snapshot = await readKiloSdkSessionSnapshot(this.db, this.env.SESSION_INGEST_R2);
    // Session details are optional for reading an existing transcript.
    const shareInfo = snapshot.kind === 'value' ? projectSharedSessionInfo(snapshot.info) : '{}';
    return this.buildSessionExportStream({
      includeSessionDiff: false,
      shareInfo,
      publicShareDirectory: PUBLIC_SHARED_WORKSPACE_DIRECTORY,
    });
  }

  /**
   * Freeze the session info a public share exposes. Snapshots are keyed by the
   * public generation so a later share cannot replace an earlier snapshot while
   * its capability is still valid. Snapshot retention matches the link lifetime.
   */
  async captureShareInfo(publicId: string, duration: SessionShareDuration = '7d'): Promise<number> {
    const shareDuration = sessionShareDurationSchema.parse(duration);
    if (this.isDeleted()) throw new Error('Session deleted');
    const snapshot = await this.readKiloSdkSessionSnapshot();
    if (snapshot.kind === 'too_large') throw new Error(SHARE_INFO_TOO_LARGE_ERROR);
    if (snapshot.kind !== 'value' && snapshot.kind !== 'pending') {
      throw new Error('Share snapshot is unavailable');
    }
    if (this.isDeleted()) throw new Error('Session deleted');
    const info = snapshot.kind === 'value' ? projectSharedSessionInfo(snapshot.info) : '{}';
    const now = Date.now();
    const expiresAtSeconds = getSessionShareExpiresAt(shareDuration, Math.floor(now / 1000));
    const expiresAt = expiresAtSeconds === null ? null : expiresAtSeconds * 1000;
    const value = JSON.stringify({ capturedAt: now, expiresAt, info });
    if (new TextEncoder().encode(value).byteLength > MAX_INGEST_ITEM_BYTES) {
      throw new Error(SHARE_INFO_TOO_LARGE_ERROR);
    }
    if (!this.schemaReady) await this.ensureMigrated();
    if (this.isDeleted()) throw new Error('Session deleted');

    this.db
      .insert(ingestMeta)
      .values({ key: shareInfoKey(publicId), value })
      .onConflictDoUpdate({ target: ingestMeta.key, set: { value } })
      .run();
    this.pruneShareInfo(now);
    return now;
  }

  async deleteShareInfo(publicId: string): Promise<void> {
    if (!this.hasStoredSchema()) return;
    this.db
      .delete(ingestMeta)
      .where(eq(ingestMeta.key, shareInfoKey(publicId)))
      .run();
  }

  private pruneShareInfo(now: number): void {
    const rows = this.db
      .select({ key: ingestMeta.key, value: ingestMeta.value })
      .from(ingestMeta)
      .where(like(ingestMeta.key, `${SHARE_INFO_KEY_PREFIX}%`))
      .all();
    for (const row of rows) {
      if (readShareInfo(row.value, now) === null) {
        this.db.delete(ingestMeta).where(eq(ingestMeta.key, row.key)).run();
      }
    }
  }

  /**
   * Stream the frozen boundary of a public share. Only items persisted strictly
   * before `ingestedBeforeMs` are included, the session info is the snapshot
   * captured when the share was created, and the cumulative whole-session diff
   * is never exposed. Message-summary diffs remain part of the transcript so
   * `kilo import` can still restore intentional file changes.
   */
  async getSharedSessionStream(params: {
    publicId: string;
    ingestedBeforeMs: number;
  }): Promise<ReadableStream<Uint8Array>> {
    if (!this.hasStoredSchema()) return emptySessionExportStream();
    return this.buildSessionExportStream({
      ingestedBeforeMs: params.ingestedBeforeMs,
      includeSessionDiff: false,
      shareInfo: this.readShareInfo(params.publicId),
      publicShareDirectory: PUBLIC_SHARED_WORKSPACE_DIRECTORY,
    });
  }

  private readShareInfo(publicId: string): string | null {
    const row = this.db
      .select({ value: ingestMeta.value })
      .from(ingestMeta)
      .where(eq(ingestMeta.key, shareInfoKey(publicId)))
      .get();
    return readShareInfo(row?.value ?? null, Date.now());
  }

  private buildSessionExportStream(options: {
    upToMessageId?: string;
    ingestedBeforeMs?: number;
    includeSessionDiff?: boolean;
    shareInfo?: string | null;
    publicShareDirectory?: string;
  }): ReadableStream<Uint8Array> {
    const db = this.db;
    const r2 = this.env.SESSION_INGEST_R2;
    const encoder = new TextEncoder();
    const upToMessageId = options.upToMessageId;
    const publicShareDirectory = options.publicShareDirectory;
    const ingestedBeforeCondition =
      options.ingestedBeforeMs === undefined
        ? undefined
        : lt(ingestItems.ingested_at, options.ingestedBeforeMs);

    let cancelled = false;
    let activeCancel: (() => void) | null = null;
    const pending: QueuedExportEntry[] = [];
    const raceWithCancel = (
      promise: Promise<SettledExportItem>
    ): Promise<SettledExportItem | null> => {
      if (cancelled) return Promise.resolve(null);
      const { promise: raced, resolve } = Promise.withResolvers<SettledExportItem | null>();
      const cancelCurrent = () => resolve(null);
      activeCancel = cancelCurrent;
      void promise.then(settled => {
        if (activeCancel === cancelCurrent) {
          activeCancel = null;
        }
        resolve(settled);
      });
      return raced;
    };
    const drainPendingR2Bodies = () => {
      while (pending.length > 0) {
        const leftover = pending.shift();
        if (leftover && leftover.kind !== 'message_end' && leftover.r2Promise !== null) {
          void leftover.r2Promise.then(settled => {
            if (settled.ok) {
              return cancelResolvedR2Body(settled.value);
            }
          });
        }
      }
    };
    return new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        activeCancel?.();
        activeCancel = null;
        drainPendingR2Bodies();
      },
      async start(controller) {
        try {
          const MAX_STREAM_COLLECTED_DIRECTORIES = 64;
          const privateDirectories = new Set<string>();
          let replacePublicText: ((text: string) => string) | null = null;
          const collectPublicMetadataOnly = (value: unknown): boolean => {
            if (privateDirectories.size >= MAX_STREAM_COLLECTED_DIRECTORIES) return false;
            const before = privateDirectories.size;
            collectPublicShareWorkspaceDirectories([value], privateDirectories);
            return privateDirectories.size > before;
          };
          const collectPublicMetadata = (value: unknown): void => {
            if (publicShareDirectory === undefined) return;
            if (collectPublicMetadataOnly(value)) {
              replacePublicText = createPublicShareTextProjector(
                [...privateDirectories],
                publicShareDirectory
              );
            }
          };
          const collectJsonMetadataOnly = (raw: string): void => {
            try {
              collectPublicMetadataOnly(JSON.parse(raw));
            } catch {
              // Ignore malformed JSON during metadata pre-scan.
            }
          };
          const projectPublicJson = (raw: string, collectMetadata: boolean): string => {
            if (replacePublicText === null) return raw;
            // Fast path: skip JSON parse/serialize when no private workspace marker appears
            // and no metadata collection is required.
            if (!collectMetadata && !hasPotentialPrivateWorkspaceMarker(raw)) return raw;
            let parsed: unknown;
            try {
              parsed = JSON.parse(raw);
            } catch {
              return replacePublicText(raw);
            }
            if (collectMetadata) collectPublicMetadata(parsed);
            if (typeof parsed === 'object' && parsed !== null) {
              return JSON.stringify(projectPrivateWorkspaceObject(parsed, replacePublicText));
            }
            if (typeof parsed === 'string') {
              return JSON.stringify(replacePublicText(parsed));
            }
            return raw;
          };

          if (publicShareDirectory !== undefined) {
            let shareInfoHasDirectory = false;
            if (options.shareInfo) {
              try {
                const parsedShareInfo: unknown = JSON.parse(options.shareInfo);
                collectPublicMetadataOnly(parsedShareInfo);
                shareInfoHasDirectory =
                  typeof parsedShareInfo === 'object' &&
                  parsedShareInfo !== null &&
                  'directory' in parsedShareInfo &&
                  typeof parsedShareInfo.directory === 'string' &&
                  parsedShareInfo.directory.length > 0;
              } catch {
                // Ignore malformed shareInfo JSON during metadata pre-scan.
              }
            }
            // Skip reading the stored session row (and any R2 blob behind it) when
            // `shareInfo` already supplies the session directory.
            if (!shareInfoHasDirectory) {
              const sessionRow = db
                .select({
                  item_data: ingestItems.item_data,
                  item_data_r2_key: ingestItems.item_data_r2_key,
                })
                .from(ingestItems)
                .where(eq(ingestItems.item_type, 'session'))
                .limit(1)
                .get();
              if (sessionRow) {
                if (sessionRow.item_data_r2_key) {
                  try {
                    const resolvedSession = await resolveExportItemData(sessionRow, r2);
                    if (resolvedSession?.kind === 'r2') {
                      if (resolvedSession.obj.size <= MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES) {
                        collectJsonMetadataOnly(await resolvedSession.obj.text());
                      } else {
                        await cancelResolvedR2Body(resolvedSession);
                      }
                    } else if (resolvedSession?.kind === 'inline') {
                      collectJsonMetadataOnly(resolvedSession.data);
                    }
                  } catch {
                    // Session metadata pre-scan is optional; embedded Cloud Agent root
                    // redaction still applies without it.
                  }
                } else {
                  collectJsonMetadataOnly(sessionRow.item_data);
                }
              }
            }
            // Extract only small path metadata fields in SQLite instead of hydrating full
            // inline message bodies (which may carry multi-MiB summary.diffs), ordered
            // deterministically.
            const inlineMessagePaths = db
              .selectDistinct({
                directory: sql<
                  string | null
                >`json_extract(${ingestItems.item_data}, '$.directory')`,
                role: sql<string | null>`json_extract(${ingestItems.item_data}, '$.role')`,
                cwd: sql<string | null>`json_extract(${ingestItems.item_data}, '$.path.cwd')`,
                root: sql<string | null>`json_extract(${ingestItems.item_data}, '$.path.root')`,
              })
              .from(ingestItems)
              .where(
                and(
                  eq(ingestItems.item_type, 'message'),
                  isNull(ingestItems.item_data_r2_key),
                  ingestedBeforeCondition
                )
              )
              .orderBy(sql`1, 2, 3, 4`)
              .limit(512)
              .all();
            for (const row of inlineMessagePaths) {
              collectPublicMetadataOnly({
                ...(row.directory !== null ? { directory: row.directory } : {}),
                ...(row.role !== null ? { role: row.role } : {}),
                ...(row.cwd !== null || row.root !== null
                  ? {
                      path: {
                        ...(row.cwd !== null ? { cwd: row.cwd } : {}),
                        ...(row.root !== null ? { root: row.root } : {}),
                      },
                    }
                  : {}),
              });
            }
            // Build the matcher once after the pre-scan completes.
            replacePublicText = createPublicShareTextProjector(
              [...privateDirectories],
              publicShareDirectory
            );
            if (cancelled) return;
          }

          controller.enqueue(encoder.encode('{"info":'));
          if (options.shareInfo !== undefined) {
            controller.enqueue(encoder.encode(projectPublicJson(options.shareInfo ?? '{}', false)));
          } else {
            const sessionRow = db
              .select({
                item_data: ingestItems.item_data,
                item_data_r2_key: ingestItems.item_data_r2_key,
              })
              .from(ingestItems)
              .where(eq(ingestItems.item_type, 'session'))
              .limit(1)
              .get();
            if (sessionRow) {
              await enqueueItemData(controller, sessionRow, r2, encoder);
            } else {
              controller.enqueue(encoder.encode('{}'));
            }
          }

          const CURSOR_BATCH = 10;
          const includePreviousLayout = createPreviousPartLayoutChecker(db);
          controller.enqueue(encoder.encode(',"messages":['));

          const entries = iterateExportEntries(
            db,
            CURSOR_BATCH,
            ingestedBeforeCondition,
            upToMessageId,
            includePreviousLayout
          );
          let entriesDone = false;
          let inFlightR2 = 0;
          let bufferedInlineBytes = 0;

          let firstMsg = true;
          let firstPart = true;
          let omitCurrentMessage = false;

          const fillPrefetchWindow = () => {
            while (
              !cancelled &&
              !entriesDone &&
              inFlightR2 < EXPORT_R2_PREFETCH_CONCURRENCY &&
              pending.length < EXPORT_PREFETCH_BUFFER_LIMIT &&
              (pending.length === 0 || bufferedInlineBytes < EXPORT_PREFETCH_MAX_INLINE_BYTES)
            ) {
              const next = entries.next();
              if (next.done) {
                entriesDone = true;
                break;
              }
              const entry = next.value;
              if (entry.kind === 'message_end') {
                pending.push(entry);
                continue;
              }
              // Once the active message is known to be omitted and no newer message has been
              // queued yet, skip prefetching its remaining parts altogether.
              if (
                entry.kind === 'part' &&
                omitCurrentMessage &&
                !pending.some(queued => queued.kind === 'message_end')
              ) {
                continue;
              }
              if (entry.row.item_data_r2_key) {
                inFlightR2 += 1;
                pending.push({
                  kind: entry.kind,
                  row: entry.row,
                  inlineBytes: 0,
                  r2Promise: settleExportItemData(entry.row, r2),
                });
              } else {
                const inlineBytes = entry.row.item_data.length;
                bufferedInlineBytes += inlineBytes;
                pending.push({
                  kind: entry.kind,
                  row: entry.row,
                  inlineBytes,
                  r2Promise: null,
                });
              }
            }
          };

          fillPrefetchWindow();
          while (pending.length > 0) {
            if (cancelled) return;
            const entry = pending.shift();
            if (!entry) break;
            const isR2Entry = entry.kind !== 'message_end' && entry.r2Promise !== null;
            if (entry.kind !== 'message_end') {
              bufferedInlineBytes -= entry.inlineBytes;
            }
            let entryFailed = false;
            try {
              if (entry.kind === 'message_end') {
                if (!omitCurrentMessage) {
                  controller.enqueue(encoder.encode(']}'));
                }
                omitCurrentMessage = false;
                continue;
              }

              // Parts of an omitted message are awaited (preserving the concurrency bound) and
              // discarded without unwrapping errors so a transient R2 failure on an orphaned part
              // never fails the whole export.
              if (entry.kind === 'part' && omitCurrentMessage) {
                if (entry.r2Promise !== null) {
                  const raced = await raceWithCancel(entry.r2Promise);
                  if (raced === null || cancelled) {
                    void entry.r2Promise.then(settled => {
                      if (settled.ok) {
                        return cancelResolvedR2Body(settled.value);
                      }
                    });
                    return;
                  }
                  if (raced.ok) {
                    await cancelResolvedR2Body(raced.value);
                  }
                }
                continue;
              }

              let resolved: ResolvedExportItem | null;
              if (entry.r2Promise === null) {
                resolved = { kind: 'inline', data: entry.row.item_data };
              } else {
                const raced = await raceWithCancel(entry.r2Promise);
                if (raced === null || cancelled) {
                  void entry.r2Promise.then(settled => {
                    if (settled.ok) {
                      return cancelResolvedR2Body(settled.value);
                    }
                  });
                  return;
                }
                resolved = unwrapSettledExportItem(raced);
              }

              if (entry.kind === 'message') {
                if (resolved === null) {
                  console.error('R2 blob missing during export, omitting message', {
                    r2Key: entry.row.item_data_r2_key,
                  });
                  omitCurrentMessage = true;
                  continue;
                }
                omitCurrentMessage = false;
                let streamed = false;
                try {
                  if (!firstMsg) controller.enqueue(encoder.encode(','));
                  firstMsg = false;
                  controller.enqueue(encoder.encode('{"info":'));
                  streamed = true;
                  if (replacePublicText !== null) {
                    if (
                      resolved.kind === 'r2' &&
                      resolved.obj.size > MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES
                    ) {
                      await enqueueProjectedR2Stream(
                        controller,
                        resolved.obj,
                        encoder,
                        replacePublicText,
                        [...privateDirectories]
                      );
                    } else {
                      const rawMessage =
                        resolved.kind === 'inline' ? resolved.data : await resolved.obj.text();
                      controller.enqueue(encoder.encode(projectPublicJson(rawMessage, true)));
                    }
                  } else {
                    await enqueueResolvedItemData(controller, resolved, encoder);
                  }
                  controller.enqueue(encoder.encode(',"parts":['));
                  firstPart = true;
                } finally {
                  if (!streamed) {
                    await cancelResolvedR2Body(resolved);
                  }
                }
                continue;
              }

              if (resolved === null) {
                console.error('R2 blob missing during export, omitting part', {
                  r2Key: entry.row.item_data_r2_key,
                });
                continue;
              }
              let streamed = false;
              try {
                if (!firstPart) controller.enqueue(encoder.encode(','));
                firstPart = false;
                streamed = true;
                if (replacePublicText !== null) {
                  if (
                    resolved.kind === 'r2' &&
                    resolved.obj.size > MAX_KILO_SDK_SESSION_SNAPSHOT_BYTES
                  ) {
                    await enqueueProjectedR2Stream(
                      controller,
                      resolved.obj,
                      encoder,
                      replacePublicText,
                      [...privateDirectories]
                    );
                  } else {
                    const rawPart =
                      resolved.kind === 'inline' ? resolved.data : await resolved.obj.text();
                    controller.enqueue(encoder.encode(projectPublicJson(rawPart, false)));
                  }
                } else {
                  await enqueueResolvedItemData(controller, resolved, encoder);
                }
              } finally {
                if (!streamed) {
                  await cancelResolvedR2Body(resolved);
                }
              }
            } catch (entryError) {
              entryFailed = true;
              throw entryError;
            } finally {
              if (isR2Entry) {
                inFlightR2 -= 1;
              }
              if (!entryFailed && !cancelled) {
                fillPrefetchWindow();
              }
            }
          }

          if (cancelled) return;
          controller.enqueue(encoder.encode(']'));
          controller.enqueue(encoder.encode(',"sessionDiff":'));
          const diffRow =
            upToMessageId === undefined && options.includeSessionDiff !== false
              ? db
                  .select({
                    item_data: ingestItems.item_data,
                    item_data_r2_key: ingestItems.item_data_r2_key,
                  })
                  .from(ingestItems)
                  .where(and(eq(ingestItems.item_type, 'session_diff'), ingestedBeforeCondition))
                  .limit(1)
                  .get()
              : undefined;
          if (diffRow) {
            await enqueueItemData(controller, diffRow, r2, encoder, '[]');
          } else {
            controller.enqueue(encoder.encode('[]'));
          }
          controller.enqueue(encoder.encode('}'));
          controller.close();
        } catch (err) {
          if (!cancelled) {
            controller.error(err);
          }
        } finally {
          drainPendingR2Bodies();
        }
      },
    });
  }

  /**
   * Compute and emit session metrics to the o11y worker.
   * Returns true if metrics were emitted, false if already emitted.
   */
  private async emitSessionMetrics(
    kiloUserId: string,
    sessionId: string,
    closeReason: TerminationReason,
    ingestVersion: number
  ): Promise<boolean> {
    const emittedRow = this.db
      .select({ value: ingestMeta.value })
      .from(ingestMeta)
      .where(eq(ingestMeta.key, 'metricsEmitted'))
      .get();
    if (emittedRow?.value === 'true') {
      return false;
    }

    // The scan reads the newest stored rows that fit in its fixed row and byte ceiling. The
    // window row does not hand the isolate a whole large body, and the emitted record states
    // whether the counted figures cover the whole session.
    const window = readSessionMetricsWindow(this.db);
    if (window.rowCount === 0) {
      return false;
    }

    const computed = computeSessionMetrics(window.rows, closeReason, { bounded: window.bounded });

    // The running total moves with each accepted batch. A read that counted every stored row
    // recomputes the cost from the rows: a divergence means some path wrote message rows
    // without adjusting the total, which the monotonic persist could never correct. A partial
    // read cannot recompute the whole cost, so the stored total is the exact figure there; a
    // session without one is seeded from its stored rows, never from the partial window. The
    // close-path seed shares the metrics window's read budget; when a long history exceeds it,
    // the bounded window total stands in for the seed and no partial total is stored.
    let storedRunningCostUsd = readIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY);
    if (!window.bounded) {
      if (storedRunningCostUsd === null) {
        if (Number.isFinite(computed.totalCost)) {
          const totalCost = computed.totalCost;
          this.ctx.storage.transactionSync(() => {
            writeIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY, totalCost);
            clearRunningCostSeedMeta(this.db);
          });
        }
      } else if (
        Number.isFinite(computed.totalCost) &&
        Math.abs(storedRunningCostUsd - computed.totalCost) > COST_DIVERGENCE_TOLERANCE_USD
      ) {
        console.warn('SessionIngestDO session cost total diverges from its stored rows', {
          storedUsd: storedRunningCostUsd,
          recomputedUsd: computed.totalCost,
        });
        const totalCost = computed.totalCost;
        this.ctx.storage.transactionSync(() => {
          writeIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY, totalCost);
          clearRunningCostSeedMeta(this.db);
        });
      }
    } else if (storedRunningCostUsd === null) {
      const seed = seedStoredRunningAssistantCostUsd(this.db, {
        maxRows: SESSION_METRICS_WINDOW_MAX_ROWS,
        maxBodyBytes: SESSION_METRICS_WINDOW_MAX_BYTES,
      });
      if (seed.complete) {
        const completeTotalUsd = seed.totalCostUsd;
        storedRunningCostUsd = completeTotalUsd;
        this.ctx.storage.transactionSync(() => {
          writeIngestMetaNumber(this.db, RUNNING_ASSISTANT_COST_META_KEY, completeTotalUsd);
          clearRunningCostSeedMeta(this.db);
        });
      }
    }
    const metrics =
      window.bounded && storedRunningCostUsd !== null
        ? { ...computed, totalCost: Math.max(0, storedRunningCostUsd) }
        : computed;

    const modelRow = this.db
      .select({ item_data: ingestItems.item_data })
      .from(ingestItems)
      .where(eq(ingestItems.item_id, 'model'))
      .get();
    let model: string | undefined;
    if (modelRow) {
      try {
        const arr = JSON.parse(modelRow.item_data) as Extract<
          SessionDataItem,
          { type: 'model' }
        >['data'];
        if (arr.length > 0) {
          const lastId = arr[arr.length - 1]?.id;
          if (typeof lastId === 'string') {
            const trimmed = lastId.trim();
            if (trimmed.length > 0) {
              model = trimmed.slice(0, MAX_SESSION_MODEL_ID_LENGTH);
            }
          }
        }
      } catch {
        // Best-effort: skip model on parse errors.
      }
    }

    const metricsOrganizationId = readIngestMetaValue(this.db, 'metricsOrganizationId');
    const expectedOrganizationId =
      metricsOrganizationId === null ? undefined : metricsOrganizationId || null;
    let authoritativeOrganizationId: string | undefined =
      expectedOrganizationId === undefined ? undefined : (expectedOrganizationId ?? undefined);

    // Best-effort persist the per-session total cost to Postgres so the session
    // list can surface it. Runs before the O11Y RPC so an analytics failure cannot
    // skip it. Failures are logged and swallowed — must never break metrics emission.
    // Same helper + CASE guard as live cost persist (D20).
    try {
      if (Number.isFinite(metrics.totalCost)) {
        const totalCostMicrodollars = Math.max(0, Math.round(metrics.totalCost * 1_000_000));
        const persisted = await persistLiveSessionColumns(
          this.env.HYPERDRIVE.connectionString,
          kiloUserId,
          sessionId,
          { costMicrodollars: totalCostMicrodollars },
          expectedOrganizationId,
          expectedOrganizationId === undefined
            ? session => {
                authoritativeOrganizationId = session.organizationId ?? undefined;
              }
            : undefined
        );
        if (!persisted) return false;
      }
    } catch (error) {
      if (expectedOrganizationId !== undefined) throw error;
      console.error('SessionIngestDO failed to persist session total cost', {
        errorClass: errorClass(error),
      });
    }

    if (this.isDeleted()) return false;
    await this.env.O11Y.ingestSessionMetrics({
      kiloUserId,
      sessionId,
      ingestVersion,
      model,
      ...metrics,
      organizationId: authoritativeOrganizationId,
    });

    if (this.isDeleted()) return false;
    this.db
      .insert(ingestMeta)
      .values({ key: 'metricsEmitted', value: 'true' })
      .onConflictDoUpdate({ target: ingestMeta.key, set: { value: 'true' } })
      .run();

    return true;
  }

  private attributeMetricsTurn(organizationId: string | null, startsTurn = false): void {
    if (startsTurn || !hasIngestMeta(this.db, 'metricsOrganizationId')) {
      writeIngestMetaIfChanged(this.db, {
        key: 'metricsOrganizationId',
        incomingValue: organizationId ?? '',
      });
    }
  }

  private async scheduleAlarm(
    metricsAlarmAt?: number,
    expectedOrganizationId?: string | null,
    startsTurn = false
  ): Promise<void> {
    if (metricsAlarmAt !== undefined) {
      if (startsTurn && expectedOrganizationId === undefined) {
        this.db.delete(ingestMeta).where(eq(ingestMeta.key, 'metricsOrganizationId')).run();
      } else if (expectedOrganizationId !== undefined) {
        this.attributeMetricsTurn(expectedOrganizationId, startsTurn);
      }
      writeIngestMetaNumber(this.db, 'metricsAlarmAt', metricsAlarmAt);
    }
    const metrics = metricsAlarmAt ?? readIngestMetaNumber(this.db, 'metricsAlarmAt');
    const cleanup = readIngestMetaNumber(this.db, 'replayCleanupAt');
    const dueAt =
      metrics === null ? cleanup : cleanup === null ? metrics : Math.min(metrics, cleanup);
    if (dueAt === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(dueAt);
  }

  /** Emits session metrics after close drain or inactivity, once per turn. */
  async alarm(): Promise<void> {
    if (!this.hasStoredSchema()) return;
    const metaRows = this.db
      .select()
      .from(ingestMeta)
      .where(
        inArray(ingestMeta.key, [
          'kiloUserId',
          'sessionId',
          'closeReason',
          'ingestVersion',
          'deleted',
          'metricsEmitted',
        ])
      )
      .all();

    const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

    if (meta['deleted'] === 'true') return;
    const cleanup = readIngestMetaNumber(this.db, 'replayCleanupAt');
    if (cleanup !== null && cleanup <= Date.now()) {
      try {
        await this.reclaimAbandonedReplaySources();
        await this.reclaimRetiredDiffs();
      } catch {
        console.warn('Session ingest diff object cleanup will retry');
      }
      if (this.isDeleted()) return;
      if (hasIngestMeta(this.db, 'replayCleanupAt')) {
        writeIngestMetaNumber(this.db, 'replayCleanupAt', Date.now() + REPLAY_CLEANUP_DELAY_MS);
      }
    }

    const kiloUserId = meta['kiloUserId'];
    const sessionId = meta['sessionId'];

    if (!kiloUserId || !sessionId) return;

    const metricsAlarmAt = readIngestMetaValue(this.db, 'metricsAlarmAt');
    const metricsDue =
      metricsAlarmAt !== null
        ? Number(metricsAlarmAt) <= Date.now()
        : cleanup === null && meta['metricsEmitted'] !== 'true';
    if (!metricsDue) {
      await this.scheduleAlarm();
      return;
    }

    const closeReason = (meta['closeReason'] ?? 'abandoned') as TerminationReason;
    const ingestVersion = Number(meta['ingestVersion'] ?? '0') || 0;

    // DO alarm exceptions don't populate the Exceptions array in logpush traces,
    // so without this catch we get outcome=exception with zero diagnostics. The
    // log and the rethrown error carry fixed labels only: a database or RPC error
    // message can quote the stored session and user ids. Rethrowing keeps the
    // runtime's alarm retry.
    try {
      await this.emitSessionMetrics(kiloUserId, sessionId, closeReason, ingestVersion);
    } catch (error) {
      const failedClass = errorClass(error);
      console.error('SessionIngestDO alarm failed', {
        closeReason,
        ingestVersion,
        errorClass: failedClass,
      });

      throw new Error(`SessionIngestDO alarm failed (${failedClass})`);
    }

    if (this.isDeleted()) return;
    // A lifecycle event that interleaved with emission armed a newer metrics time; keep it.
    if (
      metricsAlarmAt !== null &&
      readIngestMetaValue(this.db, 'metricsAlarmAt') === metricsAlarmAt
    ) {
      this.db
        .delete(ingestMeta)
        .where(inArray(ingestMeta.key, ['metricsAlarmAt', 'metricsOrganizationId']))
        .run();
    }
    await this.scheduleAlarm();
  }

  /** Returns true when no ingest data has been stored for this session. */
  isEmpty(): boolean {
    if (!this.hasStoredSchema()) return true;
    const row = this.db.select({ id: ingestItems.id }).from(ingestItems).limit(1).get();
    return !row;
  }

  /** Atomically check emptiness and clear within a single DO request,
   *  preventing TOCTOU races where data arrives between isEmpty() and clear(). */
  async clearIfEmpty(): Promise<boolean> {
    if (!this.isEmpty()) return false;
    await this.clear();
    return true;
  }

  isDeleted(): boolean {
    if (!this.hasStoredSchema()) return false;
    return (
      this.db
        .select({ value: ingestMeta.value })
        .from(ingestMeta)
        .where(eq(ingestMeta.key, 'deleted'))
        .get()?.value === 'true'
    );
  }

  private replayableDiffRecord(key: string): string | undefined {
    if (!isReplayableDiffKey(key) || !this.hasStoredSchema()) return undefined;
    return (
      this.db
        .select({ value: ingestMeta.value })
        .from(ingestMeta)
        .where(eq(ingestMeta.key, `${REPLAY_PREFIX}${key}`))
        .get()?.value ?? undefined
    );
  }

  async markStagedUploadProcessed(uploadKey: string): Promise<void> {
    if (!this.schemaReady) await this.ensureMigrated();
    const now = Date.now();
    this.db
      .delete(ingestMeta)
      .where(
        and(
          like(ingestMeta.key, `${QUEUE_TERMINAL_PREFIX}%`),
          sql`CAST(${ingestMeta.value} AS INTEGER) <= ${now}`
        )
      )
      .run();
    this.db
      .insert(ingestMeta)
      .values({
        key: `${QUEUE_TERMINAL_PREFIX}${uploadKey}`,
        value: String(now + QUEUE_TERMINAL_TTL_MS),
      })
      .onConflictDoNothing()
      .run();
  }

  wasStagedUploadProcessed(uploadKey: string): boolean {
    if (!this.hasStoredSchema()) return false;
    const marker = this.db
      .select({ value: ingestMeta.value })
      .from(ingestMeta)
      .where(eq(ingestMeta.key, `${QUEUE_TERMINAL_PREFIX}${uploadKey}`))
      .get();
    return Number(marker?.value) > Date.now();
  }

  private async reclaimRetiredDiffs(): Promise<void> {
    const current = this.db
      .select({ key: ingestItems.item_data_r2_key })
      .from(ingestItems)
      .where(eq(ingestItems.item_id, 'session_diff'))
      .get()?.key;
    const rows = this.db
      .select({ key: ingestMeta.key })
      .from(ingestMeta)
      .where(
        and(
          like(ingestMeta.key, `${REPLAY_PREFIX}%`),
          like(ingestMeta.value, `${RETIRED_PREFIX}%`),
          ne(ingestMeta.key, `${REPLAY_PREFIX}${current ?? ''}`)
        )
      )
      .limit(1000)
      .all();
    if (rows.length > 0) {
      await this.env.SESSION_INGEST_R2.delete(rows.map(row => row.key.slice(REPLAY_PREFIX.length)));
      const keys = rows.map(row => row.key);
      const tracking = keys.flatMap(key => [
        key,
        `${REPLAY_STAGED_PREFIX}${key.slice(REPLAY_PREFIX.length)}`,
      ]);
      // Two params per key, so half the bind budget keeps each DELETE inside the limit.
      const batch = Math.floor(SCALAR_LOOKUP_MAX_KEYS / 2);
      for (let index = 0; index < tracking.length; index += batch) {
        this.db
          .delete(ingestMeta)
          .where(inArray(ingestMeta.key, tracking.slice(index, index + batch)))
          .run();
      }
    } else {
      const pending = this.db
        .select({ key: ingestMeta.key })
        .from(ingestMeta)
        .where(
          and(
            like(ingestMeta.key, `${REPLAY_PREFIX}%`),
            sql`substr(${ingestMeta.value}, 1, ${RETIRED_PREFIX.length}) != ${RETIRED_PREFIX}`
          )
        )
        .limit(1)
        .all();
      if (pending.length > 0) {
        writeIngestMetaNumber(this.db, 'replayCleanupAt', Date.now() + REPLAY_CLEANUP_DELAY_MS);
      } else {
        this.db.delete(ingestMeta).where(eq(ingestMeta.key, 'replayCleanupAt')).run();
      }
    }
  }

  /**
   * Retires replayable diff objects whose staging source no longer exists. The source's R2
   * lifecycle can remove an abandoned upload before the queue ever references its copies, so
   * without this sweep those copies would have no owner and never be reclaimed. A record whose
   * stage is still in flight is left alone: it either publishes or releases itself.
   */
  private async reclaimAbandonedReplaySources(): Promise<void> {
    const rows = this.db
      .select({ key: ingestMeta.key, value: ingestMeta.value })
      .from(ingestMeta)
      .where(like(ingestMeta.key, `${REPLAY_PREFIX}%`))
      .limit(200)
      .all();
    const bySource = new Map<string, string[]>();
    for (const row of rows) {
      if (row.value === null || row.value.startsWith(RETIRED_PREFIX)) continue;
      if (this.replayStages.has(row.value)) continue;
      const stagedAt = this.db
        .select({ value: ingestMeta.value })
        .from(ingestMeta)
        .where(eq(ingestMeta.key, `${REPLAY_STAGED_PREFIX}${row.key.slice(REPLAY_PREFIX.length)}`))
        .get()?.value;
      if (Number(stagedAt) > Date.now() - REPLAY_SOURCE_GRACE_MS) continue;
      const keys = bySource.get(row.value);
      if (keys) keys.push(row.key);
      else bySource.set(row.value, [row.key]);
    }
    for (const source of bySource.keys()) {
      const exists = await this.env.SESSION_INGEST_R2.head?.(source);
      if (exists !== null && exists !== undefined) continue;
      await this.retireReplayableDiffObjects(source);
    }
  }

  async releaseReplayableDiffObjects(uploadKey: string): Promise<void> {
    const existing = this.replayReleases.get(uploadKey);
    if (existing) return existing;
    const release = this.retireReplayableDiffObjects(uploadKey);
    this.replayReleases.set(uploadKey, release);
    try {
      await release;
    } finally {
      this.replayReleases.delete(uploadKey);
    }
  }

  private async retireReplayableDiffObjects(uploadKey: string): Promise<void> {
    const staging = this.replayStages.get(uploadKey);
    if (staging) await Promise.allSettled(staging);
    if (!this.hasStoredSchema()) return;
    const prefix = REPLAY_PREFIX;
    const retired = `${RETIRED_PREFIX}${uploadKey}`;
    const rows = this.db
      .select({ key: ingestMeta.key, value: ingestMeta.value })
      .from(ingestMeta)
      .where(
        and(
          or(eq(ingestMeta.value, uploadKey), eq(ingestMeta.value, retired)),
          sql`substr(${ingestMeta.key}, 1, ${prefix.length}) = ${prefix}`
        )
      )
      .all();
    if (rows.length === 0) return;
    const current = this.db
      .select({ key: ingestItems.item_data_r2_key })
      .from(ingestItems)
      .where(eq(ingestItems.item_id, 'session_diff'))
      .get()?.key;
    const keys = rows.map(row => row.key.slice(prefix.length));
    const reclaimable = keys.filter(key => key !== current);
    this.ctx.storage.transactionSync(() => {
      for (const key of keys) {
        this.db
          .insert(ingestMeta)
          .values({ key: `${prefix}${key}`, value: retired })
          .onConflictDoUpdate({ target: ingestMeta.key, set: { value: retired } })
          .run();
      }
    });
    if (reclaimable.length > 0) await this.env.SESSION_INGEST_R2.delete(reclaimable);
    // Only the rows whose R2 body is gone are removed. The live diff keeps its retired row so a
    // later replacement can reclaim it if this delete failed later.
    this.ctx.storage.transactionSync(() => {
      for (const key of reclaimable) {
        this.db
          .delete(ingestMeta)
          .where(inArray(ingestMeta.key, [`${prefix}${key}`, `${REPLAY_STAGED_PREFIX}${key}`]))
          .run();
      }
    });
  }

  async stageR2Object(
    params: { kiloUserId: string; sessionId: string; key: string; replayableFrom?: string },
    body: ReadableStream<unknown> | Uint8Array
  ): Promise<boolean> {
    const source = params.replayableFrom;
    if (source && this.replayReleases.has(source)) {
      if (body instanceof ReadableStream) await body.cancel();
      return false;
    }
    const operation = this.stageR2ObjectInternal(params, body);
    let stages = source ? this.replayStages.get(source) : undefined;
    if (source && !stages) {
      stages = new Set();
      this.replayStages.set(source, stages);
    }
    stages?.add(operation);
    try {
      const result = await operation;
      if (result === 'too_large') throw new Error('Unbounded staging returned a byte-limit result');
      return result;
    } finally {
      if (source && stages) {
        stages.delete(operation);
        if (stages.size === 0) this.replayStages.delete(source);
      }
    }
  }
  async stageBoundedR2Object(
    params: { kiloUserId: string; sessionId: string; key: string },
    body: ReadableStream<unknown> | Uint8Array,
    maxBytes: number
  ): Promise<boolean | 'too_large'> {
    return this.stageR2ObjectInternal(params, body, maxBytes);
  }

  private async stageR2ObjectInternal(
    params: { kiloUserId: string; sessionId: string; key: string; replayableFrom?: string },
    body: ReadableStream<unknown> | Uint8Array,
    maxBytes?: number
  ): Promise<boolean | 'too_large'> {
    const cancelBody = async (): Promise<void> => {
      if (body instanceof ReadableStream) await body.cancel();
    };
    sessionIdSchema.parse(params.sessionId);
    const doKey = `${params.kiloUserId}/${params.sessionId}`;
    if (
      (this.ctx.id.name && this.ctx.id.name !== doKey) ||
      !['ingest', 'items'].some(prefix => params.key.startsWith(`${prefix}/${doKey}/`))
    ) {
      throw new Error('Session R2 identity conflict');
    }
    if (maxBytes !== undefined && body instanceof Uint8Array && body.byteLength > maxBytes) {
      return 'too_large';
    }
    if ((await this.isRetired(params.kiloUserId, params.sessionId)) || this.isDeleted()) {
      await cancelBody();
      return false;
    }
    if (params.replayableFrom) {
      const sourceExists = await this.env.SESSION_INGEST_R2.head?.(params.replayableFrom);
      if (!sourceExists || this.isDeleted() || this.replayReleases.has(params.replayableFrom)) {
        await cancelBody();
        return false;
      }
    }
    const migrated = !this.schemaReady;
    if (migrated) await this.ensureMigrated();
    if (
      (migrated && (await this.isRetired(params.kiloUserId, params.sessionId))) ||
      this.isDeleted()
    ) {
      await cancelBody();
      return false;
    }
    if (params.replayableFrom) {
      const prior = this.replayableDiffRecord(params.key);
      if (
        this.replayReleases.has(params.replayableFrom) ||
        (prior !== undefined && prior !== params.replayableFrom)
      ) {
        await cancelBody();
        return false;
      }
      this.db
        .insert(ingestMeta)
        .values({ key: `replayableDiff/${params.key}`, value: params.replayableFrom })
        .onConflictDoUpdate({
          target: ingestMeta.key,
          set: { value: params.replayableFrom },
        })
        .run();
      this.db
        .insert(ingestMeta)
        .values({ key: `${REPLAY_STAGED_PREFIX}${params.key}`, value: String(Date.now()) })
        .onConflictDoUpdate({
          target: ingestMeta.key,
          set: { value: String(Date.now()) },
        })
        .run();
      if (!hasIngestMeta(this.db, 'replayCleanupAt')) {
        writeIngestMetaNumber(this.db, 'replayCleanupAt', Date.now() + REPLAY_CLEANUP_DELAY_MS);
        this.ctx.waitUntil(this.scheduleAlarm());
      }
    }
    writeIngestMetaIfChanged(this.db, { key: 'kiloUserId', incomingValue: params.kiloUserId });
    writeIngestMetaIfChanged(this.db, { key: 'sessionId', incomingValue: params.sessionId });
    const pendingKey = `pendingR2/${params.key}`;
    this.db
      .insert(ingestMeta)
      .values({ key: pendingKey, value: params.key })
      .onConflictDoUpdate({ target: ingestMeta.key, set: { value: params.key } })
      .run();
    // Every stage outcome ends with the key in its final state, whichever way
    // the conditional upload resolved.
    const operation = (async (): Promise<boolean | 'too_large'> => {
      // The key holds this attempt's stored body once the conditional upload
      // completes.
      let ownsStagedObject = false;
      let published = false;
      let createdReservation = false;
      let reservationEtag: string | undefined;
      // True when the key holds nothing this attempt wrote.
      const releaseStagedObject = async (): Promise<boolean> => {
        try {
          let currentEtagMatches = false;
          if (!ownsStagedObject) {
            if (!createdReservation || !reservationEtag) return true;
            const current = await this.env.SESSION_INGEST_R2.head?.(params.key);
            currentEtagMatches = current?.etag === reservationEtag;
          }
          if (
            !mayReleaseStagedObject({
              ownsStagedObject,
              createdReservation,
              currentEtagMatches,
            })
          )
            return true;
          await this.env.SESSION_INGEST_R2.delete(params.key);
          return true;
        } catch (error) {
          console.error('Failed to release a session ingest staging reservation', {
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      };
      try {
        const reservation = await this.env.SESSION_INGEST_R2.put(params.key, crypto.randomUUID(), {
          onlyIf: new Headers({ 'If-None-Match': '*' }),
        });
        createdReservation = reservation !== null && reservation !== undefined;
        reservationEtag =
          reservation?.etag ?? (await this.env.SESSION_INGEST_R2.head?.(params.key))?.etag;
        if (this.isDeleted()) {
          await cancelBody();
          return false;
        }
        if (!reservationEtag) throw new Error('Session R2 reservation disappeared');

        let written: R2Object | null;
        if (maxBytes === undefined) {
          written = await this.env.SESSION_INGEST_R2.put(params.key, body, {
            onlyIf: { etagMatches: reservationEtag },
          });
        } else if (body instanceof Uint8Array) {
          written = await this.env.SESSION_INGEST_R2.put(params.key, body, {
            onlyIf: { etagMatches: reservationEtag },
          });
        } else {
          const result = await this.writeBoundedMultipart(
            params.key,
            body,
            maxBytes,
            reservationEtag
          );
          if (result === 'too_large') return result;
          written = result;
        }
        const deleted = this.isDeleted();
        if (!written && !deleted) throw new Error('Session R2 reservation changed');
        ownsStagedObject = written !== null;
        published = written !== null && !deleted;
        return !deleted;
      } finally {
        if (published || (await releaseStagedObject()))
          this.db.delete(ingestMeta).where(eq(ingestMeta.key, pendingKey)).run();
      }
    })();
    this.activeR2Writes.add(operation);
    return operation.finally(() => this.activeR2Writes.delete(operation));
  }

  private async writeBoundedMultipart(
    key: string,
    body: ReadableStream<unknown>,
    maxBytes: number,
    reservationEtag: string
  ): Promise<R2Object | null | 'too_large'> {
    const partSize = 5 * 1024 * 1024;
    const reader = body.getReader();
    let buffer = new Uint8Array(partSize);
    let buffered = 0;
    let total = 0;
    let upload: R2MultipartUpload | undefined;
    const uploadedParts: R2UploadedPart[] = [];
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        if (!(result.value instanceof Uint8Array)) {
          throw new TypeError('Staging stream yielded a non-byte chunk');
        }
        total += result.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel('ingest body exceeded the staging byte budget').catch(() => {});
          await upload?.abort().catch(() => {});
          return 'too_large';
        }
        let offset = 0;
        while (offset < result.value.byteLength) {
          const count = Math.min(partSize - buffered, result.value.byteLength - offset);
          buffer.set(result.value.subarray(offset, offset + count), buffered);
          buffered += count;
          offset += count;
          if (buffered === partSize) {
            upload ??= await this.env.SESSION_INGEST_R2.createMultipartUpload(key);
            uploadedParts.push(await upload.uploadPart(uploadedParts.length + 1, buffer));
            buffer = new Uint8Array(partSize);
            buffered = 0;
          }
        }
      }

      if (!upload) {
        return this.env.SESSION_INGEST_R2.put(key, buffer.subarray(0, buffered), {
          onlyIf: { etagMatches: reservationEtag },
        });
      }
      if (buffered > 0) {
        uploadedParts.push(
          await upload.uploadPart(uploadedParts.length + 1, buffer.subarray(0, buffered))
        );
      }
      if (this.isDeleted()) {
        await upload.abort();
        return null;
      }
      const current = await this.env.SESSION_INGEST_R2.head(key);
      if (current?.etag !== reservationEtag) {
        await upload.abort();
        return null;
      }
      return await upload.complete(uploadedParts);
    } catch (error) {
      await upload?.abort().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async clearForWorktree(kiloUserId: string, sessionId: string): Promise<void> {
    sessionIdSchema.parse(sessionId);
    const doKey = `${kiloUserId}/${sessionId}`;
    if (this.ctx.id.name && this.ctx.id.name !== doKey)
      throw new Error('Session identity conflict');
    await this.clearSessionData({ kiloUserId, sessionId });
  }

  /**
   * Writes the deleted marker that fences ingest and same-ID creation without
   * starting the physical cleanup. The delete route confirms it before it
   * answers success; `clear` writes the same marker again before erasing.
   */
  async markDeleted(kiloUserId: string, sessionId: string): Promise<void> {
    sessionIdSchema.parse(sessionId);
    const doKey = `${kiloUserId}/${sessionId}`;
    if (this.ctx.id.name && this.ctx.id.name !== doKey)
      throw new Error('Session identity conflict');
    if (!this.schemaReady) await this.ensureMigrated();
    this.invalidatePersonalDiffCache();
    writeIngestMetaValue(this.db, 'deleted', 'true');
  }

  private async isRetired(kiloUserId: string, sessionId: string): Promise<boolean> {
    if (this.isDeleted()) return true;
    if (!(await readCommittedSessionRetirement(this.env, kiloUserId, sessionId))) return false;
    if (!this.schemaReady) await this.ensureMigrated();
    this.invalidatePersonalDiffCache();
    writeIngestMetaValue(this.db, 'deleted', 'true');
    return true;
  }

  async clear(identity?: { kiloUserId: string; sessionId: string }): Promise<void> {
    if (identity) {
      await this.clearSessionData(identity);
      return;
    }
    if (!this.hasStoredSchema()) {
      await this.clearSessionData(undefined);
      return;
    }
    const meta = this.db
      .select()
      .from(ingestMeta)
      .where(inArray(ingestMeta.key, ['kiloUserId', 'sessionId']))
      .all();
    const kiloUserId = meta.find(row => row.key === 'kiloUserId')?.value;
    const sessionId = meta.find(row => row.key === 'sessionId')?.value;
    await this.clearSessionData(kiloUserId && sessionId ? { kiloUserId, sessionId } : undefined);
  }

  private async clearSessionData(identity?: {
    kiloUserId: string;
    sessionId: string;
  }): Promise<void> {
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();
    if (!this.schemaReady) await this.ensureMigrated();
    this.db
      .insert(ingestMeta)
      .values({ key: 'deleted', value: 'true' })
      .onConflictDoUpdate({ target: ingestMeta.key, set: { value: 'true' } })
      .run();
    if (!this.cleanupOperation) {
      this.cleanupOperation = this.clearFencedSessionData(identity).finally(() => {
        this.cleanupOperation = undefined;
      });
    }
    await this.cleanupOperation;
  }

  private async clearFencedSessionData(identity?: {
    kiloUserId: string;
    sessionId: string;
  }): Promise<void> {
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();
    await this.ctx.storage.deleteAlarm();
    await Promise.allSettled([...this.activeR2Writes]);
    const keys = new Set(
      this.db
        .select({ item_data_r2_key: ingestItems.item_data_r2_key })
        .from(ingestItems)
        .where(isNotNull(ingestItems.item_data_r2_key))
        .all()
        .flatMap(row => (row.item_data_r2_key ? [row.item_data_r2_key] : []))
    );
    for (const row of this.db.select().from(ingestMeta).all()) {
      if (row.key.startsWith('pendingR2/') && row.value) keys.add(row.value);
      if (row.key.startsWith(REPLAY_PREFIX)) keys.add(row.key.slice(REPLAY_PREFIX.length));
    }
    const knownKeys = [...keys];
    for (let offset = 0; offset < knownKeys.length; offset += 1000) {
      await this.env.SESSION_INGEST_R2.delete(knownKeys.slice(offset, offset + 1000));
    }
    if (identity) {
      for (const namespace of ['ingest', 'items']) {
        const prefix = `${namespace}/${identity.kiloUserId}/${identity.sessionId}/`;
        let cursor: string | undefined;
        do {
          const page = await this.env.SESSION_INGEST_R2.list({ prefix, cursor, limit: 1000 });
          if (page.objects.length > 0)
            await this.env.SESSION_INGEST_R2.delete(page.objects.map(object => object.key));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.db.delete(ingestItems).run();
      this.db.delete(agentNotificationDispatch).run();
      this.db.delete(ingestMeta).where(ne(ingestMeta.key, 'deleted')).run();
    });
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();
    await this.ctx.storage.deleteAlarm();
  }

  async stageCloneR2Object(
    kiloUserId: string,
    sessionId: string,
    key: string,
    body: string
  ): Promise<boolean> {
    const name = `${kiloUserId}/${sessionId}`;
    if (
      !key.startsWith(`items/${name}/clone/`) ||
      (this.ctx.id.name && this.ctx.id.name !== name)
    ) {
      throw new Error('Session R2 identity conflict');
    }
    if ((await this.isRetired(kiloUserId, sessionId)) || this.isDeleted()) return false;
    const write = this.env.SESSION_INGEST_R2.put(key, body);
    this.activeR2Writes.add(write);
    try {
      await write;
      return !this.isDeleted();
    } finally {
      this.activeR2Writes.delete(write);
    }
  }

  private async wipeStorage(kiloUserId: string, sessionId: string): Promise<void> {
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();
    if ((await this.isRetired(kiloUserId, sessionId)) || this.isDeleted()) {
      throw new Error('Session deleted');
    }
    if (!this.hasStoredSchema()) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    // Capture the R2 keys first (synchronous SQLite). The SQLite wipe below must
    // never be separated from this key read by an R2 await: an R2 await opens the
    // Durable Object input gate, so a same-destination stageCloneBatch could commit
    // rows and clone meta, then the reset would delete that commit.
    const r2Rows = this.db
      .select({ item_data_r2_key: ingestItems.item_data_r2_key })
      .from(ingestItems)
      .where(isNotNull(ingestItems.item_data_r2_key))
      .all();
    const r2Keys = r2Rows.map(r => r.item_data_r2_key).filter((k): k is string => k !== null);

    this.ctx.storage.transactionSync(() => {
      this.db.delete(ingestItems).run();
      this.db.delete(agentNotificationDispatch).run();
      this.db.delete(ingestMeta).run();
    });
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();
    await this.ctx.storage.deleteAlarm();

    // Delete the captured R2 objects last, after the SQLite wipe is complete.
    if (r2Keys.length > 0) {
      try {
        await this.env.SESSION_INGEST_R2.delete(r2Keys);
      } catch (error) {
        console.error('Failed to delete wiped session ingest R2 bodies', {
          count: r2Keys.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Read the next bounded clone window of clone-eligible ingest rows in
   * (ingested_at, id) order after `cursor`. Returns the rows, the next cursor
   * (null when done), and a `done` flag. R2 bodies are not read here.
   *
   * The window holds at most `limit` rows and at most
   * {@link CLONE_WINDOW_MAX_BYTES} of stored row data, always keeping the first
   * row so a large row cannot stall the cursor, so the returned payload cannot
   * grow past one window.
   */
  async exportCloneBatch(
    cursor: IngestOrderCursor | null,
    limit: number
  ): Promise<ExportCloneBatchResult> {
    if (!this.hasStoredSchema()) return { rows: [], nextCursor: null, done: 0 < limit };
    const rows = this.db
      .select({
        id: ingestItems.id,
        item_id: ingestItems.item_id,
        item_type: ingestItems.item_type,
        item_data: ingestItems.item_data,
        item_data_r2_key: ingestItems.item_data_r2_key,
        ingested_at: ingestItems.ingested_at,
      })
      .from(ingestItems)
      .where(
        and(
          inArray(ingestItems.item_type, CLONE_ITEM_TYPES),
          cursor ? afterIngestOrderCursor(cursor) : undefined
        )
      )
      .orderBy(ingestItems.ingested_at, ingestItems.id)
      .limit(limit)
      .all();

    const fetched: CloneBatchRow[] = rows.map(row => ({
      itemId: row.item_id,
      itemType: row.item_type as CloneItemType,
      itemData: row.item_data,
      itemDataR2Key: row.item_data_r2_key,
      ingestedAt: row.ingested_at,
    }));

    const window: CloneBatchRow[] = [];
    let windowBytes = 0;
    let lastKept = -1;
    for (const [index, row] of fetched.entries()) {
      const rowBytes = cloneSourceRowBytes(row);
      if (window.length > 0 && windowBytes + rowBytes > CLONE_WINDOW_MAX_BYTES) break;
      window.push(row);
      windowBytes += rowBytes;
      lastKept = index;
    }

    const truncated = window.length < fetched.length;
    const done = !truncated && fetched.length < limit;
    const lastRow = lastKept < 0 ? undefined : rows[lastKept];
    const nextCursor = done || lastRow === undefined ? null : ingestOrderCursor(lastRow);

    return { rows: window, nextCursor, done };
  }

  /** True when this session holds a `message` row with exactly this message ID. */
  hasMessageItem(messageId: string): boolean {
    if (!this.hasStoredSchema()) return false;
    const row = this.db
      .select({ id: ingestItems.id })
      .from(ingestItems)
      .where(
        and(
          eq(ingestItems.item_type, 'message'),
          eq(ingestItems.item_id, getMessageItemIdentity(messageId))
        )
      )
      .get();
    return row !== undefined;
  }

  private readCloneStage(): CloneStageState {
    if (!this.hasStoredSchema()) return { kind: 'empty' };
    const completeSource = readCloneMeta(this.db, 'cloneCompleteSourceId');
    const upToMessageId = readCloneMeta(this.db, 'cloneUpToMessageId');
    if (completeSource !== null) {
      return {
        kind: 'complete',
        sourceSessionId: completeSource,
        destinationSessionId: readCloneMeta(this.db, 'cloneDestinationSessionId') ?? '',
        upToMessageId,
        rollingDigest: readCloneMeta(this.db, 'cloneRollingDigest') ?? '',
        copiedItemCount: Number(readCloneMeta(this.db, 'cloneCopiedItemCount') ?? '0') || 0,
      };
    }

    const source = readCloneMeta(this.db, 'cloneSourceSessionId');
    const destination = readCloneMeta(this.db, 'cloneDestinationSessionId');
    if (source !== null && destination !== null) {
      const nextCursorRaw = readCloneMeta(this.db, 'cloneNextCursor');
      let nextCursor: IngestOrderCursor | null = null;
      if (nextCursorRaw !== null) {
        try {
          nextCursor = JSON.parse(nextCursorRaw) as IngestOrderCursor;
        } catch {
          nextCursor = null;
        }
      }
      return {
        kind: 'in_progress',
        sourceSessionId: source,
        destinationSessionId: destination,
        upToMessageId,
        nextCursor,
        rollingDigest: readCloneMeta(this.db, 'cloneRollingDigest') ?? '',
        copiedItemCount: Number(readCloneMeta(this.db, 'cloneCopiedItemCount') ?? '0') || 0,
        ...readCloneVerification(this.db),
      };
    }

    return { kind: 'empty' };
  }

  /**
   * Persist one batch of already-rewritten clone rows and advance the clone stage
   * state. Idempotent for the same source: re-staging the same batch upserts the
   * same rows and rewrites the same meta. A different stored source, destination,
   * or message cut is rejected without mutation.
   */
  async stageCloneBatch(
    kiloUserId: string,
    params: StageCloneBatchParams
  ): Promise<StageCloneBatchResult> {
    if ((await this.isRetired(kiloUserId, params.destinationSessionId)) || this.isDeleted()) {
      throw new Error('Session deleted');
    }
    const migrated = !this.schemaReady;
    if (migrated) await this.ensureMigrated();
    if (
      (migrated && (await this.isRetired(kiloUserId, params.destinationSessionId))) ||
      this.isDeleted()
    ) {
      throw new Error('Session deleted');
    }
    const stage = this.readCloneStage();

    if (stage.kind === 'complete') {
      if (isSameCloneStage(stage, params)) {
        return {
          status: 'complete',
          sourceSessionId: stage.sourceSessionId,
          destinationSessionId: stage.destinationSessionId,
        };
      }
      return {
        status: 'mismatch',
        storedSourceSessionId: stage.sourceSessionId,
        storedDestinationSessionId: stage.destinationSessionId,
      };
    }

    if (stage.kind === 'in_progress' && !isSameCloneStage(stage, params)) {
      return {
        status: 'mismatch',
        storedSourceSessionId: stage.sourceSessionId,
        storedDestinationSessionId: stage.destinationSessionId,
      };
    }

    // The rows and stage metadata commit together so a failed insert cannot leave partial
    // cloned rows visible under an unchanged mutation generation.
    this.ctx.storage.transactionSync(() => {
      for (const row of params.rows) {
        // A copied message row keeps the same contribution rule the ingest path stores, so a
        // replacement in the destination never reads the copied body either.
        const costUsd =
          row.itemType === 'message'
            ? storedAssistantMessageCostUsd({
                item_data: row.itemData,
                item_data_r2_key: row.itemDataR2Key,
              })
            : null;
        this.db
          .insert(ingestItems)
          .values({
            item_id: row.itemId,
            item_type: row.itemType,
            item_data: row.itemData,
            item_data_r2_key: row.itemDataR2Key,
            ingested_at: row.ingestedAt,
            cost_usd: costUsd,
          })
          .onConflictDoUpdate({
            target: ingestItems.item_id,
            set: {
              item_type: row.itemType,
              item_data: row.itemData,
              item_data_r2_key: row.itemDataR2Key,
              ingested_at: row.ingestedAt,
              cost_usd: costUsd,
            },
          })
          .run();
      }

      writeCloneMeta(this.db, 'cloneSourceSessionId', params.sourceSessionId);
      writeCloneMeta(this.db, 'cloneDestinationSessionId', params.destinationSessionId);
      // Staged rows are written here, outside the ingest loop, so the running cost no longer
      // describes them: drop it and let the destination seed from its copied rows once.
      this.db.delete(ingestMeta).where(eq(ingestMeta.key, RUNNING_ASSISTANT_COST_META_KEY)).run();
      clearRunningCostSeedMeta(this.db);
      // Keep "no cut key <=> full clone" true on every write, without relying on
      // resets wiping the whole meta table.
      if (params.upToMessageId !== undefined) {
        writeCloneMeta(this.db, 'cloneUpToMessageId', params.upToMessageId);
      } else {
        this.db.delete(ingestMeta).where(eq(ingestMeta.key, 'cloneUpToMessageId')).run();
      }
      writeCloneMeta(this.db, 'cloneNextCursor', JSON.stringify(params.nextCursor));
      writeCloneMeta(this.db, 'cloneRollingDigest', params.rollingDigest);
      writeCloneMeta(this.db, 'cloneCopiedItemCount', String(params.copiedItemCount));
    });
    this.bumpMutationGeneration();
    this.invalidatePersonalDiffCache();

    return {
      status: 'staged',
      sourceSessionId: params.sourceSessionId,
      destinationSessionId: params.destinationSessionId,
      nextCursor: params.nextCursor,
      rollingDigest: params.rollingDigest,
      copiedItemCount: params.copiedItemCount,
    };
  }

  inspectCloneStage(params: InspectCloneStageParams): InspectCloneStageResult {
    const stage = this.readCloneStage();

    if (stage.kind === 'empty') {
      return { status: 'empty' };
    }

    if (!isSameCloneStage(stage, params)) {
      return {
        status: 'mismatch',
        storedSourceSessionId: stage.sourceSessionId,
        storedDestinationSessionId: stage.destinationSessionId,
        storedStage: stage.kind === 'complete' ? 'complete' : 'in_progress',
      };
    }

    if (stage.kind === 'complete') {
      return {
        status: 'complete',
        sourceSessionId: stage.sourceSessionId,
        destinationSessionId: stage.destinationSessionId,
        rollingDigest: stage.rollingDigest,
        copiedItemCount: stage.copiedItemCount,
      };
    }

    return {
      status: 'in_progress',
      sourceSessionId: stage.sourceSessionId,
      destinationSessionId: stage.destinationSessionId,
      nextCursor: stage.nextCursor,
      rollingDigest: stage.rollingDigest,
      copiedItemCount: stage.copiedItemCount,
      verifyCursor: stage.verifyCursor,
      verifyChain: stage.verifyChain,
      verifyRows: stage.verifyRows,
    };
  }

  /**
   * Persist how far the source verification of an in-progress stage has read.
   * Idempotent for the same stage identity; a stage of another source,
   * destination, or cut is reported as a mismatch without mutation.
   */
  async stageCloneVerification(
    kiloUserId: string,
    params: StageCloneVerificationParams
  ): Promise<StageCloneVerificationResult> {
    if ((await this.isRetired(kiloUserId, params.destinationSessionId)) || this.isDeleted()) {
      throw new Error('Session deleted');
    }
    const stage = this.readCloneStage();

    if (stage.kind !== 'in_progress' || !isSameCloneStage(stage, params)) {
      return {
        status: 'mismatch',
        storedSourceSessionId: stage.kind === 'empty' ? null : stage.sourceSessionId,
        storedDestinationSessionId: stage.kind === 'empty' ? null : stage.destinationSessionId,
      };
    }

    // One transaction: a cursor, chain, and row count from different write
    // attempts would make the resumed chain disagree with itself.
    this.ctx.storage.transactionSync(() => {
      writeCloneVerification(this.db, {
        verifyCursor: params.verifyCursor,
        verifyChain: params.verifyChain,
        verifyRows: params.verifyRows,
      });
    });
    return { status: 'staged' };
  }

  async finalizeCloneStage(
    kiloUserId: string,
    params: FinalizeCloneStageParams
  ): Promise<FinalizeCloneStageResult> {
    if ((await this.isRetired(kiloUserId, params.destinationSessionId)) || this.isDeleted()) {
      throw new Error('Session deleted');
    }
    const stage = this.readCloneStage();

    if (stage.kind === 'empty') {
      return { status: 'empty' };
    }

    if (!isSameCloneStage(stage, params)) {
      return {
        status: 'mismatch',
        storedSourceSessionId: stage.sourceSessionId,
        storedDestinationSessionId: stage.destinationSessionId,
      };
    }

    if (stage.kind === 'complete') {
      return {
        status: 'complete',
        sourceSessionId: stage.sourceSessionId,
        destinationSessionId: stage.destinationSessionId,
      };
    }

    if (
      stage.rollingDigest !== params.finalDigest ||
      stage.copiedItemCount !== params.finalItemCount
    ) {
      return {
        status: 'digest_mismatch',
        expectedDigest: params.finalDigest,
        actualDigest: stage.rollingDigest,
        expectedItemCount: params.finalItemCount,
        actualItemCount: stage.copiedItemCount,
      };
    }

    writeCloneMeta(this.db, 'cloneCompleteSourceId', params.sourceSessionId);
    return {
      status: 'complete',
      sourceSessionId: params.sourceSessionId,
      destinationSessionId: params.destinationSessionId,
    };
  }

  /** Delete every staged row, any R2 objects the stage wrote, and the clone state markers. */
  async resetCloneStage(kiloUserId: string, sessionId: string): Promise<void> {
    await this.wipeStorage(kiloUserId, sessionId);
  }
}

const EXPORT_R2_PREFETCH_CONCURRENCY = 6;
const EXPORT_PREFETCH_BUFFER_LIMIT = 24;
const EXPORT_PREFETCH_MAX_INLINE_BYTES = 2 * 1024 * 1024;

type ItemDataRef = Pick<typeof ingestItems.$inferSelect, 'item_data' | 'item_data_r2_key'>;

type ResolvedExportItem = { kind: 'inline'; data: string } | { kind: 'r2'; obj: R2ObjectBody };

type SettledExportItem =
  | { ok: true; value: ResolvedExportItem | null }
  | { ok: false; error: unknown };

type RawExportEntry =
  | { kind: 'message'; row: PartExportRow }
  | { kind: 'part'; row: PartExportRow }
  | { kind: 'message_end' };

type QueuedExportEntry =
  | {
      kind: 'message';
      row: PartExportRow;
      inlineBytes: number;
      r2Promise: Promise<SettledExportItem> | null;
    }
  | {
      kind: 'part';
      row: PartExportRow;
      inlineBytes: number;
      r2Promise: Promise<SettledExportItem> | null;
    }
  | { kind: 'message_end' };

function* iterateExportEntries(
  db: DrizzleSqliteDODatabase,
  batchSize: number,
  ingestedBeforeCondition: ReturnType<typeof lt> | undefined,
  upToMessageId: string | undefined,
  includePreviousLayout: (messageId: string) => boolean
): Generator<RawExportEntry, void, void> {
  let msgCursor: IngestOrderCursor | undefined;

  while (true) {
    const msgBatch = db
      .select({
        id: ingestItems.id,
        ingested_at: ingestItems.ingested_at,
        item_id: ingestItems.item_id,
        item_data: ingestItems.item_data,
        item_data_r2_key: ingestItems.item_data_r2_key,
      })
      .from(ingestItems)
      .where(exportMessagePageWhere(ingestedBeforeCondition, msgCursor))
      .orderBy(ingestItems.ingested_at, ingestItems.id)
      .limit(batchSize)
      .all();

    if (msgBatch.length === 0) break;
    msgCursor = ingestOrderCursor(msgBatch[msgBatch.length - 1]);

    for (const msgRow of msgBatch) {
      if (
        upToMessageId !== undefined &&
        !isItemWithinMessageCut({ itemType: 'message', itemId: msgRow.item_id }, upToMessageId)
      ) {
        continue;
      }
      yield { kind: 'message', row: msgRow };

      const msgId =
        parseMessageItemIdentity(msgRow.item_id) ??
        msgRow.item_id.slice(MESSAGE_ITEM_ID_PREFIX.length);
      for (const partRow of streamMessagePartRows<PartExportRow>({
        messageId: msgId,
        order: 'ingest',
        batchSize,
        includePreviousLayout: includePreviousLayout(msgId),
        fetchPage: (range, after, limit) =>
          db
            .select({
              id: ingestItems.id,
              ingested_at: ingestItems.ingested_at,
              item_id: ingestItems.item_id,
              item_data: ingestItems.item_data,
              item_data_r2_key: ingestItems.item_data_r2_key,
            })
            .from(ingestItems)
            .where(
              and(
                eq(ingestItems.item_type, 'part'),
                gte(ingestItems.item_id, range.start),
                lt(ingestItems.item_id, range.end),
                ingestedBeforeCondition,
                after
                  ? afterIngestOrderCursor({
                      ingestedAt: after.ingested_at,
                      id: after.id,
                    })
                  : undefined
              )
            )
            .orderBy(ingestItems.ingested_at, ingestItems.id)
            .limit(limit)
            .all(),
      })) {
        yield { kind: 'part', row: partRow };
      }

      yield { kind: 'message_end' };
    }
  }
}

async function settleExportItemData(ref: ItemDataRef, r2: R2Bucket): Promise<SettledExportItem> {
  try {
    return { ok: true, value: await resolveExportItemData(ref, r2) };
  } catch (error) {
    return { ok: false, error };
  }
}

function unwrapSettledExportItem(settled: SettledExportItem): ResolvedExportItem | null {
  if (!settled.ok) throw settled.error;
  return settled.value;
}

async function cancelResolvedR2Body(resolved: ResolvedExportItem | null): Promise<void> {
  if (resolved?.kind === 'r2') {
    await resolved.obj.body.cancel().catch(() => {});
  }
}

async function resolveExportItemData(
  ref: ItemDataRef,
  r2: R2Bucket
): Promise<ResolvedExportItem | null> {
  if (!ref.item_data_r2_key) {
    return { kind: 'inline', data: ref.item_data };
  }
  const obj = await r2.get(ref.item_data_r2_key);
  if (!obj) {
    return null;
  }
  return { kind: 'r2', obj };
}

async function enqueueResolvedItemData(
  controller: ReadableStreamDefaultController<Uint8Array>,
  resolved: ResolvedExportItem,
  encoder: TextEncoder
): Promise<void> {
  if (resolved.kind === 'inline') {
    controller.enqueue(encoder.encode(resolved.data));
    return;
  }
  const reader = resolved.obj.body.getReader();
  let completed = false;
  try {
    while (true) {
      const result: ReadableStreamReadResult<Uint8Array> = await reader.read();
      if (result.done) {
        completed = true;
        break;
      }
      controller.enqueue(result.value);
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

async function enqueueItemData(
  controller: ReadableStreamDefaultController<Uint8Array>,
  ref: ItemDataRef,
  r2: R2Bucket,
  encoder: TextEncoder,
  missingFallback = '{}'
): Promise<void> {
  const resolved = await resolveExportItemData(ref, r2);
  if (resolved === null) {
    console.error('R2 blob missing during export, using fallback item data', {
      r2Key: ref.item_data_r2_key,
    });
    controller.enqueue(encoder.encode(missingFallback));
    return;
  }
  await enqueueResolvedItemData(controller, resolved, encoder);
}

export function getSessionIngestDO(
  env: Env,
  params: { kiloUserId: string; sessionId: string },
  options?: DurableObjectNamespaceGetDurableObjectOptions
) {
  return env.SESSION_INGEST_DO.getByName(`${params.kiloUserId}/${params.sessionId}`, options);
}
