import {
  GLANCEABLE_SNAPSHOT_EXPIRY_MS,
  type GlanceableAgentsSnapshot,
  glanceableAgentsSnapshotShape,
  type GlanceableAgentsSnapshotStatus,
  isTerminalGlanceableStatus,
  NO_GLANCEABLE_WORK,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { parseTimestamp } from '@kilocode/app-shared/utils';

/**
 * Pure snapshot transforms shared by the publisher and the side effects that
 * reason about a previous snapshot (cleanup, view props). Kept out of
 * `publisher.ts` so that state machine stays within the module size limit.
 */

/** Advance the status and revision without renewing stale data's lifetime. */
export function withStatus(
  snapshot: GlanceableAgentsSnapshot,
  status: GlanceableAgentsSnapshotStatus,
  now: number
): GlanceableAgentsSnapshot {
  if (status === 'stale') {
    if (isTerminalGlanceableStatus(snapshot.status)) {
      return snapshot;
    }
    const expired =
      snapshot.status === 'expired' || now >= parseTimestamp(snapshot.expiresAt).getTime();
    return {
      ...snapshot,
      revision: snapshot.revision + 1,
      status: expired ? 'expired' : 'stale',
      ...(expired ? NO_GLANCEABLE_WORK : {}),
    };
  }
  const updatedAt = new Date(now).toISOString();
  return {
    ...snapshot,
    revision: snapshot.revision + 1,
    updatedAt,
    expiresAt: new Date(now + GLANCEABLE_SNAPSHOT_EXPIRY_MS).toISOString(),
    status,
  };
}

type SnapshotKey = keyof GlanceableAgentsSnapshot;

const SNAPSHOT_KEYS = Object.keys(glanceableAgentsSnapshotShape) as SnapshotKey[];
const SNAPSHOT_FRAME_KEYS: ReadonlySet<SnapshotKey> = new Set<SnapshotKey>([
  'schemaVersion',
  'revision',
  'updatedAt',
  'expiresAt',
  'scopeKey',
  'accountEpoch',
  'organizationBound',
]);

const GLANCEABLE_CONTENT_KEYS = SNAPSHOT_KEYS.filter(key => !SNAPSHOT_FRAME_KEYS.has(key));

function sameSnapshotFields(
  a: GlanceableAgentsSnapshot,
  b: GlanceableAgentsSnapshot,
  keys: readonly SnapshotKey[]
): boolean {
  return keys.every(key => ((a[key] ?? null) as unknown) === ((b[key] ?? null) as unknown));
}
// Covers every field of the shared schema; absent optional fields compare as null.
export function sameGlanceableSnapshot(
  a: GlanceableAgentsSnapshot,
  b: GlanceableAgentsSnapshot
): boolean {
  return sameSnapshotFields(a, b, SNAPSHOT_KEYS);
}

/**
 * True when two snapshot + newest-title pairs would draw the same native
 * surface. Compares the user-visible fields only — every schema field except
 * the frame fields, plus the title the widget draws from the surface extras —
 * so a tray write whose only difference is `revision`/`updatedAt` does not
 * re-render the widget or update the ongoing notification / Live Activity.
 */
export function hasSameGlanceableContent(
  a: { snapshot: GlanceableAgentsSnapshot; newestSessionTitle: string | null },
  b: { snapshot: GlanceableAgentsSnapshot; newestSessionTitle: string | null }
): boolean {
  return (
    sameSnapshotFields(a.snapshot, b.snapshot, GLANCEABLE_CONTENT_KEYS) &&
    a.newestSessionTitle === b.newestSessionTitle
  );
}
