/* eslint-disable max-lines -- Home record fences, restore windows, and the coalescing SecureStore mirror share one persistence contract */
import {
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  type GlanceableAgentsSnapshot,
  glanceableAgentsSnapshotSchema,
  isTerminalGlanceableStatus,
  shouldDiscardGlanceableRevision,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  emptyHomeWidgetDetails,
  type HomeWidgetData,
  homeWidgetDataSchema,
  type HomeWidgetDetails,
} from '@kilocode/app-shared/home-widget';
import { parseTimestamp } from '@kilocode/app-shared/utils';

import {
  type GatedSecureStore,
  readGatedValueForUpdate,
  widgetSecureStore,
  writeGatedValue,
} from '@/lib/auth/secure-store-gated';

import { HOME_WIDGET_DATA_KEY } from './widget-store';

let storeForTests: GatedSecureStore | null = null;
let lastData: HomeWidgetData | null = null;
let details: HomeWidgetDetails = emptyHomeWidgetDetails();
let confirmedAt: number | null = null;
let epoch = 0;
let version = 0;
// True once this process wrote or cleared the record itself, so a stale
// persisted mirror cannot resurrect private details afterwards.
let writtenInProcess = false;
// What the disk mirror is known to hold. Until a SecureStore write succeeds
// (or after one fails) the disk may hold an older record, so the next record
// must write; once a write succeeds an identical serialized record is skipped.
type MirrorState = { status: 'unknown' } | { status: 'synced'; value: string };

let mirrorState: MirrorState = { status: 'unknown' };

// One in-flight SecureStore write with a single-slot queue holding only the
// latest serialized record made while it runs. Bursts therefore coalesce in
// O(1) memory: the running write finishes, then at most one write of the
// latest record lands, and two rapid updates can never reach the disk out of
// order.
type MirrorWriter =
  | { status: 'idle' }
  | {
      status: 'running';
      runningRaw: string;
      queued: { value: string } | null;
      promise: Promise<void>;
    };

let mirrorWriter: MirrorWriter = { status: 'idle' };

// Bumped whenever the module resets, so a drain from an earlier test that
// settles later cannot mutate state owned by the current one.
let mirrorGeneration = 0;

const listeners = new Set<() => void>();

function store(): GatedSecureStore {
  return storeForTests ?? widgetSecureStore();
}

function normalizeDetails(next: HomeWidgetDetails): HomeWidgetDetails {
  return {
    approvalKey: next.approvalKey ?? null,
    primaryKind: next.primaryKind ?? null,
    primaryTitle: next.primaryTitle,
    waitingAgents: next.waitingAgents,
    scheduledAgents: next.scheduledAgents,
  };
}

export function sameHomeWidgetDetails(a: HomeWidgetDetails, b: HomeWidgetDetails): boolean {
  return (
    (a.approvalKey ?? null) === (b.approvalKey ?? null) &&
    (a.primaryKind ?? null) === (b.primaryKind ?? null) &&
    a.primaryTitle === b.primaryTitle &&
    a.waitingAgents.length === b.waitingAgents.length &&
    a.waitingAgents.every((row, index) => {
      const other = b.waitingAgents[index];
      return row.title === other?.title && row.kind === other.kind;
    }) &&
    a.scheduledAgents.length === b.scheduledAgents.length &&
    a.scheduledAgents.every((row, index) => {
      const other = b.scheduledAgents[index];
      return row.title === other?.title && row.scheduledAt === other.scheduledAt;
    })
  );
}

function sameSnapshot(a: GlanceableAgentsSnapshot, b: GlanceableAgentsSnapshot): boolean {
  return (
    // Widen the literal schema version so a future bump is compared instead of
    // being elided as an unnecessary literal-to-literal check.
    (a.schemaVersion as number) === (b.schemaVersion as number) &&
    a.revision === b.revision &&
    a.updatedAt === b.updatedAt &&
    a.expiresAt === b.expiresAt &&
    a.scopeKey === b.scopeKey &&
    a.accountEpoch === b.accountEpoch &&
    a.organizationBound === b.organizationBound &&
    a.status === b.status &&
    a.running === b.running &&
    a.needsInput === b.needsInput &&
    a.needsApproval === b.needsApproval &&
    a.idle === b.idle &&
    a.scheduled === b.scheduled &&
    a.needsInputSince === b.needsInputSince &&
    (a.scheduledAt ?? null) === (b.scheduledAt ?? null) &&
    (a.newestResultKind ?? null) === (b.newestResultKind ?? null) &&
    (a.newestResultAt ?? null) === (b.newestResultAt ?? null)
  );
}

function sameData(a: HomeWidgetData, b: HomeWidgetData): boolean {
  return sameSnapshot(a.snapshot, b.snapshot) && sameHomeWidgetDetails(a.details, b.details);
}

function changed(): void {
  for (const listener of listeners) {
    listener();
  }
}

/**
 * One mirror write at a time. A write the keychain refuses — only before the
 * device's first unlock since boot, for an item written
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` — leaves the in-memory record
 * authoritative, and the next publish mirrors it again.
 */
async function drainMirror(
  running: Extract<MirrorWriter, { status: 'running' }>,
  generation: number
): Promise<void> {
  for (;;) {
    let raw = running.runningRaw;
    // eslint-disable-next-line no-await-in-loop -- writes are serialized one at a time
    const succeeded = await writeGatedValue(store, HOME_WIDGET_DATA_KEY, raw);
    if (generation !== mirrorGeneration) {
      return;
    }
    mirrorState = succeeded ? { status: 'synced', value: raw } : { status: 'unknown' };
    if (running.queued === null) {
      if (mirrorWriter === running) {
        mirrorWriter = { status: 'idle' };
      }
      return;
    }
    // A burst that returns to the value just settled (A -> B -> A) needs no
    // second write: the disk already holds the latest serialized record.
    if (succeeded && running.queued.value === raw) {
      running.queued = null;
      if (mirrorWriter === running) {
        mirrorWriter = { status: 'idle' };
      }
      return;
    }
    raw = running.queued.value;
    running.runningRaw = raw;
    running.queued = null;
  }
}

function startMirror(raw: string): void {
  const generation = mirrorGeneration;
  const running: Extract<MirrorWriter, { status: 'running' }> = {
    status: 'running',
    runningRaw: raw,
    queued: null,
    promise: Promise.resolve(),
  };
  mirrorWriter = running;
  running.promise = drainMirror(running, generation);
}

const storedHomeWidgetRecordSchema = homeWidgetDataSchema.extend({
  glanceableSnapshot: glanceableAgentsSnapshotSchema.optional(),
});

export type StoredHomeWidgetRecord = HomeWidgetData & {
  glanceableSnapshot?: GlanceableAgentsSnapshot;
};

/** Parse the canonical record shape, including an old record without a generic snapshot. */
export function parseStoredHomeWidgetRecord(raw: string): StoredHomeWidgetRecord | null {
  try {
    const parsed = storedHomeWidgetRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function mirror(data: StoredHomeWidgetRecord | null): void {
  const raw = JSON.stringify(data);
  if (mirrorWriter.status === 'running') {
    // Keep the latest record in the single slot, including one equal to the
    // running write: a matching clear or update still needs to retry if that
    // write fails, and drainMirror discards the duplicate only once it succeeds.
    if (mirrorWriter.queued?.value !== raw) {
      mirrorWriter.queued = { value: raw };
    }
    return;
  }
  if (mirrorState.status === 'synced' && mirrorState.value === raw) {
    return;
  }
  startMirror(raw);
}

/** Home-only private details never enter the generic glanceable snapshot. */
export function setHomeWidgetDetails(
  next: HomeWidgetDetails,
  checkedAt: number | null = null
): void {
  const normalized = normalizeDetails(next);
  if (confirmedAt === checkedAt && sameHomeWidgetDetails(details, normalized)) {
    return;
  }
  details = normalized;
  confirmedAt = checkedAt;
  version += 1;
}

/** Monotonic counter over every in-memory Home widget data mutation. */
export function getHomeWidgetDataVersion(): number {
  return version;
}

/** Canonical in-memory Home widget details, independent of the last snapshot. */
export function getHomeWidgetDetails(): HomeWidgetDetails {
  return details;
}

export function getLastHomeWidgetData(): HomeWidgetData | null {
  return lastData;
}

export function subscribeHomeWidgetData(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearHomeWidgetData(): void {
  const alreadyEmpty =
    lastData === null &&
    confirmedAt === null &&
    sameHomeWidgetDetails(details, emptyHomeWidgetDetails());
  if (!writtenInProcess) {
    // The first in-process clear arms the restore fence and clears any stale
    // disk record even when nothing is in memory yet.
    writtenInProcess = true;
    epoch += 1;
  } else if (!alreadyEmpty) {
    epoch += 1;
  }
  if (!alreadyEmpty) {
    version += 1;
    lastData = null;
    details = emptyHomeWidgetDetails();
    confirmedAt = null;
  }
  // Mirroring is a no-op when the clear already landed, and retries a clear
  // that failed instead of leaving a stale record behind. Subscribers are
  // notified even for an already-empty record: a cold signed-out, lost-org,
  // or org-switch clear must still drop the native refresh grant and wakes.
  mirror(null);
  changed();
}

/** Accept only a confirmed fetch. Render time and failed fetches cannot renew the timestamp. */
export function rememberHomeWidgetData(data: HomeWidgetData): boolean {
  const snapshot = data.snapshot;
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return acceptHomeWidgetData({ snapshot, details: emptyHomeWidgetDetails() });
  }
  if (snapshot.status !== 'happy' && snapshot.status !== 'empty') {
    return false;
  }
  if (
    lastData?.snapshot.scopeKey === snapshot.scopeKey &&
    parseTimestamp(snapshot.updatedAt).getTime() <
      parseTimestamp(lastData.snapshot.updatedAt).getTime()
  ) {
    return false;
  }
  return acceptHomeWidgetData({ snapshot, details: normalizeDetails(data.details) });
}

function acceptHomeWidgetData(next: HomeWidgetData): true {
  const unchanged =
    lastData !== null && sameData(lastData, next) && sameHomeWidgetDetails(details, next.details);
  if (!writtenInProcess || !unchanged) {
    writtenInProcess = true;
    epoch += 1;
  }
  if (unchanged) {
    // Still mirror the held record so a previous failed write retries.
    mirror(lastData);
    return true;
  }
  version += 1;
  lastData = next;
  details = next.details;
  mirror(next);
  changed();
  return true;
}

/** Record before native sinks draw. Activity expiry must not erase the Home record. */
export function rememberHomeWidgetSnapshot(snapshot: GlanceableAgentsSnapshot): void {
  const homeSnapshot =
    confirmedAt !== null && (snapshot.status === 'happy' || snapshot.status === 'empty')
      ? {
          ...snapshot,
          updatedAt: new Date(confirmedAt).toISOString(),
          expiresAt: new Date(confirmedAt + GLANCEABLE_SNAPSHOT_EXPIRY_MS).toISOString(),
        }
      : snapshot;
  rememberHomeWidgetData({ snapshot: homeSnapshot, details });
}

export function getHomeWidgetDataForSnapshot(snapshot: GlanceableAgentsSnapshot): HomeWidgetData {
  if (isTerminalGlanceableStatus(snapshot.status)) {
    return { snapshot, details: emptyHomeWidgetDetails() };
  }
  if (lastData !== null && isTerminalGlanceableStatus(lastData.snapshot.status)) {
    return { snapshot: lastData.snapshot, details: emptyHomeWidgetDetails() };
  }
  const retained = lastData?.snapshot.scopeKey === snapshot.scopeKey ? lastData : null;
  if (retained !== null) {
    if (snapshot.status === 'stale' || snapshot.status === 'expired') {
      return {
        ...retained,
        snapshot:
          retained.snapshot.status === 'empty'
            ? retained.snapshot
            : { ...retained.snapshot, status: 'stale' },
      };
    }
    if (
      snapshot.status === 'waiting' ||
      parseTimestamp(snapshot.updatedAt).getTime() <=
        parseTimestamp(retained.snapshot.updatedAt).getTime()
    ) {
      return retained;
    }
  }
  return {
    snapshot,
    details:
      snapshot.status === 'happy' || snapshot.status === 'empty'
        ? details
        : emptyHomeWidgetDetails(),
  };
}

/**
 * Native Home refreshes are built by the server at revision 1 while local
 * publisher frames advance a monotonic device revision, so revisions are not
 * comparable across the two writers. Decide staleness on `updatedAt` first and
 * fall back to the revision/timestamp rules only for an exact timestamp tie.
 */
function shouldDiscardPersistedSnapshot(
  incoming: GlanceableAgentsSnapshot,
  current: GlanceableAgentsSnapshot
): boolean {
  const incomingAt = parseTimestamp(incoming.updatedAt).getTime();
  const currentAt = parseTimestamp(current.updatedAt).getTime();
  if (Number.isFinite(incomingAt) && Number.isFinite(currentAt) && incomingAt !== currentAt) {
    return incomingAt < currentAt;
  }
  return shouldDiscardGlanceableRevision(incoming, current);
}

/**
 * Mirror a generic glanceable snapshot into the canonical Home record. A
 * Home-shaped snapshot updates the Home snapshot, while a non-Home status
 * (waiting, stale, expired) keeps the retained Home record and stores the
 * generic snapshot beside it only when the two differ.
 */
export function persistGlanceableSnapshot(snapshot: GlanceableAgentsSnapshot): void {
  const homeAccepted =
    snapshot.status === 'happy' ||
    snapshot.status === 'empty' ||
    isTerminalGlanceableStatus(snapshot.status);
  if (homeAccepted) {
    const terminal = isTerminalGlanceableStatus(snapshot.status);
    if (
      !terminal &&
      lastData !== null &&
      lastData.snapshot.scopeKey === snapshot.scopeKey &&
      lastData.snapshot.revision === snapshot.revision &&
      lastData.snapshot.status === snapshot.status
    ) {
      // The Home writer already recorded this frame, possibly with a
      // confirmed fetch timestamp the generic frame does not carry.
      mirror(lastData);
      return;
    }
    const sameScope =
      lastData !== null && lastData.snapshot.scopeKey === snapshot.scopeKey && !terminal;
    if (
      sameScope &&
      lastData !== null &&
      shouldDiscardPersistedSnapshot(snapshot, lastData.snapshot)
    ) {
      // A stale generic replay must not replace a newer Home record recorded by
      // a native refresh the persist sink never saw.
      return;
    }
    mirror({
      snapshot,
      details: sameScope && lastData !== null ? lastData.details : emptyHomeWidgetDetails(),
    });
    return;
  }
  if (lastData === null) {
    mirror({ snapshot, details: emptyHomeWidgetDetails() });
    return;
  }
  if (
    lastData.snapshot.scopeKey === snapshot.scopeKey &&
    shouldDiscardPersistedSnapshot(snapshot, lastData.snapshot)
  ) {
    // Keep the newer retained Home snapshot rather than attaching an older
    // generic frame that the next restore would prefer.
    return;
  }
  mirror(
    sameSnapshot(snapshot, lastData.snapshot)
      ? lastData
      : { snapshot: lastData.snapshot, details: lastData.details, glanceableSnapshot: snapshot }
  );
}

/**
 * The process-local half of the restore fence. Once this process wrote or
 * cleared the record, or already holds Home data, a persisted read cannot win,
 * so callers that would start one alongside other cold-start work can skip it.
 */
export function shouldReadHomeWidgetDataForRestore(): boolean {
  return !writtenInProcess && lastData === null;
}

function canRestoreHomeWidgetData(scopeKey: string | null): boolean {
  return (
    shouldReadHomeWidgetDataForRestore() && scopeKey !== null && !scopeKey.startsWith('terminal:')
  );
}

export type HomeWidgetDataRestore = {
  readonly startedAtEpoch: number;
  readonly read: ReturnType<typeof readGatedValueForUpdate>;
};

/**
 * Start the persisted Home-widget read, capturing the live-write epoch first.
 * Callers that run other reads at the same time pass the result to
 * `applyHomeWidgetDataRestore` once the scope and snapshot fences are known.
 */
export function readHomeWidgetDataForRestore(): HomeWidgetDataRestore {
  return {
    startedAtEpoch: epoch,
    // A device that has not been unlocked since boot, and a read that failed,
    // both read as unreadable rather than as no record: the Home surface draws
    // from memory until a confirmed fetch mirrors a new one.
    read: readGatedValueForUpdate(store, HOME_WIDGET_DATA_KEY),
  };
}

/** A scope fence and live-write epoch prevent restores from resurrecting private data. */
export async function applyHomeWidgetDataRestore(
  scopeKey: string | null,
  restore: HomeWidgetDataRestore
): Promise<void> {
  if (!canRestoreHomeWidgetData(scopeKey)) {
    return;
  }
  const read = await restore.read;
  if (read.status === 'unreadable' || read.value === null || epoch !== restore.startedAtEpoch) {
    return;
  }
  const stored = parseStoredHomeWidgetRecord(read.value);
  if (
    stored === null ||
    stored.snapshot.scopeKey !== scopeKey ||
    (stored.snapshot.status !== 'happy' &&
      stored.snapshot.status !== 'empty' &&
      stored.snapshot.status !== 'privacy')
  ) {
    return;
  }
  lastData = { snapshot: stored.snapshot, details: stored.details };
  details = stored.details;
  version += 1;
  changed();
}

/** A scope fence and live-write epoch prevent restores from resurrecting private data. */
export async function restoreHomeWidgetData(scopeKey: string | null): Promise<void> {
  if (!canRestoreHomeWidgetData(scopeKey)) {
    return;
  }
  await applyHomeWidgetDataRestore(scopeKey, readHomeWidgetDataForRestore());
}

export function hasSameHomeWidgetDetails(a: HomeWidgetDetails, b: HomeWidgetDetails): boolean {
  return (
    a.primaryTitle === b.primaryTitle &&
    a.waitingAgents.length === b.waitingAgents.length &&
    a.waitingAgents.every((row, index) => {
      const other = b.waitingAgents[index];
      return row.title === other?.title && row.kind === other.kind;
    }) &&
    a.scheduledAgents.length === b.scheduledAgents.length &&
    a.scheduledAgents.every((row, index) => {
      const other = b.scheduledAgents[index];
      return row.title === other?.title && row.scheduledAt === other.scheduledAt;
    })
  );
}

export function _setHomeWidgetStoreForTests(next: GatedSecureStore | null): void {
  storeForTests = next;
}

/** Settle the mirror chain so a case can assert what landed on disk. */
export async function _flushHomeWidgetMirrorForTests(): Promise<void> {
  if (mirrorWriter.status === 'running') {
    await mirrorWriter.promise;
  }
}

export function _resetHomeWidgetDataForTests(): void {
  epoch += 1;
  version += 1;
  writtenInProcess = false;
  mirrorGeneration += 1;
  mirrorWriter = { status: 'idle' };
  mirrorState = { status: 'unknown' };
  lastData = null;
  details = emptyHomeWidgetDetails();
  confirmedAt = null;
  storeForTests = null;
  listeners.clear();
}
