import { Directory, File } from 'expo-file-system';
import { z } from 'zod';

import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { artifactMirrorRoot } from './artifact-mirror-paths';
import { clearMirrorVerifications } from './artifact-mirror-verification';
import {
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
  parseArtifactMirrorManifest,
  serializeArtifactMirrorManifest,
} from './artifact-mirror-manifest';

/**
 * The read-only mirror of the signed-in user's agent artifacts, laid out for
 * the platform file browser:
 *
 * ```
 * artifacts/
 *   manifest.json            the index, written last
 *   sessions/<sessionId>/<fileId>
 * ```
 *
 * A session folder exists even when the session has no files yet: that is the
 * empty-folder state a file browser shows. `manifest.json` is the only index —
 * a reader that fails to take it in simply shows the previous snapshot.
 */

/** Index at the mirror root. */
export const ARTIFACT_MIRROR_MANIFEST_FILE_NAME = 'manifest.json';

/** Folder holding one directory per session. */
export const ARTIFACT_MIRROR_SESSIONS_DIR_NAME = 'sessions';

/** Index name while it is being written, before the atomic rename. */
const MANIFEST_PART_FILE_NAME = `${ARTIFACT_MIRROR_MANIFEST_FILE_NAME}.part`;

/** Most mirror roots whose last verified snapshot is remembered. */
export const MAX_CACHED_MIRROR_ROOTS = 8;

/**
 * How long an unchanged snapshot may skip the full repair walk. Well above the
 * sync interval so intervening unchanged runs actually skip the walk.
 */
export const ARTIFACT_MIRROR_REPAIR_INTERVAL_MS = 60 * 60 * 1000;

/** How many unchanged runs may skip the full repair walk before repairing. */
export const ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL = 100;

type MirrorVerification = {
  bytes: string;
  verifiedAt: number;
  skippedRuns: number;
};

/**
 * Last snapshot that completed a full walk for each mirror root. The cache is
 * bounded by root count; time and run-count limits force a periodic repair.
 */
const mirrorVerifications = new Map<string, MirrorVerification>();

function rememberVerification(rootUri: string, bytes: string, verifiedAt: number): void {
  mirrorVerifications.delete(rootUri);
  mirrorVerifications.set(rootUri, { bytes, verifiedAt, skippedRuns: 0 });
  while (mirrorVerifications.size > MAX_CACHED_MIRROR_ROOTS) {
    const oldest = mirrorVerifications.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    mirrorVerifications.delete(oldest);
  }
}

/**
 * One path segment the mirror may create: no separator, no dot segment, and
 * short enough to leave room for a staging suffix.
 */
const mirrorEntryNameSchema = z.string().regex(/^(?!\.{1,2}$)[\w.-]{1,240}$/u);

/**
 * Whether a session or artifact id can name an entry of the mirror. Both ids
 * come from stored history, so one that could leave its folder names nothing.
 */
export function isMirrorEntryName(id: string): boolean {
  return mirrorEntryNameSchema.safeParse(id).success;
}

/** The parsed index and the exact bytes read from `manifest.json`. */
export type ArtifactMirrorDocument = {
  manifest: ArtifactMirrorManifest;
  bytes: string;
};

/**
 * Read the mirror's index once, returning both the parsed manifest and the raw
 * bytes so callers can pass the bytes on instead of reading the file again.
 */
export function readArtifactMirrorDocument(): ArtifactMirrorDocument | null {
  const root = artifactMirrorRoot();
  if (root === null) {
    return null;
  }
  try {
    const manifestFile = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
    if (!manifestFile.exists) {
      return null;
    }
    const bytes = manifestFile.textSync();
    const manifest = parseArtifactMirrorManifest(bytes);
    return manifest === null ? null : { manifest, bytes };
  } catch {
    return null;
  }
}

/**
 * The mirror's index, or `null` when there is none (or it cannot be read).
 */
export function readArtifactMirror(): ArtifactMirrorManifest | null {
  return readArtifactMirrorDocument()?.manifest ?? null;
}

/**
 * Drop sessions and files whose ids cannot name a directory or file inside the
 * mirror. The result carries only the fields the canonical serializer emits.
 */
export function sanitizeArtifactMirrorManifest(
  manifest: ArtifactMirrorManifest
): ArtifactMirrorManifest {
  const sessions: ArtifactMirrorSession[] = [];
  for (const session of manifest.sessions) {
    if (isSafeMirrorPathSegment(session.id) && isMirrorEntryName(session.id)) {
      sessions.push({
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        files: session.files
          .filter(file => isSafeMirrorPathSegment(file.id) && isMirrorEntryName(file.id))
          .map(file => ({
            id: file.id,
            name: file.name,
            mime: file.mime,
            size: file.size,
          })),
      });
    }
  }
  return { version: manifest.version, updatedAt: manifest.updatedAt, sessions };
}

/**
 * Whether `value` can be used as one literal path segment inside the mirror.
 * Empty names, the parent/current directory aliases, separators, NUL bytes,
 * percent signs (which some URI readers decode), and URI delimiters that end
 * the path component are refused so an id cannot address anything outside its
 * own folder.
 */
export function isSafeMirrorPathSegment(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    !value.includes('%') &&
    !value.includes('?') &&
    !value.includes('#')
  );
}

/**
 * The folder the mirror keeps for `sessionId`, whether or not it exists yet.
 * `null` when this platform has no browsable container, or when `sessionId` is
 * not a safe single path segment.
 */
export function mirrorSessionDir(sessionId: string): Directory | null {
  if (!isSafeMirrorPathSegment(sessionId)) {
    return null;
  }
  const root = artifactMirrorRoot();
  if (root === null || !isMirrorEntryName(sessionId)) {
    return null;
  }
  return new Directory(root, ARTIFACT_MIRROR_SESSIONS_DIR_NAME, sessionId);
}

export type ApplyArtifactSnapshotOptions = {
  forceRepair?: boolean;
  /**
   * Canonical bytes of `manifest` when the caller already sanitized and
   * serialized it, avoiding a duplicate serialization.
   */
  preparedBytes?: string;
  /**
   * Raw `manifest.json` bytes the caller already read this run, or `null` when
   * the index was absent or unparseable. When supplied, the write guard uses
   * them instead of reading the index synchronously a second time.
   */
  existingBytes?: string | null;
};

/**
 * Bring the mirror in line with `manifest`: create a folder for every session,
 * prune the folders and files the snapshot dropped, then write the index last
 * so a reader never sees an index for files that are not there yet.
 *
 * Reports whether it changed the tree in a way the index bytes cannot show: a
 * directory it had to create, or an entry it pruned. The caller announces that
 * repair, because the index it builds from the same snapshot can be byte-for-byte
 * identical while the tree moved underneath it -- a session with no files
 * publishes an empty list, so a folder the platform file browser deleted is
 * re-created without the listing changing, and a crashed run's staging file is
 * pruned the same way. Without the report an open browser would keep showing the
 * deleted folder until something else happened to refresh it.
 *
 * Idempotent: applying the same snapshot twice leaves both the tree and the
 * index bytes untouched, and the second apply reports `false`. Best effort: the
 * mirror is derived data, so a filesystem failure must never reach the sync that
 * called it; a snapshot that stopped partway still moved the tree, and reports
 * `true` for it.
 */
export function applyArtifactSnapshot(
  manifest: ArtifactMirrorManifest,
  options: ApplyArtifactSnapshotOptions = {}
): boolean {
  const root = artifactMirrorRoot();
  if (root === null) {
    return false;
  }
  let rootUri: string | null = null;
  try {
    rootUri = root.uri;
    const safeManifest = sanitizeArtifactMirrorManifest(manifest);
    const bytes = options.preparedBytes ?? serializeArtifactMirrorManifest(safeManifest);
    const sessionsDirectory = new Directory(root, ARTIFACT_MIRROR_SESSIONS_DIR_NAME);
    const manifestFile = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
    const now = Date.now();
    const cached = mirrorVerifications.get(rootUri);
    if (
      options.forceRepair !== true &&
      cached?.bytes === bytes &&
      now >= cached.verifiedAt &&
      now - cached.verifiedAt < ARTIFACT_MIRROR_REPAIR_INTERVAL_MS &&
      cached.skippedRuns < ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL &&
      root.exists &&
      sessionsDirectory.exists &&
      manifestFile.exists
    ) {
      cached.skippedRuns += 1;
      return false;
    }

    let repaired = ensureDirectory(root);
    repaired = ensureDirectory(sessionsDirectory) || repaired;
    let complete = true;

    // The index lists exactly the folders below, so a reader never finds a session
    // whose id could not name one.
    const liveSessionIds = new Set<string>();
    for (const session of safeManifest.sessions) {
      const sessionDirectory = new Directory(sessionsDirectory, session.id);
      repaired = ensureDirectory(sessionDirectory) || repaired;
      liveSessionIds.add(session.id);
      const pruned = pruneStaleEntries(
        sessionDirectory,
        new Set(session.files.map(file => file.id))
      );
      repaired = pruned.pruned || repaired;
      complete = complete && pruned.complete;
    }

    const prunedSessions = pruneStaleEntries(sessionsDirectory, liveSessionIds);
    repaired = prunedSessions.pruned || repaired;
    complete = complete && prunedSessions.complete;
    writeManifest(root, bytes, options.existingBytes);
    if (complete) {
      rememberVerification(rootUri, bytes, now);
    } else {
      mirrorVerifications.delete(rootUri);
    }
    if (repaired || !complete) {
      clearMirrorVerifications();
    }
    return repaired;
  } catch {
    if (rootUri !== null) {
      mirrorVerifications.delete(rootUri);
    }
    clearMirrorVerifications();
    // Derived data: the next sync rebuilds it. Never throw into the caller, and
    // a partially applied snapshot is still a tree change to announce.
    return true;
  }
}

/**
 * Delete the whole mirror. Best effort: a missing or undeletable mirror never
 * throws, because sign-out must not block on cache hygiene.
 */
export function clearArtifactMirror(): void {
  mirrorVerifications.clear();
  clearMirrorVerifications();
  try {
    const root = artifactMirrorRoot();
    if (root?.exists) {
      root.delete();
    }
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
    });
  }
}

/**
 * Write the index through `manifest.json.part` and rename it into place, so a
 * reader holding `manifest.json` never sees a half-written document. An
 * unchanged index is left alone, keeping the bytes (and the mtime) identical.
 * A caller that already read `manifest.json` passes those bytes so the guard
 * avoids a second synchronous read; `undefined` keeps the direct read.
 */
function writeManifest(root: Directory, bytes: string, existingBytes?: string | null): void {
  const target = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
  if (existingBytes === undefined) {
    if (target.exists && target.textSync() === bytes) {
      return;
    }
  } else if (existingBytes === bytes && target.exists) {
    return;
  }

  const part = new File(root, MANIFEST_PART_FILE_NAME);
  part.writeSync(bytes);
  part.moveSync(target, { overwrite: true });
}

type PruneOutcome = {
  complete: boolean;
  pruned: boolean;
};

function pruneStaleEntries(directory: Directory, liveNames: ReadonlySet<string>): PruneOutcome {
  let complete = true;
  let pruned = false;
  try {
    if (!directory.exists) {
      return { complete: false, pruned };
    }
    for (const entry of directory.list()) {
      if (!liveNames.has(entry.name)) {
        try {
          entry.delete();
          pruned = true;
        } catch {
          // One entry the filesystem refuses to delete must not stop the index
          // write, so it stays for the next run.
          complete = false;
        }
      }
    }
  } catch {
    // A folder the filesystem will not even list, or a path that is not one,
    // must not hold the index back either: whatever sits there stays for the
    // next run.
    complete = false;
  }
  return { complete, pruned };
}

/**
 * Create `directory` when it is missing, reporting whether this call was what
 * created it. The exists check is what turns the idempotent create into a repair
 * report: a directory that is already there moves nothing. `idempotent` stays on
 * for the race with another writer, where a create that finds the directory does
 * no harm -- over-reporting a repair only costs one extra refresh.
 */
function ensureDirectory(directory: Directory): boolean {
  if (directory.exists) {
    return false;
  }
  directory.create({ idempotent: true, intermediates: true });
  return true;
}
