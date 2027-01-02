import { captureTelemetry } from '@/lib/telemetry/error-sink';

import { artifactMirrorRoot } from './artifact-mirror-paths';
import { clearMirrorVerifications } from './artifact-mirror-verification';

/** Most mirror roots whose last verified snapshot is remembered. */
export const MAX_CACHED_MIRROR_ROOTS = 8;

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
export const mirrorVerifications = new Map<string, MirrorVerification>();

export function rememberVerification(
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

function deleteArtifactMirror(): void {
  mirrorVerifications.clear();
  clearMirrorVerifications();
  const root = artifactMirrorRoot();
  if (root?.exists) {
    root.delete();
  }
}

function reportArtifactMirrorClearFailure(error: unknown): void {
  captureTelemetry({
    error,
    level: 'warning',
    tags: { 'error.subsystem': 'artifact-mirror', 'error.operation': 'clear' },
  });
}

/**
 * Delete the whole mirror. Best effort: a missing or undeletable mirror never
 * throws, because sign-out must not block on cache hygiene.
 */
export function clearArtifactMirror(): void {
  try {
    deleteArtifactMirror();
  } catch (error) {
    reportArtifactMirrorClearFailure(error);
  }
}

/**
 * Delete the whole mirror, reporting and rethrowing a delete the container
 * refuses so the account boundary can refuse to publish over an uncleared
 * mirror.
 */
export function clearArtifactMirrorStrict(): void {
  try {
    deleteArtifactMirror();
  } catch (error) {
    reportArtifactMirrorClearFailure(error);
    throw error;
  }
}
