/* eslint-disable max-lines -- the engine owns the single-flight gate, the converging crawl, the byte budget, and the publication fence as one cohesive run */
import { type Directory, File } from 'expo-file-system';
import { z } from 'zod';

import {
  type ArtifactCrawlDeps,
  type ArtifactMaterializeResult,
  buildSessionArtifacts,
  type CrawledArtifact,
  extractSessionArtifacts,
  fetchSessionMessagesPage,
  listSessionPage,
  materializeArtifact,
  type MaterializedArtifact,
  MAX_ARTIFACT_BYTES,
  MIRROR_SESSION_LIMIT,
  type MirrorMessagePage,
  type MirrorSessionRow,
  presignArtifactDownloads,
} from '@/lib/artifacts/artifact-crawl';
import {
  applyArtifactSnapshot,
  type ApplyArtifactSnapshotOptions,
  type ArtifactMirrorSnapshot,
  isMirrorEntryName,
  isSafeMirrorPathSegment,
  mirrorSessionDir,
  readArtifactMirrorSnapshot,
} from '@/lib/artifacts/artifact-mirror';
import {
  ARTIFACT_MIRROR_MANIFEST_VERSION,
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
  hasSameArtifactMirrorContent,
  selectSessionsWithinBudget,
  serializeArtifactMirrorManifest,
} from '@/lib/artifacts/artifact-mirror-manifest';
import { notifyArtifactsChanged } from '@/lib/artifacts/artifact-provider-native';
import {
  clearMirrorVerifications,
  currentMirrorVerificationGeneration,
  forgetMirrorVerifications,
  hasFreshMirrorVerification,
  mirrorResolverIdentity,
  type MirrorVerificationContext,
  mirrorVerificationKey,
  mirrorVerificationSessionPrefix,
  rememberMirrorVerification,
} from '@/lib/artifacts/artifact-mirror-verification';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { readCachedUserId, readCacheScope } from '@/lib/persist/read-cache';
import { queryClient } from '@/lib/query-client';

export { MIRROR_SESSION_LIMIT };

/**
 * The engine that keeps the artifact mirror in step with the signed-in user's
 * cloud-agent sessions.
 *
 * One run is bounded on every axis so it can be called from a foreground
 * refresh without a progress UI:
 *
 * - one sessions list page ({@link MIRROR_SESSION_LIMIT} newest sessions) is
 *   the whole known session set, so a session missing from it is pruned;
 * - at most {@link MAX_SESSIONS_PER_RUN} not-fully-crawled sessions advance,
 *   one stored message page each, from the cursor persisted with the run
 *   state, so a long session converges over several runs. The slots go to the
 *   sessions that waited longest, so a session that keeps changing cannot
 *   hold one while the sessions behind it starve;
 * - an artifact that can never arrive (a missing object, an over-cap size) is
 *   recorded so the crawl moves past it, and a temporary failure is counted up
 *   to {@link MAX_ARTIFACT_ATTEMPTS} before it is written off the same way;
 * - the applied snapshot is capped at {@link MIRROR_BYTE_BUDGET}; the oldest
 *   session files over budget are dropped while their folder stays.
 *
 * Runs are single-flight and gated on the persisted `lastRunAt`
 * ({@link MIRROR_SYNC_MIN_INTERVAL_MS}) unless `force` is set. Every write is
 * fenced on the auth epoch captured at entry, so a run that resolves after
 * sign-out cannot repopulate what teardown just cleared. A run that fails
 * records its attempt time too, with the pre-run crawl state, so a failing
 * condition is retried on the same interval instead of on every trigger.
 */

/** Shortest gap between two runs unless a caller forces one. */
export const MIRROR_SYNC_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** Sessions advanced (one message page each) in a single run. */
export const MAX_SESSIONS_PER_RUN = 3;

/** Temporary failures one artifact gets before it is written off for this session revision. */
export const MAX_ARTIFACT_ATTEMPTS = 3;

/**
 * Total materialized bytes the mirror keeps; oldest session files go first. One
 * run also downloads at most this much, so a page of stored history cannot fill
 * the device before the eviction runs.
 */
export const MIRROR_BYTE_BUDGET = 250 * 1024 * 1024;

/** Artifacts one run fetches at most; the rest of a page waits for the next run. */
export const MAX_ARTIFACTS_PER_RUN = 200;

/** Artifact downloads one message page keeps in flight at once. */
export const MAX_CONCURRENT_ARTIFACT_DOWNLOADS = 4;

// The persisted run state, validated at the KV boundary: the store is
// encrypted but still untrusted storage after a restore, so a malformed row
// reads as "no state" instead of throwing into the run. The artifact `url` is
// deliberately not part of the row: it can be a `data:` URL holding the whole
// payload, and nothing ever reads it back (`known` keys on `id`, the manifest on
// `id`/`filename`/`mime`/`size`).
const materializedArtifactSchema = z.object({
  filename: z.string().optional(),
  id: z.string(),
  mime: z.string(),
  size: z.number(),
});

/**
 * Why an artifact never produced bytes. Two of these are facts about the
 * artifact that no later run can change (an over-cap size, a missing object);
 * the third is the temporary-failure budget running out, which is a fact about
 * this session revision only.
 */
const terminalCauseSchema = z.enum(['attempts-exhausted', 'missing', 'too-large']);

/** Causes that survive the session starting a new revision. */
const PERMANENT_TERMINAL_CAUSES = {
  'attempts-exhausted': false,
  missing: true,
  'too-large': true,
} satisfies Record<TerminalCause, boolean>;

const sessionStateSchema = z.object({
  cursor: z.string().nullable(),
  done: z.boolean(),
  /** Artifacts already materialized into the mirror, in discovery order. */
  files: z.array(materializedArtifactSchema),
  /**
   * Ids the crawl will not attempt again in this session revision, mapped to
   * why. Skipping them is what lets the cursor move past a page whose artifact
   * can never arrive.
   */
  terminal: z.record(z.string(), terminalCauseSchema).default({}),
  /** Temporary failures counted against {@link MAX_ARTIFACT_ATTEMPTS}. */
  attempts: z.record(z.string(), z.number().int().positive()).default({}),
  /** `updatedAt` of the session row this crawl state was built from. */
  updatedAt: z.string(),
  /**
   * When this session last got one of {@link MAX_SESSIONS_PER_RUN}'s slots.
   */
  lastAdvancedAt: z.number().nullable().default(null),
});

const syncMetaSchema = z.object({
  lastRunAt: z.number().nullable(),
});

const syncStateSchema = z.object({
  lastRunAt: z.number().nullable(),
  sessions: z.record(z.string(), sessionStateSchema),
});

type MirrorSyncSessionState = z.infer<typeof sessionStateSchema>;
type MirrorSyncMeta = z.infer<typeof syncMetaSchema>;
type MirrorSyncState = z.infer<typeof syncStateSchema>;
type TerminalCause = z.infer<typeof terminalCauseSchema>;

/**
 * The tRPC, filesystem, storage, and native work one run performs. Every
 * member has a production default; a caller overrides only what a test drives.
 */
export type ArtifactMirrorSyncDeps = Partial<ArtifactCrawlDeps> & {
  /**
   * Applies the reconciled snapshot; the mirror's own best-effort writer. Its
   * result is the tree-repair report: whether the applied snapshot created or
   * pruned an entry, which is a change the index bytes cannot show.
   */
  applySnapshot: (
    manifest: ArtifactMirrorManifest,
    options?: ApplyArtifactSnapshotOptions
  ) => boolean;
  /** The folder for one session's files, or null with no browsable container. */
  mirrorSessionDir: (sessionId: string) => Directory | null;
  /** Tells the platform provider the tree changed. */
  notify: () => void;
  readState: (scope: string, key: string) => Promise<string | null>;
  /** Reads many state rows in one scope, returning only the keys that are present. */
  readStateItems: (scope: string, keys: readonly string[]) => Promise<Map<string, string>>;
  /** The index currently on disk with its raw bytes, or null when there is none. */
  readSnapshot: () => ArtifactMirrorSnapshot | ArtifactMirrorManifest | null;
  /** Removes many state rows in one scope. Empty input is a no-op. */
  removeStateItems: (scope: string, keys: readonly string[]) => Promise<void>;
  /** Lists the key names in one scope, without their values. */
  listStateKeys: (scope: string) => Promise<string[]>;
  /** Writes many state rows in one scope. */
  writeStateItems: (
    scope: string,
    items: readonly { readonly k: string; readonly value: string }[]
  ) => Promise<void>;
  /** Current authoritative user id, or null while signed out. */
  resolveUserId: () => string | null;
  now: () => number;
};

export type ArtifactMirrorSyncOptions = {
  /** Ignores the persisted interval gate. */
  force?: boolean;
  /** Test seams; production callers omit it. */
  deps?: Partial<ArtifactMirrorSyncDeps>;
};

export type ArtifactMirrorSyncOutcome =
  | { status: 'skipped'; reason: 'interval' | 'no-user' }
  | { status: 'discarded' }
  /**
   * The run threw. Its attempt time is still recorded (unless the fence had
   * tripped), so the interval gate spaces the retry as it spaces a success.
   */
  | { status: 'failed' }
  | { failed: number; files: number; sessions: number; status: 'synced' };

/* eslint-disable @typescript-eslint/promise-function-async -- production passthroughs hand the KV promise back untouched */
const DEFAULT_DEPS: ArtifactMirrorSyncDeps = {
  applySnapshot: applyArtifactSnapshot,
  listStateKeys: async scope => {
    const entries = await encryptedKv.listEntries(scope);
    return entries.map(entry => entry.k);
  },
  mirrorSessionDir,
  notify: notifyArtifactsChanged,
  readState: (scope, key) => encryptedKv.getItem(scope, key),
  readStateItems: (scope, keys) => encryptedKv.getItems(scope, keys),
  readSnapshot: readArtifactMirrorSnapshot,
  removeStateItems: (scope, keys) => encryptedKv.removeItems(scope, keys),
  writeStateItems: (scope, items) => encryptedKv.setItems(scope, items),
  resolveUserId: () => readCachedUserId(queryClient),
  now: () => Date.now(),
};
/* eslint-enable @typescript-eslint/promise-function-async */

/** What one run may still fetch; every session it advances spends from it. */
type RunBudget = { artifacts: number; bytes: number };

/** What one run carries while it advances sessions. */
type SyncRun = {
  budget: RunBudget;
  deps: ArtifactMirrorSyncDeps;
  /** Sessions whose persisted row must be written at the end of the run. */
  dirty: Set<string>;
  epoch: number;
  /** Identity of this run, used to name the staging bytes it alone owns. */
  generation: number;
  /** The run's clock reading, stamped on each session it advances. */
  now: number;
  /** Verifications proven this run, committed only after a published state. */
  pendingVerifications: Map<string, PendingVerification>;
  states: Record<string, MirrorSyncSessionState>;
  verification: MirrorVerificationContext;
};

/** A disk check that succeeded this run but waits for publication to be kept. */
type PendingVerification = {
  fileIds: string[];
  key: string;
  sessionId: string;
  verifiedAt: number;
};

/** Cache context for one reconciliation pass. */
type ReconcileContext = {
  context: MirrorVerificationContext;
  deps: ArtifactMirrorSyncDeps;
  dirty: Set<string>;
  now: number;
  pending: Map<string, PendingVerification>;
};

/** One session being advanced, plus the ids already proven materialized. */
type SessionAdvance = {
  budget: RunBudget;
  deps: ArtifactMirrorSyncDeps;
  epoch: number;
  generation: number;
  known: Set<string>;
  sessionId: string;
  state: MirrorSyncSessionState;
};

/** What advancing a session produced; `discarded` means the fence tripped. */
type AdvanceOutcome = { discarded: boolean; failed: number; files: number };

/** One artifact's share of an outcome, including whether it is retryable. */
type ArtifactNote = { failed: number; files: number; retryable: boolean };

function artifactNote(overrides: Partial<ArtifactNote> = {}): ArtifactNote {
  return { failed: 0, files: 0, retryable: false, ...overrides };
}

// Single-flight memo plus a generation so a reset (tests, sign-out) can drop
// the memo without the older run's completion clearing a newer run's memo.
let inFlight: Promise<ArtifactMirrorSyncOutcome> | null = null;
let inFlightGeneration = 0;
// Last user whose run populated the verification cache, so an account switch
// drops the previous user's entries instead of only missing on them.
let lastVerificationUserId: string | null = null;

/**
 * Bring the mirror in line with the signed-in user's sessions. While a run is
 * in flight every caller gets that same promise; otherwise the run is gated on
 * the persisted `lastRunAt` unless `force`. A failed run records its attempt
 * time, so the interval spaces retries as well as successes. Never rejects.
 */
// eslint-disable-next-line typescript-eslint/promise-function-async -- must return the same in-flight promise to every caller
export function syncArtifactMirror(
  options: ArtifactMirrorSyncOptions = {}
): Promise<ArtifactMirrorSyncOutcome> {
  if (inFlight === null) {
    inFlightGeneration += 1;
    inFlight = runSync(options, inFlightGeneration);
  }
  return inFlight;
}

/** Drops the single-flight memo. For tests and the sign-out teardown path. */
export function resetArtifactMirrorSyncState(): void {
  inFlightGeneration += 1;
  inFlight = null;
  lastVerificationUserId = null;
  clearMirrorVerifications();
}

async function runSync(
  options: ArtifactMirrorSyncOptions,
  generation: number
): Promise<ArtifactMirrorSyncOutcome> {
  try {
    return await runSyncOnce(options, generation);
  } catch {
    // Derived data: a crawl or storage failure never reaches the caller, which
    // may be a foreground refresh with no place to report it.
    return { status: 'failed' };
  } finally {
    if (inFlightGeneration === generation) {
      inFlight = null;
    }
  }
}

async function runSyncOnce(
  options: ArtifactMirrorSyncOptions,
  generation: number
): Promise<ArtifactMirrorSyncOutcome> {
  const deps: ArtifactMirrorSyncDeps = { ...DEFAULT_DEPS, ...options.deps };
  // Captured before the first await: every awaited step below can straddle a
  // sign-out, and the fence at each write compares against this epoch.
  const epoch = currentAuthEpoch();
  const userId = deps.resolveUserId();
  if (userId === null) {
    return { status: 'skipped', reason: 'no-user' };
  }
  if (lastVerificationUserId !== null && lastVerificationUserId !== userId) {
    clearMirrorVerifications();
  }
  lastVerificationUserId = userId;
  const verification: MirrorVerificationContext = {
    generation: currentMirrorVerificationGeneration(),
    epoch,
    resolverId: mirrorResolverIdentity(deps.mirrorSessionDir),
    userId,
  };

  const scope = readCacheScope(userId);
  const metaKey = syncMetaItemKey(userId);
  const legacyKey = syncStateItemKey(userId);
  const metaRaw = await deps.readState(scope, metaKey);
  // The legacy monolithic row is the fallback source of `lastRunAt` until the
  // split metadata row exists. A run the interval gate skips stops right here,
  // so a skipped trigger never reads or lists any per-session row.
  let legacyRaw: string | null = metaRaw === null ? await deps.readState(scope, legacyKey) : null;
  const meta = parseSyncMeta(metaRaw, legacyRaw);
  const now = deps.now();
  if (!options.force && isWithinMinInterval(meta.lastRunAt, now)) {
    return { status: 'skipped', reason: 'interval' };
  }
  if (!canPublish(epoch)) {
    clearMirrorVerifications();
    return { status: 'discarded' };
  }
  // The crawl and the publication are the parts that can throw (a transport
  // error, a refused filesystem call, a storage failure), and they sit in their
  // own guard so a caught error still knows this run's `deps`, scope, epoch and
  // metadata row. That is what lets the attempt be stamped before the interval
  // gate would otherwise let the next trigger retry at once.
  try {
    // A prior post-upgrade run may have stamped the metadata row and failed
    // before migrating the legacy row; check for it on every successful run so
    // that migration is never skipped.
    if (metaRaw !== null) {
      legacyRaw = await deps.readState(scope, legacyKey);
    }
    const legacyState = parseSyncState(legacyRaw);
    const page = await listSessionPage({}, deps);
    const rows = page.sessions.filter(row => isSafeMirrorPathSegment(row.id));
    const listedIds = new Set(rows.map(row => row.id));
    const sessionPrefix = sessionStateItemPrefix(userId);
    const persistedKeys = await deps.listStateKeys(scope);
    const removeKeys: string[] = [];
    for (const key of persistedKeys) {
      if (key.startsWith(sessionPrefix)) {
        const sessionId = key.slice(sessionPrefix.length);
        // A malformed or no-longer-listed session row is pruned without ever
        // being handed to the filesystem probe.
        if (!isSafeMirrorPathSegment(sessionId) || !listedIds.has(sessionId)) {
          removeKeys.push(key);
        }
      }
    }
    if (legacyRaw !== null) {
      removeKeys.push(legacyKey);
    }

    const rowKeys = rows.map(row => sessionStateItemKey(userId, row.id));
    const storedRows = await deps.readStateItems(scope, rowKeys);
    const dirty = new Set<string>();
    const previousSessions: Record<string, MirrorSyncSessionState> = {};
    for (const row of rows) {
      const raw = storedRows.get(sessionStateItemKey(userId, row.id));
      if (raw !== undefined) {
        const parsed = parseSessionState(raw);
        if (parsed === null) {
          // One corrupt row resets only its own session; it is rewritten fresh.
          dirty.add(row.id);
        } else {
          previousSessions[row.id] = parsed;
        }
      } else if (Object.hasOwn(legacyState.sessions, row.id)) {
        const legacySession = legacyState.sessions[row.id];
        if (legacySession !== undefined) {
          previousSessions[row.id] = legacySession;
          dirty.add(row.id);
        }
      }
    }

    // Reconcile only once the run is going ahead, and only the listed sessions'
    // rows: a run the interval gate skips must not pay for disk probes.
    const pendingVerifications = new Map<string, PendingVerification>();
    const reconciled = reconcileWithDisk(
      { lastRunAt: meta.lastRunAt, sessions: previousSessions },
      {
        context: verification,
        deps,
        dirty,
        now,
        pending: pendingVerifications,
      }
    );
    const run: SyncRun = {
      budget: { artifacts: MAX_ARTIFACTS_PER_RUN, bytes: MIRROR_BYTE_BUDGET },
      deps,
      dirty,
      epoch,
      generation,
      now,
      pendingVerifications,
      states: nextSessionStates(rows, reconciled.sessions, dirty),
      verification,
    };
    const advanced = await advanceSessions(rows, run);
    if (advanced.discarded || !canPublish(epoch)) {
      clearMirrorVerifications();
      return { status: 'discarded' };
    }

    const snapshot = applyByteBudget(rows, run);
    // The index already on disk, read once with its raw bytes: comparing against
    // it is what lets an unchanged tree keep its bytes (and its `updatedAt`)
    // instead of being rewritten and re-announced every run.
    const previousSnapshot = normalizeReadSnapshot(deps.readSnapshot());
    const previous = previousSnapshot?.manifest ?? null;
    const candidate: ArtifactMirrorManifest = {
      version: ARTIFACT_MIRROR_MANIFEST_VERSION,
      updatedAt: new Date(now).toISOString(),
      sessions: snapshot,
    };
    const changed = previous === null || !hasSameArtifactMirrorContent(previous, candidate);
    // An unchanged tree is published with the stamp already on disk, so the
    // serialized bytes match the document `writeManifest` finds there and its
    // unchanged-bytes guard leaves the file untouched. The snapshot is applied
    // either way: it is the idempotent tree writer that prunes stale entries, and
    // skipping it would leave a pruned session's folder behind.
    const published: ArtifactMirrorManifest =
      previous !== null && !changed ? { ...candidate, updatedAt: previous.updatedAt } : candidate;
    const manifestBytes = serializeArtifactMirrorManifest(published);
    const repaired = deps.applySnapshot(published, {
      manifestBytes,
      existingManifestBytes: previousSnapshot === null ? null : previousSnapshot.bytes,
    });
    if (repaired) {
      clearMirrorVerifications();
      run.pendingVerifications.clear();
    }
    if (!canPublish(epoch)) {
      clearMirrorVerifications();
      return { status: 'discarded' };
    }
    const items = [
      { k: metaKey, value: JSON.stringify({ lastRunAt: now } satisfies MirrorSyncMeta) },
      ...rows
        .filter(row => dirty.has(row.id))
        .map(row => ({
          k: sessionStateItemKey(userId, row.id),
          value: JSON.stringify(run.states[row.id]),
        })),
    ];
    await deps.writeStateItems(scope, items);
    if (!canPublish(epoch)) {
      clearMirrorVerifications();
      return { status: 'discarded' };
    }
    if (removeKeys.length > 0) {
      await deps.removeStateItems(scope, removeKeys);
      if (!canPublish(epoch)) {
        clearMirrorVerifications();
        return { status: 'discarded' };
      }
    }
    // Only keep checks whose verified file set still matches what was just
    // published and persisted; a run that changed a session already dropped its
    // pending entry before materializing.
    const publishedSessions = new Map(published.sessions.map(session => [session.id, session]));
    for (const pending of run.pendingVerifications.values()) {
      const state = run.states[pending.sessionId];
      const session = publishedSessions.get(pending.sessionId);
      if (state !== undefined && session !== undefined) {
        const stateMatches =
          state.files.length === pending.fileIds.length &&
          pending.fileIds.every((id, index) => state.files[index]?.id === id);
        const sessionMatches =
          session.files.length === pending.fileIds.length &&
          pending.fileIds.every((id, index) => session.files[index]?.id === id);
        if (stateMatches && sessionMatches) {
          rememberMirrorVerification({
            generation: verification.generation,
            key: pending.key,
            maxEntries: MIRROR_SESSION_LIMIT,
            verifiedAt: pending.verifiedAt,
          });
        }
      }
    }
    run.pendingVerifications.clear();
    // The provider is told to re-query when the tree moved in any of three
    // ways: the index differs from the document on disk (the first index, an
    // added or dropped artifact), the run materialized bytes, or the applied
    // snapshot repaired the tree. A tree that stayed as it was stays quiet:
    // signalling it makes an open browser re-query a listing that cannot have
    // changed, and the bytes-on-disk guard in `writeManifest` leaves the index
    // untouched too.
    //
    // The last two are invisible in the index bytes. A run that rewrote a file
    // counts as a change because the disk reconcile can drop a file whose
    // bytes the device removed and the crawl then materializes it again under
    // the same id, size and name, so the listing is unchanged while the file
    // behind it is new. And a snapshot-only repair -- a session with no files
    // whose folder the file browser deleted is re-created, or a crashed run's
    // staging file is pruned -- changes the tree while the listing reads exactly
    // the same. Both are invisible to an open browser until it re-reads, which
    // is what the notify is for.
    if (changed || repaired || advanced.files > 0) {
      deps.notify();
    }
    return {
      status: 'synced',
      sessions: rows.length,
      files: advanced.files,
      failed: advanced.failed,
    };
  } catch {
    clearMirrorVerifications();
    await recordFailedAttempt({ deps, epoch, metaKey, now, scope });
    return { status: 'failed' };
  }
}

/**
 * Normalize a snapshot read result. The production seam returns the manifest
 * with the raw bytes; test overrides that still return a bare manifest keep
 * working with unknown disk bytes, so the writer still checks `manifest.json`
 * before skipping the write.
 */
function normalizeReadSnapshot(
  snapshot: ArtifactMirrorSnapshot | ArtifactMirrorManifest | null
): { bytes: string | undefined; manifest: ArtifactMirrorManifest | null } | null {
  if (snapshot === null) {
    return null;
  }
  if ('bytes' in snapshot && 'manifest' in snapshot) {
    return snapshot;
  }
  return { bytes: undefined, manifest: snapshot };
}

/** The context a failed run needs to stamp its attempt. */
type AttemptStamp = {
  deps: ArtifactMirrorSyncDeps;
  epoch: number;
  metaKey: string;
  now: number;
  scope: string;
};

/**
 * Stamp a failed run's attempt time on the metadata row, so the interval gate
 * also spaces retries. A run that threw may have advanced cursors and appended
 * files in memory, but none of that reached the mirror, so no session row is
 * rewritten and the stored crawl state stays at its pre-run value. The legacy
 * monolithic row, if migration has not finished yet, is also left in place; the
 * next successful run reads it once more and migrates it.
 *
 * The write is fenced like every other one: a run that resolves after a sign-out
 * must not resurrect state for a context that just ended. It also never
 * escalates, because the caller is already reporting `failed` and a storage
 * error here must not change that.
 */
async function recordFailedAttempt(attempt: AttemptStamp): Promise<void> {
  if (!canPublish(attempt.epoch)) {
    return;
  }
  try {
    await attempt.deps.writeStateItems(attempt.scope, [
      {
        k: attempt.metaKey,
        value: JSON.stringify({ lastRunAt: attempt.now } satisfies MirrorSyncMeta),
      },
    ]);
  } catch {
    // Best effort: the stamp only paces the next run, and the failure it
    // describes has already been reported.
  }
}

/** Start one selected session's page read, settling rejections for ordered handling. */
async function prefetchSessionMessagesPage(
  sessionId: string,
  state: MirrorSyncSessionState,
  deps: ArtifactMirrorSyncDeps
): Promise<{ error: unknown; ok: false } | { ok: true; page: MirrorMessagePage }> {
  try {
    const page = await fetchSessionMessagesPage({ cursor: state.cursor, sessionId }, deps);
    return { ok: true, page };
  } catch (error) {
    return { ok: false, error };
  }
}

/** One selected session's page read, settled so a rejection is never unhandled. */
type PrefetchedSessionPage = {
  page: Promise<{ error: unknown; ok: false } | { ok: true; page: MirrorMessagePage }>;
  row: MirrorSessionRow;
  state: MirrorSyncSessionState;
};

/**
 * Advance up to {@link MAX_SESSIONS_PER_RUN} not-fully-crawled sessions, one
 * stored message page each, from their saved cursors. The budget goes to the
 * sessions that waited longest (`lastAdvancedAt` ascending, list order breaking
 * ties), so a session that keeps changing cannot hold a slot while the ones
 * behind it starve. The selected page reads are dispatched concurrently, but
 * their results are consumed and materialized in selection order so shared
 * budgets, cursor writes, and manifest order stay deterministic.
 */
async function advanceSessions(rows: MirrorSessionRow[], run: SyncRun): Promise<AdvanceOutcome> {
  const outcome: AdvanceOutcome = { discarded: false, failed: 0, files: 0 };
  const candidates: { index: number; row: MirrorSessionRow; state: MirrorSyncSessionState }[] = [];
  for (const [index, row] of rows.entries()) {
    const state = run.states[row.id];
    if (state !== undefined && !state.done) {
      candidates.push({ index, row, state });
    }
  }
  // Hermes lacks `toSorted()`; this array is the walk's own, so sorting it in
  // place cannot reach the caller's list page.
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes lacks toSorted()
  const waitedLongestFirst = candidates.sort(
    (a, b) => (a.state.lastAdvancedAt ?? 0) - (b.state.lastAdvancedAt ?? 0) || a.index - b.index
  );
  const selected = waitedLongestFirst.slice(0, MAX_SESSIONS_PER_RUN);
  if (selected.length === 0) {
    return outcome;
  }
  if (!canPublish(run.epoch)) {
    return { ...outcome, discarded: true };
  }

  // Stamp every selected session before dispatch: an aborted run still spent
  // its slot, so it must not be first in line again next run. Materializing
  // into a session can create or replace files, so its verification must be
  // dropped before any write lands.
  for (const { row, state } of selected) {
    state.lastAdvancedAt = run.now;
    run.dirty.add(row.id);
    run.pendingVerifications.delete(row.id);
    forgetMirrorVerifications(mirrorVerificationSessionPrefix(run.verification, row.id));
  }

  // Dispatch all reads now that the fence held. Attaching both handlers to each
  // promise keeps a rejected later read from surfacing as unhandled if an
  // earlier page discards the run or throws before its turn comes up.
  const pending: PrefetchedSessionPage[] = selected.map(({ row, state }) => ({
    row,
    state,
    page: prefetchSessionMessagesPage(row.id, state, run.deps),
  }));

  for (const { row, state, page } of pending) {
    // eslint-disable-next-line no-await-in-loop -- consume pages in selection order
    const settled = await page;
    if (!canPublish(run.epoch)) {
      return { ...outcome, discarded: true };
    }
    if (!settled.ok) {
      throw settled.error;
    }
    const advance: SessionAdvance = {
      budget: run.budget,
      deps: run.deps,
      epoch: run.epoch,
      generation: run.generation,
      known: new Set(state.files.map(file => file.id)),
      sessionId: row.id,
      state,
    };
    // eslint-disable-next-line no-await-in-loop -- materialization stays sequential so shared budgets and disk writes keep selection order
    const materialized = await materializePage(settled.page, advance);
    outcome.failed += materialized.failed;
    outcome.files += materialized.files;
    if (materialized.discarded) {
      return { ...outcome, discarded: true };
    }
  }
  return outcome;
}

/**
 * Materialize one page's new artifacts into their session folder. An artifact
 * already in the mirror, or already written off, is never re-fetched; an
 * over-cap one is recorded as terminal; and a temporary failure is counted
 * against {@link MAX_ARTIFACT_ATTEMPTS}.
 *
 * A temporary failure under the cap holds the cursor so the same page is
 * re-read next run and the artifact retried. A terminal artifact (a missing
 * object, an over-cap size) and an exhausted attempt budget do not: both are
 * recorded so the cursor advances, because holding it would re-read the page
 * forever and spend one of {@link MAX_SESSIONS_PER_RUN}'s slots on every run.
 *
 * A page the worker returned as a retryable failure never moves the crawl state
 * either. There are no messages to materialize and no cursor the worker
 * produced, so recording the unchanged cursor as progress would mark the
 * session crawled -- done, or resuming from a cursor that skips ahead -- with
 * none of its artifacts read. The next run re-reads this page, the same bounded
 * retry a failed download gets.
 *
 * A `terminal` page failure is different: the worker cannot page that stored
 * history at all (`invalid_data`, `too_large`), so it can never succeed on a
 * later run. Holding the cursor there would re-read it forever and spend one of
 * {@link MAX_SESSIONS_PER_RUN}'s slots on every run, starving the sessions
 * behind it. That session is recorded as crawled instead, with whatever was
 * already materialized, so the budget reaches the sessions that can advance.
 */
async function materializePage(
  page: MirrorMessagePage,
  advance: SessionAdvance
): Promise<AdvanceOutcome> {
  const outcome: AdvanceOutcome = { discarded: false, failed: 0, files: 0 };
  if (page.failure !== null) {
    if (page.failure === 'terminal') {
      advance.state.cursor = page.nextCursor;
      advance.state.done = true;
    }
    return { ...outcome, failed: 1 };
  }

  // Classify every artifact before any bytes move: path checks, known or
  // written-off ids, and duplicate ids in the page are decided in discovery
  // order, while the downloads below run in a bounded pool. The duplicate check
  // also keeps two workers from sharing one generation-scoped staging path.
  const entries: PageArtifact[] = [];
  const candidates: PageArtifact[] = [];
  const candidateIds = new Set<string>();
  for (const artifact of extractSessionArtifacts(page.messages)) {
    if (!isSafeMirrorPathSegment(artifact.id)) {
      entries.push({ artifact, download: null, note: artifactNote({ failed: 1 }) });
    } else if (
      advance.known.has(artifact.id) ||
      advance.state.terminal[artifact.id] !== undefined
    ) {
      entries.push({ artifact, download: null, note: artifactNote() });
    } else if (!isMirrorEntryName(artifact.id)) {
      entries.push({ artifact, download: null, note: artifactNote({ failed: 1 }) });
    } else if (candidateIds.has(artifact.id)) {
      entries.push({ artifact, download: null, note: artifactNote() });
    } else {
      candidateIds.add(artifact.id);
      const entry: PageArtifact = { artifact, download: null, note: null };
      entries.push(entry);
      candidates.push(entry);
    }
  }

  // Check the session folder before any authenticated presign runs: when there
  // is no browsable container (or it cannot be created) no artifact can be
  // written, so a page retried on every run must not spend presign mutations.
  // The fence and the run budget are checked first so a stale or exhausted run
  // never creates a directory for a page it cannot attempt.
  if (!canPublish(advance.epoch)) {
    return { ...outcome, discarded: true };
  }
  const canAttempt = advance.budget.artifacts > 0 && advance.budget.bytes >= MAX_ARTIFACT_BYTES;
  const staging = candidates.length > 0 && canAttempt ? preflightSessionStaging(advance) : null;

  // Issue the eligible sandbox presigns before any download slot starts, in
  // synchronous chunks so tRPC's batch link coalesces the page's presigns into
  // one HTTP batch request per chunk instead of one per download wave. The run
  // budget bounds the chunk and the first candidates, later chunks are fetched
  // only as workers reach them, and a tripped fence skips new chunks.
  let pageDeps = advance.deps;
  if (staging?.kind === 'ready') {
    const eligible = candidates.slice(0, advance.budget.artifacts);
    pageDeps = await presignArtifactDownloads(
      eligible.map(entry => entry.artifact),
      advance.deps,
      {
        chunkSize: () =>
          Math.max(
            MAX_CONCURRENT_ARTIFACT_DOWNLOADS,
            Math.floor(advance.budget.bytes / MAX_ARTIFACT_BYTES)
          ),
        shouldContinue: () => canPublish(advance.epoch),
      }
    );
    if (!canPublish(advance.epoch)) {
      return { ...outcome, discarded: true };
    }
  }

  let nextCandidate = 0;
  const pool = { activeDownloads: 0, discarded: false };
  const waiters: (() => void)[] = [];

  function wakeWaiters(): void {
    for (const wake of waiters.splice(0)) {
      wake();
    }
  }

  async function waitForReservationRelease(): Promise<void> {
    await new Promise<void>(resolve => {
      waiters.push(resolve);
    });
  }

  function deferRemaining(): void {
    while (nextCandidate < candidates.length) {
      const candidate = candidates[nextCandidate];
      nextCandidate += 1;
      if (candidate !== undefined) {
        candidate.note ??= artifactNote({ retryable: true });
      }
    }
  }

  async function runDownload(entry: PageArtifact, staged: StagedTarget): Promise<void> {
    const { artifact } = entry;
    advance.budget.artifacts -= 1;
    advance.budget.bytes -= MAX_ARTIFACT_BYTES;
    pool.activeDownloads += 1;
    let spentBytes = 0;
    try {
      const result = await materializeArtifact(artifact, staged.staging, pageDeps);
      spentBytes = result.ok ? result.size : 0;
      // The download is the run's longest await, and sign-out can land inside
      // it: teardown has already dropped the mirror by then, so the fence is
      // read again before the bytes that just arrived enter the commit pass.
      if (!canPublish(advance.epoch)) {
        deleteQuietly(staged.staging);
        pool.discarded = true;
        wakeWaiters();
        return;
      }
      entry.download = { result, staged };
    } finally {
      advance.budget.bytes += MAX_ARTIFACT_BYTES - spentBytes;
      pool.activeDownloads -= 1;
      wakeWaiters();
    }
  }

  function prepareStagedTarget(candidate: PageArtifact): StagedTarget | null {
    if (staging === null) {
      return null;
    }
    if (staging.kind !== 'ready') {
      if (staging.kind === 'failed') {
        advance.budget.artifacts -= 1;
        candidate.note = artifactNote({ failed: 1, retryable: true });
      } else {
        candidate.note = artifactNote();
      }
      return null;
    }
    try {
      const staged = mirrorStagedTarget(staging.directory, candidate.artifact, advance);
      if (staged === null) {
        candidate.note = artifactNote();
      }
      return staged;
    } catch {
      advance.budget.artifacts -= 1;
      candidate.note = artifactNote({ failed: 1, retryable: true });
      return null;
    }
  }

  async function runWorker(): Promise<void> {
    for (;;) {
      if (pool.discarded) {
        return;
      }
      if (!canPublish(advance.epoch)) {
        pool.discarded = true;
        wakeWaiters();
        return;
      }
      if (nextCandidate >= candidates.length) {
        return;
      }
      if (advance.budget.artifacts <= 0) {
        deferRemaining();
        return;
      }
      // The size is unknown until the transfer ends, so a run starts one only
      // while the largest artifact still fits. After reserving for the maximum,
      // a worker waits for a refund instead of deferring a small artifact that
      // the in-flight transfers could still fit.
      if (advance.budget.bytes < MAX_ARTIFACT_BYTES) {
        if (pool.activeDownloads === 0) {
          deferRemaining();
          return;
        }
        // eslint-disable-next-line no-await-in-loop -- a worker waits for an in-flight reservation to free headroom
        await waitForReservationRelease();
      } else {
        const candidate = candidates[nextCandidate];
        if (candidate !== undefined) {
          nextCandidate += 1;
          const staged = prepareStagedTarget(candidate);
          if (staged !== null) {
            // eslint-disable-next-line no-await-in-loop -- a worker runs one download at a time
            await runDownload(candidate, staged);
          }
        }
      }
    }
  }

  const workers: Promise<void>[] = [];
  for (let index = 0; index < MAX_CONCURRENT_ARTIFACT_DOWNLOADS; index += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);

  // The fence is read once more before committing any bytes or crawl state: a
  // sign-out between the last download and this pass must discard every
  // unpromoted staging file without touching a canonical path.
  if (pool.discarded || !canPublish(advance.epoch)) {
    for (const entry of entries) {
      if (entry.download !== null) {
        deleteQuietly(entry.download.staged.staging);
      }
    }
    return { ...outcome, discarded: true };
  }

  // One synchronous pass in discovery order keeps the manifest deterministic
  // regardless of which download finished first, and serializes every state
  // mutation across the page.
  let retryable = false;
  for (const entry of entries) {
    const note = commitDownload(entry, advance);
    retryable = retryable || note.retryable;
    outcome.failed += note.failed;
    outcome.files += note.files;
  }

  if (!retryable) {
    advance.state.cursor = page.nextCursor;
    advance.state.done = page.nextCursor === null;
  }
  return outcome;
}

/** One page artifact, either resolved before dispatch or downloaded by a worker. */
type PageArtifact = {
  artifact: CrawledArtifact;
  download: { result: ArtifactMaterializeResult; staged: StagedTarget } | null;
  note: ArtifactNote | null;
};

/**
 * Record one page artifact's outcome in discovery order. The bytes land in a
 * staging file named for this run and are promoted onto the canonical path only
 * once the fence still holds. A discarded run therefore only ever removes bytes
 * it wrote itself: the canonical path may already hold what a later generation
 * wrote for the same artifact after sign-out/sign-in, and a stale cleanup there
 * would delete that newer file under a manifest that still lists it.
 *
 * The outcomes match the single-artifact path:
 * - **Skipped**: already in the mirror, recorded in `terminal`, or an id that
 *   cannot name a file. No network request or staging file was made.
 * - **Deferred**: the run's {@link RunBudget} may not hold another one. Nothing
 *   was fetched, and the held cursor brings the artifact back next run.
 * - **Terminal**: the origin said the object is missing, or its size is over the
 *   cap. The cause is recorded so the page cursor may advance.
 * - **Temporary**: a transport or origin moment. The attempt is counted, and
 *   only once {@link MAX_ARTIFACT_ATTEMPTS} is spent does the artifact become
 *   terminal (`attempts-exhausted`) instead of holding the cursor forever.
 */
function commitDownload(entry: PageArtifact, advance: SessionAdvance): ArtifactNote {
  const { artifact, download } = entry;
  if (download === null) {
    return entry.note ?? artifactNote();
  }
  const { result, staged } = download;
  if (!result.ok) {
    deleteQuietly(staged.staging);
    if (result.reason.kind === 'terminal') {
      advance.state.terminal[artifact.id] = result.reason.cause;
      return artifactNote({ failed: 1 });
    }
    const attempts = (advance.state.attempts[artifact.id] ?? 0) + 1;
    advance.state.attempts[artifact.id] = attempts;
    if (attempts >= MAX_ARTIFACT_ATTEMPTS) {
      advance.state.terminal[artifact.id] = 'attempts-exhausted';
      return artifactNote({ failed: 1 });
    }
    return artifactNote({ failed: 1, retryable: true });
  }
  if (!promote(staged.staging, staged.canonical)) {
    // A filesystem failure says nothing about the artifact, so it is retried
    // without counting against the budget.
    deleteQuietly(staged.staging);
    return artifactNote({ failed: 1, retryable: true });
  }
  advance.state.attempts = withoutAttempts(advance.state.attempts, artifact.id);
  advance.state.files.push({
    id: artifact.id,
    mime: artifact.mime,
    size: result.size,
    ...(artifact.filename === undefined ? {} : { filename: artifact.filename }),
  });
  advance.known.add(artifact.id);
  return artifactNote({ files: 1 });
}

/** This run's private staging file, plus the canonical path it becomes. */
type StagedTarget = { canonical: File; staging: File };

/** Whether the session folder can accept artifacts, is missing, or failed. */
type StagingPreflight =
  | { directory: Directory; kind: 'ready' }
  | { kind: 'unavailable' }
  | { kind: 'failed' };

/**
 * Resolve and create the session folder once per page before any presign work.
 * `unavailable` is a build with nowhere browsable to put the bytes; `failed` is
 * a filesystem error, so the page is held for a retry instead of treated as a
 * no-op.
 */
function preflightSessionStaging(advance: SessionAdvance): StagingPreflight {
  if (!isSafeMirrorPathSegment(advance.sessionId)) {
    return { kind: 'unavailable' };
  }
  try {
    const directory = advance.deps.mirrorSessionDir(advance.sessionId);
    if (directory === null) {
      return { kind: 'unavailable' };
    }
    directory.create({ idempotent: true, intermediates: true });
    return { directory, kind: 'ready' };
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * The target files for one artifact in the preflighted session folder. Null
 * means the artifact id cannot name a file; the folder itself was already
 * created by {@link preflightSessionStaging}.
 */
function mirrorStagedTarget(
  directory: Directory,
  artifact: CrawledArtifact,
  advance: SessionAdvance
): StagedTarget | null {
  if (!isSafeMirrorPathSegment(artifact.id)) {
    return null;
  }
  return {
    canonical: new File(directory, artifact.id),
    staging: new File(directory, stagingFileName(artifact.id, advance.generation)),
  };
}

/**
 * Name of a run's staging file. The generation makes the name the run's own: a
 * cleanup can only match bytes this run wrote, and a leftover from a crashed run
 * is pruned by the next applied snapshot, which keeps only the manifest's ids.
 */
function stagingFileName(artifactId: string, generation: number): string {
  return `${artifactId}.part-${generation}`;
}

/** Move a run's staged bytes onto the canonical path. False means retry it. */
function promote(staging: File, canonical: File): boolean {
  try {
    staging.moveSync(canonical, { overwrite: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Carry each known session's crawl state forward. A session missing from the
 * list page is dropped here and pruned by the snapshot; a session that changed
 * since its state was recorded restarts from its first page (already
 * materialized files are skipped), and one still mid-crawl on an unchanged
 * session keeps its cursor.
 *
 * The restart keys on `updatedAt` alone, `done` or not: refreshing the recorded
 * `updatedAt` on a run that only advanced a mid-crawl session would hide that
 * session's change for good, because the run that finally finishes the crawl
 * records the already-changed value and a restart gated on `done` can no longer
 * fire. Messages added behind the saved cursor would then never be read, and
 * neither would the artifacts they carry.
 *
 * A restart keeps the terminal causes that are facts about the artifact (a
 * missing object, an over-cap size) and drops `attempts-exhausted`, which is a
 * fact about one session revision: the artifact deserves a fresh budget in the
 * new revision, but re-probing an absent object or a known-oversized one would
 * cost a request that cannot change its answer. The attempt counts go with the
 * exhausted cause, so the new revision starts clean.
 */
function nextSessionStates(
  rows: MirrorSessionRow[],
  previous: Record<string, MirrorSyncSessionState>,
  dirty: Set<string>
) {
  const next: Record<string, MirrorSyncSessionState> = {};
  for (const row of rows) {
    const prior = previous[row.id];
    if (prior === undefined) {
      dirty.add(row.id);
      next[row.id] = {
        cursor: null,
        done: false,
        files: [],
        terminal: {},
        attempts: {},
        updatedAt: row.updatedAt,
        lastAdvancedAt: null,
      };
    } else if (prior.updatedAt === row.updatedAt) {
      next[row.id] = {
        cursor: prior.cursor,
        done: prior.done,
        files: prior.files,
        terminal: prior.terminal,
        attempts: prior.attempts,
        updatedAt: row.updatedAt,
        lastAdvancedAt: prior.lastAdvancedAt,
      };
    } else {
      dirty.add(row.id);
      next[row.id] = {
        cursor: null,
        done: false,
        files: prior.files,
        terminal: permanentTerminalCauses(prior.terminal),
        attempts: {},
        updatedAt: row.updatedAt,
        lastAdvancedAt: prior.lastAdvancedAt,
      };
    }
  }
  return next;
}

/** The recorded causes that outlive the session revision they were found in. */
function permanentTerminalCauses(terminal: MirrorSyncSessionState['terminal']) {
  return Object.fromEntries(
    Object.entries(terminal).filter(([, cause]) => PERMANENT_TERMINAL_CAUSES[cause])
  );
}

/** The attempt counts without one artifact's entry, so a later failure starts at zero. */
function withoutAttempts(attempts: MirrorSyncSessionState['attempts'], artifactId: string) {
  if (attempts[artifactId] === undefined) {
    return attempts;
  }
  return Object.fromEntries(Object.entries(attempts).filter(([id]) => id !== artifactId));
}

/** The snapshot the run applies, and the crawl state after the budget's eviction. */
function applyByteBudget(rows: MirrorSessionRow[], run: SyncRun): ArtifactMirrorSession[] {
  const { states, dirty } = run;
  const artifactsBySession = new Map<string, MaterializedArtifact[]>();
  for (const [id, state] of Object.entries(states)) {
    if (state.files.length > 0) {
      artifactsBySession.set(id, state.files);
    }
  }

  const snapshot = selectSessionsWithinBudget(
    buildSessionArtifacts(rows, artifactsBySession),
    MIRROR_BYTE_BUDGET
  );
  // A file the budget dropped must leave the crawl state too: the state is what
  // the next run rebuilds the manifest from, and the evicted bytes are gone
  // from disk.
  for (const session of snapshot) {
    const state = states[session.id];
    if (state !== undefined && state.files.length !== session.files.length) {
      const kept = new Set(session.files.map(file => file.id));
      state.files = state.files.filter(file => kept.has(file.id));
      dirty.add(session.id);
      run.pendingVerifications.delete(session.id);
      forgetMirrorVerifications(mirrorVerificationSessionPrefix(run.verification, session.id));
    }
  }
  return snapshot;
}

/** The publication fence: no sign-out in progress and the epoch still current. */
function canPublish(epoch: number): boolean {
  return !isSignOutActive() && isCurrentAuthEpoch(epoch);
}

/**
 * Reconcile the stored crawl state with the bytes actually in the mirror.
 *
 * The mirror is derived data, and the device can remove it: the file browser
 * can delete a folder and the OS can sweep the cache. A stored state that still
 * names a file whose byte is gone would skip re-materializing it and publish it
 * in the index anyway, so the state is checked against the disk first.
 *
 * A session that lost bytes keeps the files it still has and restarts its crawl
 * from the first page: the lost artifact may sit behind an earlier cursor, so
 * the cursor must go for the crawl to reach it again, while the files that
 * survived stay in the index and are never fetched a second time. A session
 * with stored files is inspected with a single directory listing, and a session
 * it cannot inspect keeps its stored state, because this probe reads the
 * filesystem and must not fail a run.
 */
function reconcileWithDisk(state: MirrorSyncState, reconcile: ReconcileContext): MirrorSyncState {
  const sessions: Record<string, MirrorSyncSessionState> = {};
  for (const [sessionId, session] of Object.entries(state.sessions)) {
    if (isSafeMirrorPathSegment(sessionId)) {
      const reconciled = reconcileSession(sessionId, session, reconcile);
      sessions[sessionId] = reconciled;
      if (reconciled !== session) {
        reconcile.dirty.add(sessionId);
      }
    }
  }
  return { lastRunAt: state.lastRunAt, sessions };
}

/**
 * One session's state after the disk check. A session the probe cannot read
 * keeps its stored state, so one unreadable folder never costs the other
 * sessions their reconciliation or fails the run.
 *
 * The lost-bytes state is a restart, so it takes {@link nextSessionStates}'s
 * restart rule: a fresh attempt budget, while the causes that are facts about
 * the artifact survive (an over-cap or missing object is not worth re-probing).
 */
function reconcileSession(
  sessionId: string,
  session: MirrorSyncSessionState,
  reconcile: ReconcileContext
): MirrorSyncSessionState {
  const { context, deps, now, pending } = reconcile;
  const safeFiles = session.files.filter(file => isSafeMirrorPathSegment(file.id));
  if (safeFiles.length === 0) {
    return reconciledSession(session, safeFiles);
  }
  let directory: Directory | null = null;
  try {
    directory = deps.mirrorSessionDir(sessionId);
  } catch {
    return reconciledSession(session, safeFiles);
  }
  // No browsable container means nothing was ever materialized there, so the
  // state is kept as it is without caching it as verified.
  if (directory === null) {
    return reconciledSession(session, safeFiles);
  }
  const cacheable = safeFiles.length === session.files.length;
  const key = cacheable
    ? mirrorVerificationKey(context, sessionId, {
        directoryUri: directory.uri,
        fileIds: safeFiles.map(file => file.id),
        updatedAt: session.updatedAt,
      })
    : null;
  if (key !== null && hasFreshMirrorVerification(key, now)) {
    return session;
  }
  let present = safeFiles;
  let listed = false;
  try {
    // A deleted session folder means the crawl restarts from the first page.
    if (directory.exists) {
      present = presentStoredFiles(directory, safeFiles);
      listed = true;
    } else {
      present = [];
    }
  } catch {
    present = safeFiles;
  }
  if (key !== null && listed && present.length === safeFiles.length) {
    pending.set(sessionId, {
      fileIds: safeFiles.map(file => file.id),
      key,
      sessionId,
      verifiedAt: now,
    });
  }
  return reconciledSession(session, present);
}

/** The stored files still on disk, in discovery order, ignoring subdirectories. */
function presentStoredFiles(
  directory: Directory,
  safeFiles: MirrorSyncSessionState['files']
): MirrorSyncSessionState['files'] {
  const names = new Set<string>();
  for (const entry of directory.list()) {
    if (entry instanceof File) {
      names.add(entry.name);
    }
  }
  return safeFiles.filter(file => names.has(file.id));
}

function reconciledSession(
  session: MirrorSyncSessionState,
  present: MirrorSyncSessionState['files']
): MirrorSyncSessionState {
  return present.length === session.files.length
    ? session
    : {
        cursor: null,
        done: false,
        files: present,
        terminal: permanentTerminalCauses(session.terminal),
        attempts: {},
        updatedAt: session.updatedAt,
        lastAdvancedAt: session.lastAdvancedAt,
      };
}

function isWithinMinInterval(lastRunAt: number | null, now: number): boolean {
  if (lastRunAt === null) {
    return false;
  }
  const elapsed = now - lastRunAt;
  // A clock that moved backwards is not a reason to lock the mirror out.
  return elapsed >= 0 && elapsed < MIRROR_SYNC_MIN_INTERVAL_MS;
}

/** Legacy monolithic row key, read for backward-compatible migration. */
function syncStateItemKey(userId: string): string {
  return `artifact-mirror:${userId}`;
}

/** Metadata row key inside the user's read-cache scope. */
function syncMetaItemKey(userId: string): string {
  return `artifact-mirror:${userId}:meta`;
}

/** Prefix shared by each session's crawl-state row. */
function sessionStateItemPrefix(userId: string): string {
  return `artifact-mirror:${userId}:session:`;
}

/** One session's crawl-state row key. */
function sessionStateItemKey(userId: string, sessionId: string): string {
  return `${sessionStateItemPrefix(userId)}${sessionId}`;
}

function parseSyncMeta(metaRaw: string | null, legacyRaw: string | null): MirrorSyncMeta {
  if (metaRaw !== null) {
    try {
      const parsed = syncMetaSchema.safeParse(JSON.parse(metaRaw));
      if (parsed.success) {
        return parsed.data;
      }
    } catch {
      // A malformed metadata row reads as no timestamp; the gate lets the run
      // proceed and rewrite it.
    }
    return { lastRunAt: null };
  }
  return { lastRunAt: parseSyncState(legacyRaw).lastRunAt };
}

function parseSessionState(raw: string): MirrorSyncSessionState | null {
  try {
    const parsed = sessionStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseSyncState(raw: string | null): MirrorSyncState {
  if (raw === null) {
    return { lastRunAt: null, sessions: {} };
  }
  try {
    const parsed = syncStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { lastRunAt: null, sessions: {} };
  } catch {
    return { lastRunAt: null, sessions: {} };
  }
}

function deleteQuietly(file: File): void {
  try {
    file.delete();
  } catch {
    // The next run's prune removes a file the filesystem would not delete.
  }
}
