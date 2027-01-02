/* eslint-disable max-lines -- the mirror engine owns the atomic index, repair walk, and failed-clear fence as one cohesive unit */
import { Directory, File } from 'expo-file-system';
import { z } from 'zod';

import { captureTelemetry } from '@/lib/telemetry/error-sink';

import ARTIFACT_MIRROR_CONTRACT from '../../../plugins/artifact-mirror-contract.json';
import { artifactMirrorRoot } from './artifact-mirror-paths';
import { clearMirrorVerifications } from './artifact-mirror-verification';
import {
  type ArtifactMirrorManifest,
  type ArtifactMirrorSession,
  parseArtifactMirrorManifest,
  serializeArtifactMirrorManifest,
} from './artifact-mirror-manifest';
import { isArtifactsProviderFenced, setArtifactsProviderFenced } from './artifact-provider-native';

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
export const ARTIFACT_MIRROR_MANIFEST_FILE_NAME = ARTIFACT_MIRROR_CONTRACT.manifestFileName;

/** Folder holding one directory per session. */
export const ARTIFACT_MIRROR_SESSIONS_DIR_NAME = ARTIFACT_MIRROR_CONTRACT.sessionsDirectoryName;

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
  sessionFiles: ReadonlyMap<string, string>;
};

/**
 * Last snapshot that completed a full walk for each mirror root. The cache is
 * bounded by root count; time and run-count limits force a periodic repair.
 */
const mirrorVerifications = new Map<string, MirrorVerification>();

/**
 * Mirror roots whose deletion failed, plus a flag for when the root URI could
 * not even be read, so readers stay fenced until a complete snapshot replaces
 * the tree or a subsequent clear succeeds for a resolved root.
 */
const fencedMirrorRoots = new Set<string>();
let unknownMirrorRootFenced = false;

function setMirrorFence(rootUri: string | null): void {
  if (rootUri === null) {
    unknownMirrorRootFenced = true;
  } else {
    fencedMirrorRoots.add(rootUri);
  }
  try {
    setArtifactsProviderFenced(true);
  } catch {
    // The native module may be absent or its context torn down; the JS fence
    // still withholds reads here.
  }
}

function clearMirrorFence(rootUri: string | null): void {
  if (rootUri !== null) {
    fencedMirrorRoots.delete(rootUri);
  }
  unknownMirrorRootFenced = false;
  if (fencedMirrorRoots.size > 0) {
    return;
  }
  try {
    setArtifactsProviderFenced(false);
  } catch {
    // The native module may be absent or its context torn down.
  }
}

function isMirrorFenced(rootUri: string | null): boolean {
  if (unknownMirrorRootFenced) {
    return true;
  }
  if (rootUri !== null && fencedMirrorRoots.has(rootUri)) {
    return true;
  }
  try {
    return isArtifactsProviderFenced();
  } catch {
    return true;
  }
}

function rememberVerification(
  rootUri: string,
  verification: Omit<MirrorVerification, 'skippedRuns'>
): void {
  mirrorVerifications.delete(rootUri);
  mirrorVerifications.set(rootUri, { ...verification, skippedRuns: 0 });
  while (mirrorVerifications.size > MAX_CACHED_MIRROR_ROOTS) {
    const oldest = mirrorVerifications.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    mirrorVerifications.delete(oldest);
  }
}

/**
 * Stable signature of one session's file-id set, so a manifest-only change does
 * not walk session folders whose files did not change.
 */
function sessionFileSignature(session: ArtifactMirrorSession): string {
  const fileIds = new Set<string>();
  for (const file of session.files) {
    fileIds.add(file.id);
  }
  return [...fileIds].sort().join('\0');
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

/** The on-disk index together with the exact bytes it was parsed from. */
export type ArtifactMirrorReadSnapshot = { bytes: string; manifest: ArtifactMirrorManifest };

/**
 * The mirror's index and its bytes, or `null` when there is none (or it cannot
 * be read). Reads `manifest.json` once.
 */
export function readArtifactMirrorSnapshot(): ArtifactMirrorReadSnapshot | null {
  const root = artifactMirrorRoot();
  if (root === null) {
    return null;
  }
  let rootUri: string | null = null;
  try {
    rootUri = root.uri;
  } catch {
    rootUri = null;
  }
  if (isMirrorFenced(rootUri)) {
    return null;
  }
  try {
    const manifestFile = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
    if (!manifestFile.exists) {
      return null;
    }
    const bytes = manifestFile.textSync();
    const manifest = parseArtifactMirrorManifest(bytes);
    return manifest === null ? null : { bytes, manifest };
  } catch {
    return null;
  }
}

/**
 * The mirror's index, or `null` when there is none (or it cannot be read).
 */
export function readArtifactMirror(): ArtifactMirrorManifest | null {
  return readArtifactMirrorSnapshot()?.manifest ?? null;
}

/**
 * The snapshot with every session and file that cannot name a mirror entry
 * filtered out, so the index never lists an entry the tree cannot hold.
 */
export function safeArtifactMirrorManifest(
  manifest: ArtifactMirrorManifest
): ArtifactMirrorManifest {
  const isSafe = (id: string) => isSafeMirrorPathSegment(id) && isMirrorEntryName(id);
  const sessions = manifest.sessions
    .filter(session => isSafe(session.id))
    .map(({ id, title, updatedAt, files }) => ({
      id,
      title,
      updatedAt,
      files: files.filter(file => isSafe(file.id)),
    }));
  return { ...manifest, sessions };
}

/**
 * Whether `value` can be used as one literal path segment inside the mirror.
 * Empty names, the parent/current directory aliases, separators, NUL bytes,
 * percent signs (which some URI readers decode), and URI delimiters that end
 * the path component are refused so an id cannot address anything outside its
 * own folder.
 */
export function isSafeMirrorPathSegment(value: string): boolean {
  if (value.length === 0 || value === '.' || value === '..') {
    return false;
  }
  return !/[/\\\0%?#]/u.test(value);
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

export type ArtifactMirrorApplyOptions = {
  forceRepair?: boolean;
  /** Canonical serialized bytes of the safe manifest, when already built. */
  bytes?: string;
  /** Bytes already read from `manifest.json`, or `null` when absent/unreadable. */
  currentBytes?: string | null;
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
  options: ArtifactMirrorApplyOptions = {}
): boolean {
  const root = artifactMirrorRoot();
  if (root === null) {
    return false;
  }
  let rootUri: string | null = null;
  try {
    rootUri = root.uri;
    const safeManifest = safeArtifactMirrorManifest(manifest);
    const bytes = options.bytes ?? serializeArtifactMirrorManifest(safeManifest);
    const sessionsDirectory = new Directory(root, ARTIFACT_MIRROR_SESSIONS_DIR_NAME);
    const manifestFile = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
    const now = Date.now();
    const cached = mirrorVerifications.get(rootUri);
    const mirrorPresent = root.exists && sessionsDirectory.exists && manifestFile.exists;
    const withinRepairWindow =
      cached !== undefined &&
      now >= cached.verifiedAt &&
      now - cached.verifiedAt < ARTIFACT_MIRROR_REPAIR_INTERVAL_MS &&
      cached.skippedRuns < ARTIFACT_MIRROR_REPAIR_RUN_INTERVAL;
    if (options.forceRepair !== true && cached?.bytes === bytes) {
      if (withinRepairWindow && mirrorPresent) {
        cached.skippedRuns += 1;
        return false;
      }
    } else if (
      options.forceRepair !== true &&
      cached !== undefined &&
      withinRepairWindow &&
      mirrorPresent
    ) {
      const nextSessionFiles = new Map<string, string>();
      const dirtySessions: ArtifactMirrorSession[] = [];
      for (const session of safeManifest.sessions) {
        const signature = sessionFileSignature(session);
        nextSessionFiles.set(session.id, signature);
        if (cached.sessionFiles.get(session.id) !== signature) {
          dirtySessions.push(session);
        }
      }

      let repaired = ensureDirectory(root);
      repaired = ensureDirectory(sessionsDirectory) || repaired;
      let complete = true;
      for (const session of dirtySessions) {
        const sessionDirectory = new Directory(sessionsDirectory, session.id);
        repaired = ensureDirectory(sessionDirectory) || repaired;
        const pruned = pruneStaleEntries(
          sessionDirectory,
          new Set(session.files.map(file => file.id))
        );
        repaired = pruned.pruned || repaired;
        complete = complete && pruned.complete;
      }
      for (const removedSessionId of cached.sessionFiles.keys()) {
        if (!nextSessionFiles.has(removedSessionId)) {
          const removed = removeSessionDirectory(sessionsDirectory, removedSessionId);
          repaired = removed.repaired || repaired;
          complete = complete && removed.complete;
        }
      }

      writeManifest(root, bytes, options.currentBytes);
      if (complete) {
        mirrorVerifications.set(rootUri, {
          bytes,
          verifiedAt: cached.verifiedAt,
          skippedRuns: cached.skippedRuns + 1,
          sessionFiles: nextSessionFiles,
        });
        clearMirrorFence(rootUri);
      } else {
        mirrorVerifications.delete(rootUri);
      }
      if (repaired || !complete) {
        clearMirrorVerifications();
      }
      return repaired;
    }

    let repaired = ensureDirectory(root);
    repaired = ensureDirectory(sessionsDirectory) || repaired;
    let complete = true;

    // The index lists exactly the folders below, so a reader never finds a session
    // whose id could not name one.
    const liveSessionIds = new Set<string>();
    const sessionFiles = new Map<string, string>();
    for (const session of safeManifest.sessions) {
      const sessionDirectory = new Directory(sessionsDirectory, session.id);
      repaired = ensureDirectory(sessionDirectory) || repaired;
      liveSessionIds.add(session.id);
      sessionFiles.set(session.id, sessionFileSignature(session));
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
    writeManifest(root, bytes, options.currentBytes);
    if (complete) {
      rememberVerification(rootUri, { bytes, verifiedAt: now, sessionFiles });
      clearMirrorFence(rootUri);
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
  let root: Directory | null = null;
  let rootUri: string | null = null;
  try {
    root = artifactMirrorRoot();
    rootUri = root?.uri ?? null;
    if (root?.exists) {
      root.delete();
    }
    clearMirrorFence(rootUri);
  } catch (error) {
    setMirrorFence(rootUri);
    // On older native binaries that lack the clear fence bridge, removing the
    // index directly still blinds the provider when only a session entry
    // blocked the recursive delete.
    if (root !== null) {
      try {
        const manifestFile = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
        if (manifestFile.exists) {
          manifestFile.delete();
        }
      } catch {
        // Best effort: the fence and telemetry still apply.
      }
    }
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
 */
function writeManifest(root: Directory, bytes: string, currentBytes?: string | null): void {
  const target = new File(root, ARTIFACT_MIRROR_MANIFEST_FILE_NAME);
  const unchanged =
    currentBytes === undefined
      ? target.exists && target.textSync() === bytes
      : currentBytes === bytes && target.exists;
  if (unchanged) {
    return;
  }

  const part = new File(root, MANIFEST_PART_FILE_NAME);
  part.writeSync(bytes);
  part.moveSync(target, { overwrite: true });
}

type RemovedSessionOutcome = { complete: boolean; repaired: boolean };

function removeSessionDirectory(
  sessionsDirectory: Directory,
  sessionId: string
): RemovedSessionOutcome {
  const sessionDirectory = new Directory(sessionsDirectory, sessionId);
  if (!sessionDirectory.exists) {
    return { complete: true, repaired: false };
  }
  try {
    sessionDirectory.delete();
    return { complete: true, repaired: true };
  } catch {
    return { complete: false, repaired: false };
  }
}

type PruneOutcome = { complete: boolean; pruned: boolean };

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
