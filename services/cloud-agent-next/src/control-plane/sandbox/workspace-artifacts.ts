import { and, asc, count, eq, inArray, gt, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import {
  validateWorkspaceArtifactPath,
  workspaceArtifactCommitInputSchema,
  workspaceArtifactDeleteInputSchema,
  workspaceArtifactIdentitySchema,
  workspaceArtifactObjectKey,
  workspaceArtifactReserveInputSchema,
  WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS,
  WORKSPACE_ARTIFACT_MAX_FILE_BYTES,
  WORKSPACE_ARTIFACT_MAX_FILES,
  WORKSPACE_ARTIFACT_MAX_TOTAL_BYTES,
  WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
  type CommitWorkspaceArtifactResult,
  type DeleteWorkspaceArtifactForUserResult,
  type DeleteWorkspaceArtifactResult,
  type ReserveWorkspaceArtifactUploadResult,
  type WorkspaceArtifactCommitInput,
  type WorkspaceArtifactDeleteInput,
  type WorkspaceArtifactEntry,
  type WorkspaceArtifactEntryLookup,
  type WorkspaceArtifactIdentity,
  type WorkspaceArtifactList,
  type WorkspaceArtifactReserveInput,
} from '../../shared/workspace-artifacts.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import { deleteSandboxProcesses } from './sandbox-processes.js';
import { workspaceArtifactOrphans, workspaceArtifacts } from './sqlite-schema.js';
import { isSandboxV1Workspace, readWorkspaceSpec, requireLiveWorkspace } from './workspace-spec.js';

const WORKSPACE_ARTIFACT_REVISION_KEY = 'workspace_artifacts_revision';
const WORKSPACE_ARTIFACT_RESERVATION_PREFIX = 'workspace_artifact_reservation:';
const WORKSPACE_ARTIFACT_CACHE_TTL_MS = 60_000;
/** The object-key prefix of a spilled exec replay receipt; the v1 idempotency layer owns it. */
const V1_REPLAY_ARTIFACT_PREFIX = 'v1-idempotency/';
const workspaceArtifactReservationSchema = z
  .object({
    sandboxId: z.string().min(1),
    expiresAt: z.number().int().nonnegative(),
    // Optional only so reservations written before this field still parse.
    sizeBytes: z.number().int().nonnegative().optional(),
  })
  .strict();

type WorkspaceArtifactReservation = z.infer<typeof workspaceArtifactReservationSchema>;

function workspaceArtifactReservationKey(objectKey: string): string {
  return `${WORKSPACE_ARTIFACT_RESERVATION_PREFIX}${objectKey}`;
}

type WorkspaceArtifactDatabase = ReturnType<typeof drizzle>;
type WorkspaceArtifactTransaction = Parameters<
  Parameters<WorkspaceArtifactDatabase['transaction']>[0]
>[0];

export type WorkspaceArtifactIndex = ReturnType<typeof createWorkspaceArtifactIndex>;

export function createWorkspaceArtifactIndex(input: {
  db: WorkspaceArtifactDatabase;
  storage: Pick<DurableObjectStorage, 'kv'>;
  sandboxId: string;
  now?: () => number;
  onChanged?: (revision: number) => void;
}) {
  const now = input.now ?? Date.now;

  type ArtifactTotals = { count: number; bytes: number };
  type TotalsCacheEntry = ArtifactTotals & { revision: number; at: number };
  type CommitOutcome = {
    result: CommitWorkspaceArtifactResult;
    orphanSweepNeeded: boolean;
  };
  type OrphanCountCacheEntry = { count: number; at: number };
  type EarliestOrphanCacheEntry = { queuedAt: number | null; at: number };

  // Each cache holds at most one entry. A TTL plus the artifact revision and
  // explicit mutation updates keep quota checks exact without rescanning.
  let totalsCache: TotalsCacheEntry | null = null;
  let queuedOrphanCache: OrphanCountCacheEntry | null = null;
  let earliestOrphanCache: EarliestOrphanCacheEntry | null = null;

  function cacheFresh(at: number, cachedAt: number): boolean {
    return at >= cachedAt && at - cachedAt <= WORKSPACE_ARTIFACT_CACHE_TTL_MS;
  }

  function isReplayArtifactKey(objectKey: string): boolean {
    return objectKey.startsWith(V1_REPLAY_ARTIFACT_PREFIX);
  }

  function invalidateOrphanCaches(): void {
    queuedOrphanCache = null;
    earliestOrphanCache = null;
  }

  function invalidateAllCaches(): void {
    totalsCache = null;
    invalidateOrphanCaches();
  }

  function revision(): number {
    const stored = input.storage.kv.get<number>(WORKSPACE_ARTIFACT_REVISION_KEY);
    return typeof stored === 'number' && Number.isSafeInteger(stored) && stored >= 0 ? stored : 0;
  }

  function bumpRevision(): number {
    const next = revision() + 1;
    if (!Number.isSafeInteger(next)) throw new Error('Workspace artifact revision exhausted');
    input.storage.kv.put(WORKSPACE_ARTIFACT_REVISION_KEY, next);
    return next;
  }

  function transact<T>(action: (tx: WorkspaceArtifactTransaction) => T): T {
    try {
      return input.db.transaction(action);
    } catch (error) {
      // A rolled-back transaction must not leave any incrementally updated cache behind.
      invalidateAllCaches();
      throw error;
    }
  }

  function writeOrphan(tx: WorkspaceArtifactTransaction, objectKey: string, at: number): void {
    tx.insert(workspaceArtifactOrphans)
      .values({ object_key: objectKey, queued_at: at })
      .onConflictDoNothing()
      .run();
  }

  function readReservation(objectKey: string): WorkspaceArtifactReservation | null {
    const parsed = workspaceArtifactReservationSchema.safeParse(
      input.storage.kv.get(workspaceArtifactReservationKey(objectKey))
    );
    return parsed.success ? parsed.data : null;
  }

  function writeReservation(objectKey: string, at: number, sizeBytes: number): void {
    input.storage.kv.put(workspaceArtifactReservationKey(objectKey), {
      sandboxId: input.sandboxId,
      expiresAt: at + WORKSPACE_ARTIFACT_RESERVATION_TTL_MS,
      sizeBytes,
    } satisfies WorkspaceArtifactReservation);
  }

  /** Uploads that may still be streaming into the bucket; they hold storage before commit. */
  function activeReservations(at: number): { count: number; bytes: number } {
    let active = 0;
    let bytes = 0;
    for (const [, value] of input.storage.kv.list<unknown>({
      prefix: WORKSPACE_ARTIFACT_RESERVATION_PREFIX,
    })) {
      const parsed = workspaceArtifactReservationSchema.safeParse(value);
      if (!parsed.success || parsed.data.expiresAt <= at) continue;
      active += 1;
      bytes += parsed.data.sizeBytes ?? WORKSPACE_ARTIFACT_MAX_FILE_BYTES;
    }
    return { count: active, bytes };
  }

  function deleteReservation(objectKey: string): void {
    input.storage.kv.delete(workspaceArtifactReservationKey(objectKey));
  }

  function hasOrphan(tx: WorkspaceArtifactTransaction, objectKey: string): boolean {
    return (
      tx
        .select({ objectKey: workspaceArtifactOrphans.object_key })
        .from(workspaceArtifactOrphans)
        .where(eq(workspaceArtifactOrphans.object_key, objectKey))
        .get() !== undefined
    );
  }

  function entryFromRow(row: typeof workspaceArtifacts.$inferSelect): WorkspaceArtifactEntry {
    return {
      relativePath: row.relative_path,
      contentHash: row.content_hash,
      sizeBytes: row.size_bytes,
      contentType: row.content_type,
      updatedAt: row.updated_at,
    };
  }

  function cachedTotals(): TotalsCacheEntry | null {
    const at = now();
    if (
      totalsCache === null ||
      totalsCache.revision !== revision() ||
      !cacheFresh(at, totalsCache.at)
    ) {
      totalsCache = null;
      return null;
    }
    return totalsCache;
  }

  function setTotalsCache(totals: ArtifactTotals, at = now()): void {
    totalsCache = { revision: revision(), count: totals.count, bytes: totals.bytes, at };
  }

  function totals(tx: WorkspaceArtifactTransaction): ArtifactTotals {
    const cached = cachedTotals();
    if (cached !== null) return cached;
    const row = tx
      .select({
        count: count(),
        bytes: sql<number>`coalesce(sum(${workspaceArtifacts.size_bytes}), 0)`,
      })
      .from(workspaceArtifacts)
      .get();
    const computed = { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
    setTotalsCache(computed);
    return computed;
  }

  function recordOrphanInserted(objectKey: string, queuedAt: number): void {
    const at = now();
    if (queuedOrphanCache !== null) {
      if (cacheFresh(at, queuedOrphanCache.at)) {
        queuedOrphanCache = {
          count: queuedOrphanCache.count + (isReplayArtifactKey(objectKey) ? 0 : 1),
          at: queuedOrphanCache.at,
        };
      } else {
        queuedOrphanCache = null;
      }
    }
    if (earliestOrphanCache !== null) {
      if (cacheFresh(at, earliestOrphanCache.at)) {
        const previous = earliestOrphanCache.queuedAt;
        earliestOrphanCache = {
          queuedAt: previous === null ? queuedAt : Math.min(previous, queuedAt),
          at: earliestOrphanCache.at,
        };
      } else {
        earliestOrphanCache = null;
      }
    }
  }

  function recordOrphansRemoved(objectKeys: readonly string[]): void {
    const at = now();
    if (queuedOrphanCache !== null) {
      if (cacheFresh(at, queuedOrphanCache.at)) {
        const removed = objectKeys.reduce(
          (total, objectKey) => total + (isReplayArtifactKey(objectKey) ? 0 : 1),
          0
        );
        queuedOrphanCache = {
          count: Math.max(0, queuedOrphanCache.count - removed),
          at: queuedOrphanCache.at,
        };
      } else {
        queuedOrphanCache = null;
      }
    }
    // Deleting the earliest row can move the minimum; recompute on demand.
    earliestOrphanCache = null;
  }

  function withinQuota(
    current: ArtifactTotals,
    sizeBytes: number,
    previousSizeBytes: number | null,
    reservedBytes = 0
  ): boolean {
    if (previousSizeBytes !== null && sizeBytes <= previousSizeBytes && reservedBytes === 0)
      return true;
    if (previousSizeBytes === null && current.count + 1 > WORKSPACE_ARTIFACT_MAX_FILES)
      return false;
    const growth = Math.max(0, sizeBytes - (previousSizeBytes ?? 0));
    return current.bytes + reservedBytes + growth <= WORKSPACE_ARTIFACT_MAX_TOTAL_BYTES;
  }

  function queuedOrphanCount(tx: WorkspaceArtifactTransaction): number {
    const at = now();
    if (queuedOrphanCache !== null && cacheFresh(at, queuedOrphanCache.at)) {
      return queuedOrphanCache.count;
    }
    queuedOrphanCache = null;
    // Spilled exec replay receipts share the orphan table but are not uploaded artifacts, so
    // they must not consume the file budget. The literal prefix match mirrors the sweep.
    const queued =
      tx
        .select({ value: count() })
        .from(workspaceArtifactOrphans)
        .where(
          sql`instr(${workspaceArtifactOrphans.object_key}, ${V1_REPLAY_ARTIFACT_PREFIX}) <> 1`
        )
        .get()?.value ?? 0;
    queuedOrphanCache = { count: queued, at };
    return queued;
  }

  function withinReservationQuota(
    current: ArtifactTotals,
    queued: number,
    replacesExistingPath: boolean
  ): boolean {
    if (queued >= WORKSPACE_ARTIFACT_MAX_FILES) return false;
    if (replacesExistingPath) return true;
    return current.count + queued < WORKSPACE_ARTIFACT_MAX_FILES;
  }

  function clearRows(): number {
    return transact(tx => {
      const queued = tx
        .select({ objectKey: workspaceArtifactOrphans.object_key })
        .from(workspaceArtifactOrphans)
        .all();
      for (const row of queued) deleteReservation(row.objectKey);
      const rows = tx
        .select({ objectKey: workspaceArtifacts.object_key })
        .from(workspaceArtifacts)
        .all();
      if (rows.length === 0) return 0;
      const at = now();
      for (const row of rows) writeOrphan(tx, row.objectKey, at);
      tx.delete(workspaceArtifacts).run();
      bumpRevision();
      setTotalsCache({ count: 0, bytes: 0 });
      invalidateOrphanCaches();
      return rows.length;
    });
  }

  return {
    reserve(reserveInput: WorkspaceArtifactReserveInput): ReserveWorkspaceArtifactUploadResult {
      const path = validateWorkspaceArtifactPath(reserveInput.relativePath);
      if (!path.ok) return { status: 'invalid_path' };
      if (
        !Number.isSafeInteger(reserveInput.sizeBytes) ||
        reserveInput.sizeBytes < 0 ||
        reserveInput.sizeBytes > WORKSPACE_ARTIFACT_MAX_FILE_BYTES
      ) {
        return { status: 'quota_exceeded' };
      }
      const parsed = workspaceArtifactReserveInputSchema.safeParse(reserveInput);
      if (!parsed.success) return { status: 'invalid_path' };
      if (parsed.data.contentHash !== undefined) {
        const existing = input.db
          .select({
            contentHash: workspaceArtifacts.content_hash,
            sizeBytes: workspaceArtifacts.size_bytes,
          })
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .get();
        if (
          existing?.contentHash === parsed.data.contentHash &&
          existing.sizeBytes === parsed.data.sizeBytes
        ) {
          return { status: 'unchanged', revision: revision() };
        }
      }
      const at = now();
      return transact(tx => {
        const existing = tx
          .select({ sizeBytes: workspaceArtifacts.size_bytes })
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .get();
        const previousSizeBytes = existing?.sizeBytes ?? null;
        const current = totals(tx);
        if (
          !withinQuota(current, parsed.data.sizeBytes, previousSizeBytes) ||
          !withinReservationQuota(current, queuedOrphanCount(tx), existing !== undefined)
        ) {
          return { status: 'quota_exceeded' };
        }
        // In-flight uploads already occupy bucket storage, so they count against
        // the byte quota. Exceeding it is transient: the caller retries later.
        const active = activeReservations(at);
        if (
          active.count >= WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS ||
          !withinQuota(current, parsed.data.sizeBytes, previousSizeBytes, active.bytes)
        ) {
          return { status: 'busy' };
        }
        const objectKey = workspaceArtifactObjectKey(input.sandboxId, crypto.randomUUID());
        writeOrphan(tx, objectKey, at);
        recordOrphanInserted(objectKey, at);
        writeReservation(objectKey, at, parsed.data.sizeBytes);
        return { status: 'ok', objectKey };
      });
    },

    commit(commitInput: WorkspaceArtifactCommitInput): CommitWorkspaceArtifactResult {
      return this.commitWithEffects(commitInput).result;
    },

    commitWithEffects(commitInput: WorkspaceArtifactCommitInput): CommitOutcome {
      const parsed = workspaceArtifactCommitInputSchema.safeParse(commitInput);
      if (!parsed.success) {
        return {
          result: validateWorkspaceArtifactPath(commitInput.relativePath).ok
            ? { status: 'quota_exceeded' }
            : { status: 'invalid_path' },
          orphanSweepNeeded: false,
        };
      }
      const { relativePath, objectKey, contentHash, sizeBytes, contentType } = parsed.data;
      if (!objectKey.startsWith(`${input.sandboxId}/`)) {
        return { result: { status: 'invalid_path' }, orphanSweepNeeded: false };
      }
      const at = now();
      const outcome = transact((tx): CommitOutcome => {
        const existing = tx
          .select()
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, relativePath))
          .get();
        const orphan = hasOrphan(tx, objectKey);
        if (
          existing?.object_key === objectKey &&
          existing.content_hash === contentHash &&
          !orphan
        ) {
          deleteReservation(objectKey);
          return {
            result: { status: 'unchanged', revision: revision() },
            orphanSweepNeeded: false,
          };
        }
        const reservation = readReservation(objectKey);
        if (reservation === null || reservation.sandboxId !== input.sandboxId || !orphan) {
          if (reservation !== null) deleteReservation(objectKey);
          return {
            result: { status: 'reservation_missing' },
            orphanSweepNeeded: false,
          };
        }
        if (reservation.expiresAt <= at) {
          // Leave the reservation for the alarm to claim and delete; deleting
          // it here would hide the expired object until the orphan grace.
          return {
            result: { status: 'reservation_expired' },
            orphanSweepNeeded: true,
          };
        }
        if (existing?.content_hash === contentHash) {
          deleteReservation(objectKey);
          if (existing.object_key === objectKey) {
            tx.delete(workspaceArtifactOrphans)
              .where(eq(workspaceArtifactOrphans.object_key, objectKey))
              .run();
            recordOrphansRemoved([objectKey]);
          }
          return {
            result: { status: 'unchanged', revision: revision() },
            orphanSweepNeeded: false,
          };
        }
        const previousSizeBytes = existing?.size_bytes ?? null;
        if (
          !(previousSizeBytes !== null && sizeBytes <= previousSizeBytes) &&
          !withinQuota(totals(tx), sizeBytes, previousSizeBytes)
        ) {
          deleteReservation(objectKey);
          return { result: { status: 'quota_exceeded' }, orphanSweepNeeded: false };
        }
        const totalsBefore = cachedTotals();
        let orphanQueued = false;
        if (existing !== undefined && existing.object_key !== objectKey) {
          const oldKeyAlreadyOrphan = hasOrphan(tx, existing.object_key);
          writeOrphan(tx, existing.object_key, at);
          if (!oldKeyAlreadyOrphan) recordOrphanInserted(existing.object_key, at);
          orphanQueued = true;
        }
        deleteReservation(objectKey);
        tx.delete(workspaceArtifactOrphans)
          .where(eq(workspaceArtifactOrphans.object_key, objectKey))
          .run();
        recordOrphansRemoved([objectKey]);
        tx.insert(workspaceArtifacts)
          .values({
            relative_path: relativePath,
            object_key: objectKey,
            content_hash: contentHash,
            size_bytes: sizeBytes,
            content_type: contentType,
            updated_at: at,
          })
          .onConflictDoUpdate({
            target: workspaceArtifacts.relative_path,
            set: {
              object_key: objectKey,
              content_hash: contentHash,
              size_bytes: sizeBytes,
              content_type: contentType,
              updated_at: at,
            },
          })
          .run();
        const nextRevision = bumpRevision();
        if (totalsBefore !== null) {
          setTotalsCache(
            {
              count: totalsBefore.count + (existing === undefined ? 1 : 0),
              bytes: totalsBefore.bytes + sizeBytes - (existing?.size_bytes ?? 0),
            },
            totalsBefore.at
          );
        }
        return {
          result: { status: 'committed', revision: nextRevision },
          orphanSweepNeeded: orphanQueued,
        };
      });
      if (outcome.result.status === 'committed') input.onChanged?.(outcome.result.revision);
      return outcome;
    },

    deleteForUser(deleteInput: {
      relativePath: string;
      expectedHash: string;
    }): DeleteWorkspaceArtifactForUserResult {
      const parsed = workspaceArtifactDeleteInputSchema.safeParse(deleteInput);
      if (!parsed.success) return { status: 'absent', revision: revision() };
      const at = now();
      const result = transact((tx): DeleteWorkspaceArtifactForUserResult => {
        const existing = tx
          .select()
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .get();
        if (existing === undefined) {
          return { status: 'absent', revision: revision() };
        }
        if (existing.content_hash !== parsed.data.expectedHash) {
          return { status: 'hash_mismatch', revision: revision() };
        }
        const totalsBefore = cachedTotals();
        const orphanAlreadyPresent = hasOrphan(tx, existing.object_key);
        writeOrphan(tx, existing.object_key, at);
        if (!orphanAlreadyPresent) recordOrphanInserted(existing.object_key, at);
        tx.delete(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .run();
        const nextRevision = bumpRevision();
        if (totalsBefore !== null) {
          setTotalsCache(
            {
              count: totalsBefore.count - 1,
              bytes: totalsBefore.bytes - existing.size_bytes,
            },
            totalsBefore.at
          );
        }
        return { status: 'deleted', revision: nextRevision };
      });
      if (result.status === 'deleted') input.onChanged?.(result.revision);
      return result;
    },

    list(): WorkspaceArtifactList {
      return {
        revision: revision(),
        entries: input.db
          .select()
          .from(workspaceArtifacts)
          .orderBy(asc(workspaceArtifacts.relative_path))
          .all()
          .map(entryFromRow),
      };
    },

    get(relativePath: string): WorkspaceArtifactEntryLookup | null {
      const row = input.db
        .select()
        .from(workspaceArtifacts)
        .where(eq(workspaceArtifacts.relative_path, relativePath))
        .get();
      return row === undefined ? null : { objectKey: row.object_key, entry: entryFromRow(row) };
    },

    /**
     * Frees the active-upload slot of a reservation whose upload failed. The orphan
     * row stays, so the sweep still deletes anything storage kept.
     */
    release(objectKey: string): void {
      if (!objectKey.startsWith(`${input.sandboxId}/`)) return;
      if (readReservation(objectKey)?.sandboxId !== input.sandboxId) return;
      deleteReservation(objectKey);
    },

    clear(): number {
      return clearRows();
    },

    queueReplayArtifact(objectKey: string, expiresAt: number): void {
      transact(tx => {
        const queuedAt = Math.max(now(), expiresAt - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS);
        const orphanAlreadyPresent = hasOrphan(tx, objectKey);
        writeOrphan(tx, objectKey, queuedAt);
        if (!orphanAlreadyPresent) recordOrphanInserted(objectKey, queuedAt);
      });
    },

    expireReplayArtifacts(prefix: string): number {
      const at = now();
      const predicate = and(
        // The literal replay prefix exceeds Durable Object SQLite's LIKE pattern limit.
        eq(sql<number>`instr(${workspaceArtifactOrphans.object_key}, ${prefix})`, 1),
        gt(workspaceArtifactOrphans.queued_at, at)
      );
      const rows = input.db
        .select({ objectKey: workspaceArtifactOrphans.object_key })
        .from(workspaceArtifactOrphans)
        .where(predicate)
        .all();
      if (rows.length === 0) return 0;
      input.db.update(workspaceArtifactOrphans).set({ queued_at: at }).where(predicate).run();
      // The earliest row may now be one of the expired receipts.
      earliestOrphanCache = null;
      return rows.length;
    },

    earliestOrphanAt(): number | null {
      const at = now();
      if (earliestOrphanCache !== null && cacheFresh(at, earliestOrphanCache.at)) {
        return earliestOrphanCache.queuedAt;
      }
      earliestOrphanCache = null;
      const row = input.db
        .select({ queuedAt: workspaceArtifactOrphans.queued_at })
        .from(workspaceArtifactOrphans)
        .orderBy(asc(workspaceArtifactOrphans.queued_at))
        .limit(1)
        .get();
      const queuedAt = row?.queuedAt ?? null;
      earliestOrphanCache = { queuedAt, at };
      return queuedAt;
    },

    claimOrphans(limit: number, at: number): string[] {
      const rows = input.db
        .select({
          objectKey: workspaceArtifactOrphans.object_key,
          queuedAt: workspaceArtifactOrphans.queued_at,
        })
        .from(workspaceArtifactOrphans)
        .orderBy(asc(workspaceArtifactOrphans.queued_at))
        .limit(limit)
        .all();
      const claimed: string[] = [];
      for (const row of rows) {
        const reservation = readReservation(row.objectKey);
        if (reservation !== null) {
          if (reservation.expiresAt > at) continue;
          deleteReservation(row.objectKey);
        } else if (row.queuedAt > at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS) {
          continue;
        }
        claimed.push(row.objectKey);
      }
      return claimed;
    },

    removeOrphans(objectKeys: readonly string[]): void {
      if (objectKeys.length === 0) return;
      for (const objectKey of objectKeys) deleteReservation(objectKey);
      const removed = input.db
        .delete(workspaceArtifactOrphans)
        .where(inArray(workspaceArtifactOrphans.object_key, [...objectKeys]))
        .returning({ objectKey: workspaceArtifactOrphans.object_key })
        .all();
      recordOrphansRemoved(removed.map(row => row.objectKey));
    },
  };
}

const WORKSPACE_ARTIFACT_ORPHAN_SWEEP_DELAY_MS = 60_000;
const WORKSPACE_ARTIFACT_ORPHAN_SWEEP_BATCH = 100;

/** The owners the workspace artifact flows ask. Each answer is read when it is used. */
export type ArtifactOwners = {
  artifacts: WorkspaceArtifactIndex;
  allocation: { read(): Promise<AllocationState> };
};

/** Whether an artifact request still speaks for the connected wrapper it names. */
function workspaceArtifactFence(
  sandboxId: string,
  state: AllocationState,
  identity: WorkspaceArtifactIdentity
): 'ok' | 'stale' | 'not_connected' {
  if (
    identity.sandboxId !== sandboxId ||
    state.allocationId !== identity.allocationId ||
    state.wrapperId !== identity.wrapperInstanceId
  ) {
    return 'stale';
  }
  if (state.kind === 'connected') return 'ok';
  // A socket close keeps the allocation and wrapper identity, so a reconnect
  // with the same identity is transient rather than a replacement.
  if (state.kind === 'disconnected') return 'not_connected';
  return 'stale';
}

/** When the orphan sweep is due; null without a bucket or with nothing queued. */
export function nextWorkspaceArtifactOrphanSweepAt(
  platform: Platform,
  owners: Pick<ArtifactOwners, 'artifacts'>
): number | null {
  if (platform.env().WORKSPACE_ARTIFACTS_BUCKET === undefined) return null;
  const earliest = owners.artifacts.earliestOrphanAt();
  if (earliest === null) return null;
  return Math.max(
    Date.now() + WORKSPACE_ARTIFACT_ORPHAN_SWEEP_DELAY_MS,
    earliest + WORKSPACE_ARTIFACT_RESERVATION_TTL_MS
  );
}

async function scheduleWorkspaceArtifactOrphanSweep(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  const sweepAt = nextWorkspaceArtifactOrphanSweepAt(platform, owners);
  if (sweepAt === null) return;
  // An upload must not push an earlier pending sweep alarm later.
  const existing = await storage.getAlarm();
  if (existing !== null && existing <= sweepAt) return;
  await platform.reschedule();
}

export function reserveArtifactUpload(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: ArtifactOwners,
  identity: unknown,
  input: WorkspaceArtifactReserveInput
): Promise<ReserveWorkspaceArtifactUploadResult> {
  return platform.enqueue(async () => {
    const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
    if (!parsed.success) return { status: 'stale' };
    const state = await owners.allocation.read();
    const fence = workspaceArtifactFence(platform.sandboxId, state, parsed.data);
    if (fence !== 'ok') return { status: fence };
    const result = owners.artifacts.reserve(input);
    if (result.status === 'ok')
      await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    return result;
  });
}

export function releaseArtifactReservation(
  platform: Platform,
  owners: ArtifactOwners,
  identity: unknown,
  objectKey: string
): Promise<void> {
  return platform.enqueue(async () => {
    const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
    if (!parsed.success) return;
    const state = await owners.allocation.read();
    if (workspaceArtifactFence(platform.sandboxId, state, parsed.data) !== 'ok') return;
    owners.artifacts.release(objectKey);
  });
}

export function commitArtifact(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: ArtifactOwners,
  identity: unknown,
  input: WorkspaceArtifactCommitInput
): Promise<CommitWorkspaceArtifactResult> {
  return platform.enqueue(async () => {
    const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
    if (!parsed.success) return { status: 'stale' };
    const state = await owners.allocation.read();
    const fence = workspaceArtifactFence(platform.sandboxId, state, parsed.data);
    if (fence !== 'ok') return { status: fence };
    const outcome = owners.artifacts.commitWithEffects(input);
    if (outcome.orphanSweepNeeded) {
      await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    }
    return outcome.result;
  });
}

export function deleteArtifact(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: ArtifactOwners,
  identity: unknown,
  input: WorkspaceArtifactDeleteInput
): Promise<DeleteWorkspaceArtifactResult> {
  return platform.enqueue(async () => {
    const parsed = workspaceArtifactIdentitySchema.safeParse(identity);
    if (!parsed.success) return { status: 'stale' };
    const state = await owners.allocation.read();
    const fence = workspaceArtifactFence(platform.sandboxId, state, parsed.data);
    if (fence !== 'ok') return { status: fence };
    const result = owners.artifacts.deleteForUser(input);
    if (result.status === 'deleted') {
      await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    }
    return result;
  });
}

export function deleteArtifactForUser(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: Pick<ArtifactOwners, 'artifacts'>,
  input: WorkspaceArtifactDeleteInput
): Promise<DeleteWorkspaceArtifactForUserResult> {
  return platform.enqueue(async () => {
    const result = owners.artifacts.deleteForUser(input);
    if (result.status === 'deleted') {
      await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    }
    return result;
  });
}

/** Queues a spilled exec replay receipt for the sweep once it expires, and returns its key. */
export function queueReplayArtifactExpiry(
  platform: Platform,
  storage: DurableObjectStorage,
  db: WorkspaceArtifactDatabase,
  owners: Pick<ArtifactOwners, 'artifacts'>,
  input: { worktreeId: string; rowId: string; claimToken: string; expiresAt: number }
): Promise<string> {
  return platform.enqueue(async () => {
    const workspace = requireLiveWorkspace(readWorkspaceSpec(db));
    if (
      !isSandboxV1Workspace(workspace) ||
      workspace.workspaceId !== input.worktreeId ||
      !z.uuid().safeParse(input.rowId).success ||
      !z.uuid().safeParse(input.claimToken).success ||
      !Number.isFinite(input.expiresAt)
    ) {
      throw new Error('Invalid sandbox replay artifact');
    }
    const key = `${V1_REPLAY_ARTIFACT_PREFIX}${input.worktreeId}/${input.rowId}/${input.claimToken}.json`;
    owners.artifacts.queueReplayArtifact(key, input.expiresAt);
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    return key;
  });
}

/**
 * Empties the artifact index and queues its objects for the sweep. For a deleted workspace it
 * also drops the process rows and lets the workspace's replay receipts expire now.
 */
export async function clearWorkspaceArtifactsForDeletion(
  platform: Platform,
  storage: DurableObjectStorage,
  db: WorkspaceArtifactDatabase,
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  const workspace = readWorkspaceSpec(db);
  let orphanSweepNeeded = false;
  if (workspace?.desiredState === 'deleted') {
    deleteSandboxProcesses(db);
    if (isSandboxV1Workspace(workspace)) {
      orphanSweepNeeded =
        owners.artifacts.expireReplayArtifacts(
          `${V1_REPLAY_ARTIFACT_PREFIX}${workspace.workspaceId}/`
        ) > 0;
    }
  }
  if (owners.artifacts.clear() > 0) orphanSweepNeeded = true;
  if (orphanSweepNeeded) {
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
  }
}

/** Deletes one batch of due orphans from the bucket; a failed delete leaves them for a later sweep. */
export async function sweepWorkspaceArtifactOrphans(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  const bucket = platform.env().WORKSPACE_ARTIFACTS_BUCKET;
  if (bucket === undefined) return;
  const keys = await platform.enqueue(async () =>
    owners.artifacts.claimOrphans(WORKSPACE_ARTIFACT_ORPHAN_SWEEP_BATCH, Date.now())
  );
  if (keys.length === 0) return;
  try {
    await bucket.delete(keys);
  } catch {
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    return;
  }
  await platform.enqueue(async () => owners.artifacts.removeOrphans(keys));
  await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
}
