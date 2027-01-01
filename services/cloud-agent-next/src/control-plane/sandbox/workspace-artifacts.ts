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
import type { Platform, WorkspaceArtifactOrphanSnapshot } from './platform.js';
import { deleteSandboxProcesses } from './sandbox-processes.js';
import { workspaceArtifactOrphans, workspaceArtifacts } from './sqlite-schema.js';
import { isSandboxV1Workspace, readWorkspaceSpec, requireLiveWorkspace } from './workspace-spec.js';
import { shouldReplaceAlarm } from '@kilocode/worker-utils';

const WORKSPACE_ARTIFACT_REVISION_KEY = 'workspace_artifacts_revision';
const WORKSPACE_ARTIFACT_TOTALS_KEY = 'workspace_artifacts_totals';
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

type ArtifactTotals = { count: number; bytes: number };

function parseArtifactTotals(value: unknown): ArtifactTotals | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const countValue = record.count;
  const bytesValue = record.bytes;
  if (
    typeof countValue !== 'number' ||
    !Number.isSafeInteger(countValue) ||
    countValue < 0 ||
    typeof bytesValue !== 'number' ||
    !Number.isSafeInteger(bytesValue) ||
    bytesValue < 0
  ) {
    return null;
  }
  return { count: countValue, bytes: bytesValue };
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
  let orphanVersion = 0;

  function orphanMutated(): void {
    orphanVersion += 1;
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
    orphanMutated();
  }

  function zeroOrphanCharge(tx: WorkspaceArtifactTransaction, objectKey: string): void {
    tx.update(workspaceArtifactOrphans)
      .set({ size_bytes: 0 })
      .where(eq(workspaceArtifactOrphans.object_key, objectKey))
      .run();
    orphanMutated();
  }

  function deleteOrphanRow(tx: WorkspaceArtifactTransaction, objectKey: string): void {
    tx.delete(workspaceArtifactOrphans)
      .where(eq(workspaceArtifactOrphans.object_key, objectKey))
      .run();
    orphanMutated();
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
    zeroOrphanCharge(tx, objectKey);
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

  function storedTotals(): ArtifactTotals | null {
    return parseArtifactTotals(input.storage.kv.get<unknown>(WORKSPACE_ARTIFACT_TOTALS_KEY));
  }

  function writeTotals(totals: ArtifactTotals): void {
    input.storage.kv.put(WORKSPACE_ARTIFACT_TOTALS_KEY, {
      count: totals.count,
      bytes: totals.bytes,
    } satisfies ArtifactTotals);
  }

  function aggregateTotals(tx: WorkspaceArtifactTransaction): ArtifactTotals {
    const row = tx
      .select({
        count: count(),
        bytes: sql<number>`coalesce(sum(${workspaceArtifacts.size_bytes}), 0)`,
      })
      .from(workspaceArtifacts)
      .get();
    return { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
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
    const ledger: { next: ArtifactTotals | null } = { next: null };
    const countRows = input.db.transaction(tx => {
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
      ledger.next = { count: 0, bytes: 0 };
      if (rows.length === 0) return 0;
      const at = now();
      for (const row of rows) writeOrphan(tx, row.objectKey, at, row.sizeBytes);
      tx.delete(workspaceArtifacts).run();
      bumpRevision();
      return rows.length;
    });
    if (ledger.next !== null) writeTotals(ledger.next);
    return countRows;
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
      let prefetchedExistingSize: number | null | undefined;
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
        prefetchedExistingSize = existing?.sizeBytes ?? null;
      }
      const at = now();
      const ledger: { next: ArtifactTotals | null } = { next: null };
      const result = input.db.transaction((tx): ReserveWorkspaceArtifactUploadResult => {
        const existing =
          prefetchedExistingSize === undefined
            ? tx
                .select({ sizeBytes: workspaceArtifacts.size_bytes })
                .from(workspaceArtifacts)
                .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
                .get()
            : prefetchedExistingSize === null
              ? undefined
              : { sizeBytes: prefetchedExistingSize };
        const previousSizeBytes = existing?.sizeBytes ?? null;
        const stored = storedTotals();
        const current = stored ?? aggregateTotals(tx);
        if (stored === null) ledger.next = current;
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
      if (ledger.next !== null) writeTotals(ledger.next);
      return result;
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
      const ledger: { next: ArtifactTotals | null } = { next: null };
      const result = input.db.transaction((tx): CommitWorkspaceArtifactResult => {
        const existing = tx
          .select()
          .from(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, relativePath))
          .get();
        let orphanPresent: boolean | null = null;
        const orphanExists = (): boolean => (orphanPresent ??= hasOrphan(tx, objectKey));
        if (
          existing?.object_key === objectKey &&
          existing.content_hash === contentHash &&
          !orphanExists()
        ) {
          deleteReservation(objectKey);
          deleteOrphanRow(tx, objectKey);
          return { status: 'unchanged', revision: revision() };
        }
        const reservation = readReservation(objectKey);
        if (reservation === null || reservation.sandboxId !== input.sandboxId || !orphanExists()) {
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
            deleteOrphanRow(tx, objectKey);
          } else {
            // The route deletes the redundant uploaded object; stop charging its bytes while
            // keeping the orphan row as the sweep fallback.
            zeroOrphanCharge(tx, objectKey);
          }
          return { status: 'unchanged', revision: revision() };
        }
        const previousSizeBytes = existing?.size_bytes ?? null;
        const stored = storedTotals();
        const current = stored ?? aggregateTotals(tx);
        if (stored === null) ledger.next = current;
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
        deleteOrphanRow(tx, objectKey);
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
        ledger.next = {
          count: current.count + (existing === undefined ? 1 : 0),
          bytes: Math.max(0, current.bytes - (existing?.size_bytes ?? 0) + sizeBytes),
        };
        return { status: 'committed', revision: bumpRevision() };
      });
      if (ledger.next !== null) writeTotals(ledger.next);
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
      const ledger: { next: ArtifactTotals | null } = { next: null };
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
        const stored = storedTotals();
        const current = stored ?? aggregateTotals(tx);
        writeOrphan(tx, existing.object_key, at, existing.size_bytes);
        tx.delete(workspaceArtifacts)
          .where(eq(workspaceArtifacts.relative_path, parsed.data.relativePath))
          .run();
        ledger.next = {
          count: Math.max(0, current.count - 1),
          bytes: Math.max(0, current.bytes - existing.size_bytes),
        };
        return { status: 'deleted', revision: bumpRevision() };
      });
      if (ledger.next !== null) writeTotals(ledger.next);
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
      orphanMutated();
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

    captureOrphanSnapshot(): WorkspaceArtifactOrphanSnapshot {
      const row = input.db
        .select({ queuedAt: workspaceArtifactOrphans.queued_at })
        .from(workspaceArtifactOrphans)
        .orderBy(asc(workspaceArtifactOrphans.queued_at))
        .limit(1)
        .get();
      return {
        earliestAt: row?.queuedAt ?? null,
        version: orphanVersion,
        consumed: false,
      };
    },

    orphanSnapshotCurrent(snapshot: WorkspaceArtifactOrphanSnapshot): boolean {
      return !snapshot.consumed && snapshot.version === orphanVersion;
    },

    consumeOrphanSnapshot(snapshot?: WorkspaceArtifactOrphanSnapshot): number | null {
      if (snapshot !== undefined && !snapshot.consumed && snapshot.version === orphanVersion) {
        snapshot.consumed = true;
        return snapshot.earliestAt;
      }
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
      const claimed: string[] = [];
      for (const row of rows) {
        const reservation = readReservation(row.objectKey);
        if (reservation !== null) {
          if (reservation.expiresAt > at) continue;
          deleteReservation(row.objectKey);
        }
        claimed.push(row.objectKey);
      }
      return claimed;
    },

    removeOrphans(objectKeys: readonly string[]): void {
      if (objectKeys.length === 0) return;
      for (const objectKey of objectKeys) deleteReservation(objectKey);
      input.db
        .delete(workspaceArtifactOrphans)
        .where(inArray(workspaceArtifactOrphans.object_key, [...objectKeys]))
        .run();
      orphanMutated();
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

function orphanSweepAtFor(platform: Platform, earliest: number | null): number | null {
  if (platform.env().WORKSPACE_ARTIFACTS_BUCKET === undefined) return null;
  if (earliest === null) return null;
  return Math.max(
    Date.now() + WORKSPACE_ARTIFACT_ORPHAN_SWEEP_DELAY_MS,
    earliest + WORKSPACE_ARTIFACT_RESERVATION_TTL_MS
  );
}

/** When the orphan sweep is due; null without a bucket or with nothing queued. */
export function nextWorkspaceArtifactOrphanSweepAt(
  platform: Platform,
  owners: Pick<ArtifactOwners, 'artifacts'>,
  prefetched?: WorkspaceArtifactOrphanSnapshot
): number | null {
  if (platform.env().WORKSPACE_ARTIFACTS_BUCKET === undefined) return null;
  const earliest =
    prefetched === undefined
      ? owners.artifacts.earliestOrphanAt()
      : owners.artifacts.consumeOrphanSnapshot(prefetched);
  return orphanSweepAtFor(platform, earliest);
}

async function scheduleWorkspaceArtifactOrphanSweep(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: Pick<ArtifactOwners, 'artifacts'>
): Promise<void> {
  if (platform.env().WORKSPACE_ARTIFACTS_BUCKET === undefined) return;
  let snapshot = owners.artifacts.captureOrphanSnapshot();
  let sweepAt = orphanSweepAtFor(platform, snapshot.earliestAt);
  if (sweepAt === null) return;
  // An upload must not push an earlier pending sweep alarm later.
  const existing = await storage.getAlarm();
  // An orphan mutation during the alarm read invalidates this reading; refresh it before
  // deciding whether to reschedule so a newly earlier orphan is not delayed.
  if (!owners.artifacts.orphanSnapshotCurrent(snapshot)) {
    snapshot = owners.artifacts.captureOrphanSnapshot();
    sweepAt = orphanSweepAtFor(platform, snapshot.earliestAt);
    if (sweepAt === null) return;
  }
  if (!shouldReplaceAlarm(existing, sweepAt)) return;
  await platform.reschedule(undefined, snapshot);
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
    const result = owners.artifacts.commit(input);
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
    return result;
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
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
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
    await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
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
  if (workspace?.desiredState === 'deleted') {
    deleteSandboxProcesses(db);
    if (isSandboxV1Workspace(workspace)) {
      owners.artifacts.expireReplayArtifacts(
        `${V1_REPLAY_ARTIFACT_PREFIX}${workspace.workspaceId}/`
      );
    }
  }
  owners.artifacts.clear();
  await scheduleWorkspaceArtifactOrphanSweep(platform, storage, owners);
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
