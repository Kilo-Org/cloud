import { and, asc, count, eq, gt, gte, inArray, lt, lte, notInArray, sql } from 'drizzle-orm';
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
const WORKSPACE_ARTIFACT_TOTALS_KEY = 'workspace_artifact_totals';
const WORKSPACE_ARTIFACT_TOTALS_TTL_MS = 60_000;
const WORKSPACE_ARTIFACT_TOTALS_VERSION = 1;
const WORKSPACE_ARTIFACT_RESERVATION_PREFIX = 'workspace_artifact_reservation:';
/** The object-key prefix of a spilled exec replay receipt; the v1 idempotency layer owns it. */
const V1_REPLAY_ARTIFACT_PREFIX = 'v1-idempotency/';
/** The first key past the replay prefix in binary order; splits non-replay keys into two ranges. */
const V1_REPLAY_ARTIFACT_PREFIX_END = 'v1-idempotency0';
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

/** The exclusive upper bound of an ASCII prefix range, or null when the range needs instr(). */
function asciiPrefixUpperBound(prefix: string): string | null {
  if (prefix.length === 0) return null;
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0x7f) return null;
  return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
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

  function writeOrphan(
    tx: WorkspaceArtifactTransaction,
    objectKey: string,
    at: number,
    sizeBytes: number
  ): void {
    tx.insert(workspaceArtifactOrphans)
      .values({ object_key: objectKey, size_bytes: sizeBytes, queued_at: at })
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
  function activeReservations(at: number): { count: number; bytes: number; keys: Set<string> } {
    let active = 0;
    let bytes = 0;
    const keys = new Set<string>();
    for (const [key, value] of input.storage.kv.list<unknown>({
      prefix: WORKSPACE_ARTIFACT_RESERVATION_PREFIX,
    })) {
      const parsed = workspaceArtifactReservationSchema.safeParse(value);
      if (!parsed.success || parsed.data.expiresAt <= at) continue;
      active += 1;
      bytes += parsed.data.sizeBytes ?? WORKSPACE_ARTIFACT_MAX_FILE_BYTES;
      keys.add(key.slice(WORKSPACE_ARTIFACT_RESERVATION_PREFIX.length));
    }
    return { count: active, bytes, keys };
  }

  function deleteReservation(objectKey: string): void {
    input.storage.kv.delete(workspaceArtifactReservationKey(objectKey));
  }

  /**
   * Drops the in-flight slot and stops charging a rejected upload's bytes. The orphan row
   * stays so the sweep still deletes the object if the route's delete did not land.
   */
  function rejectUpload(tx: WorkspaceArtifactTransaction, objectKey: string): void {
    deleteReservation(objectKey);
    tx.update(workspaceArtifactOrphans)
      .set({ size_bytes: 0 })
      .where(eq(workspaceArtifactOrphans.object_key, objectKey))
      .run();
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

  type ArtifactTotals = { count: number; bytes: number };

  function readCachedTotals(at: number): ArtifactTotals | null {
    const value = input.storage.kv.get<unknown>(WORKSPACE_ARTIFACT_TOTALS_KEY);
    if (value === null || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (
      record.version !== WORKSPACE_ARTIFACT_TOTALS_VERSION ||
      !Number.isSafeInteger(record.count) ||
      (record.count as number) < 0 ||
      !Number.isSafeInteger(record.bytes) ||
      (record.bytes as number) < 0 ||
      !Number.isSafeInteger(record.expiresAt) ||
      (record.expiresAt as number) <= at
    ) {
      return null;
    }
    return { count: record.count as number, bytes: record.bytes as number };
  }

  function writeCachedTotals(next: ArtifactTotals, at: number): void {
    input.storage.kv.put(WORKSPACE_ARTIFACT_TOTALS_KEY, {
      version: WORKSPACE_ARTIFACT_TOTALS_VERSION,
      count: next.count,
      bytes: next.bytes,
      expiresAt: at + WORKSPACE_ARTIFACT_TOTALS_TTL_MS,
    });
  }

  function adjustCachedTotals(delta: ArtifactTotals, at: number): void {
    const cached = readCachedTotals(at);
    if (cached === null) {
      input.storage.kv.delete(WORKSPACE_ARTIFACT_TOTALS_KEY);
      return;
    }
    writeCachedTotals({ count: cached.count + delta.count, bytes: cached.bytes + delta.bytes }, at);
  }

  function totals(tx: WorkspaceArtifactTransaction): ArtifactTotals {
    const at = now();
    const cached = readCachedTotals(at);
    if (cached !== null) return cached;
    const row = tx
      .select({
        count: count(),
        bytes: sql<number>`coalesce(sum(${workspaceArtifacts.size_bytes}), 0)`,
      })
      .from(workspaceArtifacts)
      .get();
    const reconstructed = { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
    writeCachedTotals(reconstructed, at);
    return reconstructed;
  }

  function withinQuota(
    current: ArtifactTotals,
    sizeBytes: number,
    previousSizeBytes: number | null,
    pendingBytes = 0
  ): boolean {
    if (previousSizeBytes !== null && sizeBytes <= previousSizeBytes && pendingBytes === 0)
      return true;
    if (previousSizeBytes === null && current.count + 1 > WORKSPACE_ARTIFACT_MAX_FILES)
      return false;
    // A replacement's old object stays in R2 as a queued orphan until swept, so charge the
    // full new object size against committed bytes plus pending orphan/active bytes.
    return current.bytes + pendingBytes + sizeBytes <= WORKSPACE_ARTIFACT_MAX_TOTAL_BYTES;
  }

  function queuedOrphanSummary(
    tx: WorkspaceArtifactTransaction,
    options: {
      excludeFromBytesKey?: string;
      excludeFromBytesKeys?: ReadonlySet<string>;
    } = {}
  ): ArtifactTotals {
    // Spilled exec replay receipts share the orphan table but are not uploaded artifacts, so
    // they must not consume the file or byte budget. The replay prefix is excluded by two
    // disjoint primary-key ranges so SQLite searches the key B-tree instead of scanning.
    const excluded: string[] = [];
    if (options.excludeFromBytesKey !== undefined) {
      excluded.push(options.excludeFromBytesKey);
    }
    if (options.excludeFromBytesKeys !== undefined && options.excludeFromBytesKeys.size > 0) {
      excluded.push(...options.excludeFromBytesKeys);
    }
    // Active reservations still occupy a file slot (counted) but their bytes are charged from
    // the reservation itself instead of the orphan row.
    const bytes =
      excluded.length > 0
        ? sql<number>`coalesce(sum(case when ${notInArray(workspaceArtifactOrphans.object_key, excluded)} then ${workspaceArtifactOrphans.size_bytes} else 0 end), 0)`
        : sql<number>`coalesce(sum(${workspaceArtifactOrphans.size_bytes}), 0)`;
    const row = tx
      .select({ count: count(), bytes })
      .from(workspaceArtifactOrphans)
      .where(
        sql`(${workspaceArtifactOrphans.object_key} < ${V1_REPLAY_ARTIFACT_PREFIX} or ${workspaceArtifactOrphans.object_key} >= ${V1_REPLAY_ARTIFACT_PREFIX_END})`
      )
      .get();
    return { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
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
    return input.db.transaction(tx => {
      const queued = tx
        .select({ objectKey: workspaceArtifactOrphans.object_key })
        .from(workspaceArtifactOrphans)
        .all();
      for (const row of queued) deleteReservation(row.objectKey);
      const rows = tx
        .select({
          objectKey: workspaceArtifacts.object_key,
          sizeBytes: workspaceArtifacts.size_bytes,
        })
        .from(workspaceArtifacts)
        .all();
      if (rows.length === 0) return 0;
      const at = now();
      for (const row of rows) writeOrphan(tx, row.objectKey, at, row.sizeBytes);
      tx.delete(workspaceArtifacts).run();
      writeCachedTotals({ count: 0, bytes: 0 }, at);
      bumpRevision();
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
      return input.db.transaction(tx => {
        const existing = tx
          .select({ sizeBytes: workspaceArtifacts.size_bytes })
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .get();
        const previousSizeBytes = existing?.sizeBytes ?? null;
        const current = totals(tx);
        // Committed artifacts alone can already reject this upload; answer before listing
        // KV reservations or scanning queued orphans.
        if (!withinQuota(current, parsed.data.sizeBytes, previousSizeBytes)) {
          return { status: 'quota_exceeded' };
        }
        const active = activeReservations(at);
        const queued = queuedOrphanSummary(tx, { excludeFromBytesKeys: active.keys });
        if (!withinReservationQuota(current, queued.count, existing !== undefined)) {
          return { status: 'quota_exceeded' };
        }
        // In-flight uploads and queued orphans already occupy bucket storage, so they count
        // against the byte quota. Exceeding it with either is transient: the caller retries
        // later, once the uploads settle or the sweep reclaims the orphans.
        if (
          active.count >= WORKSPACE_ARTIFACT_MAX_ACTIVE_RESERVATIONS ||
          !withinQuota(
            current,
            parsed.data.sizeBytes,
            previousSizeBytes,
            queued.bytes + active.bytes
          )
        ) {
          return { status: 'busy' };
        }
        const objectKey = workspaceArtifactObjectKey(input.sandboxId, crypto.randomUUID());
        writeOrphan(tx, objectKey, at, parsed.data.sizeBytes);
        writeReservation(objectKey, at, parsed.data.sizeBytes);
        return { status: 'ok', objectKey };
      });
    },

    commit(commitInput: WorkspaceArtifactCommitInput): CommitWorkspaceArtifactResult {
      const parsed = workspaceArtifactCommitInputSchema.safeParse(commitInput);
      if (!parsed.success) {
        return validateWorkspaceArtifactPath(commitInput.relativePath).ok
          ? { status: 'quota_exceeded' }
          : { status: 'invalid_path' };
      }
      const { relativePath, objectKey, contentHash, sizeBytes, contentType } = parsed.data;
      if (!objectKey.startsWith(`${input.sandboxId}/`)) return { status: 'invalid_path' };
      const at = now();
      const result = input.db.transaction((tx): CommitWorkspaceArtifactResult => {
        const existing = tx
          .select()
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, relativePath))
          .get();
        if (
          existing?.object_key === objectKey &&
          existing.content_hash === contentHash &&
          !hasOrphan(tx, objectKey)
        ) {
          deleteReservation(objectKey);
          tx.delete(workspaceArtifactOrphans)
            .where(eq(workspaceArtifactOrphans.object_key, objectKey))
            .run();
          return { status: 'unchanged', revision: revision() };
        }
        const reservation = readReservation(objectKey);
        if (
          reservation === null ||
          reservation.sandboxId !== input.sandboxId ||
          !hasOrphan(tx, objectKey)
        ) {
          if (reservation !== null) deleteReservation(objectKey);
          return { status: 'reservation_missing' };
        }
        if (reservation.expiresAt <= at) {
          // Leave the reservation for the alarm to claim and delete; deleting
          // it here would hide the expired object until the orphan grace.
          return { status: 'reservation_expired' };
        }
        if (existing?.content_hash === contentHash) {
          deleteReservation(objectKey);
          if (existing.object_key === objectKey) {
            tx.delete(workspaceArtifactOrphans)
              .where(eq(workspaceArtifactOrphans.object_key, objectKey))
              .run();
          } else {
            // The route deletes the redundant uploaded object; stop charging its bytes while
            // keeping the orphan row as the sweep fallback.
            tx.update(workspaceArtifactOrphans)
              .set({ size_bytes: 0 })
              .where(eq(workspaceArtifactOrphans.object_key, objectKey))
              .run();
          }
          return { status: 'unchanged', revision: revision() };
        }
        const previousSizeBytes = existing?.size_bytes ?? null;
        const current = totals(tx);
        if (!withinQuota(current, sizeBytes, previousSizeBytes)) {
          rejectUpload(tx, objectKey);
          return { status: 'quota_exceeded' };
        }
        const otherOrphanBytes = queuedOrphanSummary(tx, { excludeFromBytesKey: objectKey }).bytes;
        if (!withinQuota(current, sizeBytes, previousSizeBytes, otherOrphanBytes)) {
          rejectUpload(tx, objectKey);
          return { status: 'busy' };
        }
        if (existing !== undefined && existing.object_key !== objectKey) {
          writeOrphan(tx, existing.object_key, at, existing.size_bytes);
        }
        deleteReservation(objectKey);
        tx.delete(workspaceArtifactOrphans)
          .where(eq(workspaceArtifactOrphans.object_key, objectKey))
          .run();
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
        writeCachedTotals(
          {
            count: current.count + (existing === undefined ? 1 : 0),
            bytes: current.bytes - (existing?.size_bytes ?? 0) + sizeBytes,
          },
          at
        );
        return { status: 'committed', revision: bumpRevision() };
      });
      if (result.status === 'committed') input.onChanged?.(result.revision);
      return result;
    },

    deleteForUser(deleteInput: {
      relativePath: string;
      expectedHash: string;
    }): DeleteWorkspaceArtifactForUserResult {
      const parsed = workspaceArtifactDeleteInputSchema.safeParse(deleteInput);
      if (!parsed.success) return { status: 'absent', revision: revision() };
      const at = now();
      const result = input.db.transaction((tx): DeleteWorkspaceArtifactForUserResult => {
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
        writeOrphan(tx, existing.object_key, at, existing.size_bytes);
        tx.delete(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .run();
        adjustCachedTotals({ count: -1, bytes: -existing.size_bytes }, at);
        return { status: 'deleted', revision: bumpRevision() };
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
      input.db.transaction(tx => {
        writeOrphan(
          tx,
          objectKey,
          Math.max(now(), expiresAt - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS),
          0
        );
      });
    },

    expireReplayArtifacts(prefix: string): void {
      const at = now();
      const upperBound = asciiPrefixUpperBound(prefix);
      // The literal replay prefix exceeds Durable Object SQLite's LIKE pattern limit. ASCII
      // prefixes use two primary-key range bounds so SQLite searches the key B-tree.
      const matches =
        upperBound === null
          ? eq(sql<number>`instr(${workspaceArtifactOrphans.object_key}, ${prefix})`, 1)
          : and(
              gte(workspaceArtifactOrphans.object_key, prefix),
              lt(workspaceArtifactOrphans.object_key, upperBound)
            );
      input.db
        .update(workspaceArtifactOrphans)
        .set({ queued_at: at })
        .where(and(matches, gt(workspaceArtifactOrphans.queued_at, at)))
        .run();
    },

    earliestOrphanAt(): number | null {
      const row = input.db
        .select({ queuedAt: workspaceArtifactOrphans.queued_at })
        .from(workspaceArtifactOrphans)
        .orderBy(asc(workspaceArtifactOrphans.queued_at))
        .limit(1)
        .get();
      return row?.queuedAt ?? null;
    },

    claimOrphans(limit: number, at: number): string[] {
      const rows = input.db
        .select({ objectKey: workspaceArtifactOrphans.object_key })
        .from(workspaceArtifactOrphans)
        .where(lte(workspaceArtifactOrphans.queued_at, at - WORKSPACE_ARTIFACT_RESERVATION_TTL_MS))
        .orderBy(asc(workspaceArtifactOrphans.queued_at))
        .limit(limit)
        .all();
      if (rows.length === 0) return [];
      const selected = new Set(rows.map(row => row.objectKey));
      const protectedKeys = new Set<string>();
      const reservationsToDelete: string[] = [];
      for (const [key, value] of input.storage.kv.list<unknown>({
        prefix: WORKSPACE_ARTIFACT_RESERVATION_PREFIX,
      })) {
        const objectKey = key.slice(WORKSPACE_ARTIFACT_RESERVATION_PREFIX.length);
        if (!selected.has(objectKey)) continue;
        const parsed = workspaceArtifactReservationSchema.safeParse(value);
        if (parsed.success && parsed.data.expiresAt > at) {
          protectedKeys.add(objectKey);
          continue;
        }
        reservationsToDelete.push(key);
      }
      for (const key of reservationsToDelete) input.storage.kv.delete(key);
      return rows.filter(row => !protectedKeys.has(row.objectKey)).map(row => row.objectKey);
    },

    removeOrphans(objectKeys: readonly string[]): void {
      if (objectKeys.length === 0) return;
      input.db
        .delete(workspaceArtifactOrphans)
        .where(inArray(workspaceArtifactOrphans.object_key, [...objectKeys]))
        .run();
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
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  const sweepAt = nextWorkspaceArtifactOrphanSweepAt(platform, owners);
  if (sweepAt === null) return;
  // armBy recomputes nothing and keeps an earlier or due alarm while recording the sweep.
  await platform.armBy(sweepAt);
}

export function reserveArtifactUpload(
  platform: Platform,
  _storage: DurableObjectStorage,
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
    if (result.status === 'ok') await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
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
  _storage: DurableObjectStorage,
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
    const result = owners.artifacts.commit(input);
    await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
    return result;
  });
}

export function deleteArtifact(
  platform: Platform,
  _storage: DurableObjectStorage,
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
    await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
    return result;
  });
}

export function deleteArtifactForUser(
  platform: Platform,
  _storage: DurableObjectStorage,
  owners: Pick<ArtifactOwners, 'artifacts'>,
  input: WorkspaceArtifactDeleteInput
): Promise<DeleteWorkspaceArtifactForUserResult> {
  return platform.enqueue(async () => {
    const result = owners.artifacts.deleteForUser(input);
    await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
    return result;
  });
}

/** Queues a spilled exec replay receipt for the sweep once it expires, and returns its key. */
export function queueReplayArtifactExpiry(
  platform: Platform,
  _storage: DurableObjectStorage,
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
    await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
    return key;
  });
}

/**
 * Empties the artifact index and queues its objects for the sweep. For a deleted workspace it
 * also drops the process rows and lets the workspace's replay receipts expire now.
 */
export async function clearWorkspaceArtifactsForDeletion(
  platform: Platform,
  _storage: DurableObjectStorage,
  db: WorkspaceArtifactDatabase,
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  const workspace = readWorkspaceSpec(db);
  if (workspace?.desiredState === 'deleted') {
    deleteSandboxProcesses(db);
    if (isSandboxV1Workspace(workspace)) {
      owners.artifacts.expireReplayArtifacts(
        `${V1_REPLAY_ARTIFACT_PREFIX}${workspace.workspaceId}/`
      );
    }
  }
  owners.artifacts.clear();
  await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
}

/** Deletes one batch of due orphans from the bucket; a failed delete leaves them for a later sweep. */
export async function sweepWorkspaceArtifactOrphans(
  platform: Platform,
  _storage: DurableObjectStorage,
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
    await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
    return;
  }
  await platform.enqueue(async () => owners.artifacts.removeOrphans(keys));
  await scheduleWorkspaceArtifactOrphanSweep(platform, owners);
}
