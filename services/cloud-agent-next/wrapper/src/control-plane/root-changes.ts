import type { SnapshotFileDiff } from '@kilocode/sdk/v2';
import {
  MAX_WORKTREE_SNAPSHOT_BYTES,
  isValidatedWorktreeSnapshotCapture,
  jsonStringUtf8ByteLength,
  jsonUtf8ByteLength,
  validateWorktreeSnapshotCapture,
  worktreeChangesBaseRef,
  worktreeSnapshotCaptureSchema,
  type SessionGitSummaryPayload,
  type ValidatedWorktreeSnapshotCapture,
  type WorktreeFileRecord,
  type WorktreeSnapshotCapture,
} from '../../../src/shared/worktree-changes-wire.js';
import { pathBelowCwd } from '../../../src/shared/environment-workspace.js';
import {
  MAX_WORKTREE_REPOSITORIES,
  type GroupedWorktreeSnapshot,
} from '../../../src/shared/worktree-groups.js';
import { omittedRecord } from '../control/worktree-changes.js';
import { WorktreeFileCaptureError } from '../control/worktree-file-capture.js';
import { isEnvironmentRoot, type RouteRoot } from './workspace-roots.js';

/**
 * The comparison ref of one root. A root on a branch somebody requested compares
 * with that branch on the remote. A root on the generated branch compares with
 * the repository's default branch, which the capture resolves when it gets no
 * ref. A synthetic review ref is not a remote branch, so it also gets the default.
 */
export function rootBaseRef(root: RouteRoot): string | undefined {
  const { requestedBranch } = root;
  if (requestedBranch === undefined || requestedBranch.startsWith('refs/')) return undefined;
  return worktreeChangesBaseRef(requestedBranch);
}

export type CaptureRoot = (
  directory: string,
  payload: SessionGitSummaryPayload
) => Promise<WorktreeSnapshotCapture | ValidatedWorktreeSnapshotCapture>;

export const ROOT_CAPTURE_CONCURRENCY = 4;

export class WorktreeSnapshotCaptureValidationError extends Error {
  constructor(message = 'Invalid worktree snapshot capture') {
    super(message);
    this.name = 'WorktreeSnapshotCaptureValidationError';
  }
}

const GROUPED_ENVELOPE_BYTES = 19;
const GROUP_SHELL_BYTES = 41;
const CAPTURE_SHELL_BYTES = 23;
const RECOVERY_FIELD_BYTES = 12;

function captureShellBytesWithBytes(
  capture: Pick<WorktreeSnapshotCapture, 'files' | 'recovery'>,
  summaryBytes: number,
  recoveryBytes: number | undefined
): number {
  let bytes = CAPTURE_SHELL_BYTES + summaryBytes;
  if (capture.recovery !== undefined) {
    bytes += RECOVERY_FIELD_BYTES + (recoveryBytes ?? jsonUtf8ByteLength(capture.recovery));
  }
  if (capture.files.length > 1) bytes += capture.files.length - 1;
  return bytes;
}

function groupShellBytes(
  directory: string,
  repoFullName: string,
  capture: Pick<WorktreeSnapshotCapture, 'summary' | 'files' | 'recovery'>
): number {
  return groupShellBytesWithBytes(
    directory,
    repoFullName,
    capture,
    jsonUtf8ByteLength(capture.summary),
    capture.recovery === undefined ? undefined : jsonUtf8ByteLength(capture.recovery)
  );
}

function groupShellBytesWithBytes(
  directory: string,
  repoFullName: string,
  capture: Pick<WorktreeSnapshotCapture, 'files' | 'recovery'>,
  summaryBytes: number,
  recoveryBytes: number | undefined
): number {
  return (
    GROUP_SHELL_BYTES +
    jsonStringUtf8ByteLength(directory) +
    jsonStringUtf8ByteLength(repoFullName) +
    captureShellBytesWithBytes(capture, summaryBytes, recoveryBytes)
  );
}

/** A lower bound on a record's JSON bytes that reads large payloads in O(1). */
function rawRecordPayloadLowerBound(record: WorktreeFileRecord): number {
  let bytes = 0;
  if (record.diff.status === 'available') bytes += record.diff.patch.length;
  if (record.content.status === 'available') bytes += record.content.text.length;
  return bytes;
}

type BudgetActiveRecord = {
  groupIndex: number;
  fileIndex: number;
  delta: number;
  cumulative: number;
  placeholder: WorktreeFileRecord;
  placeholderSize: number;
};

export type CapturedRootSnapshots = {
  snapshot: GroupedWorktreeSnapshot;
  totalBytes: number;
};

type CaptureOutcome =
  | { ok: true; value: ValidatedWorktreeSnapshotCapture }
  | { ok: false; error: unknown };

function validatedCaptureResult(
  value: WorktreeSnapshotCapture | ValidatedWorktreeSnapshotCapture,
  revision: number
): ValidatedWorktreeSnapshotCapture {
  const validated = isValidatedWorktreeSnapshotCapture(value)
    ? value
    : validateWorktreeSnapshotCapture(value);
  if (validated === null) throw new WorktreeSnapshotCaptureValidationError();
  if (validated.capture.summary.revision !== revision) {
    throw new WorktreeSnapshotCaptureValidationError();
  }
  return validated;
}

function validateRoots(roots: readonly RouteRoot[]): Array<RouteRoot & { repoFullName: string }> {
  if (roots.length < 1 || roots.length > MAX_WORKTREE_REPOSITORIES) {
    throw new WorktreeSnapshotCaptureValidationError();
  }
  const validated: Array<RouteRoot & { repoFullName: string }> = [];
  for (const root of roots) {
    if (!isEnvironmentRoot(root)) {
      throw new Error('A multi-repository route names every repository');
    }
    if (
      typeof root.directory !== 'string' ||
      root.directory.length < 1 ||
      root.directory.length > 1024 ||
      typeof root.repoFullName !== 'string' ||
      root.repoFullName.length < 1 ||
      root.repoFullName.length > 500
    ) {
      throw new WorktreeSnapshotCaptureValidationError();
    }
    validated.push(root);
  }
  return validated;
}

/**
 * Captures every root of a V2 route concurrently, within a fixed window of
 * unfinished captures, and applies budget and eviction decisions in root order.
 * One failing root fails the capture; scheduling stops and already-started
 * captures settle before the failure is reported.
 */
export async function captureRootSnapshotsDetailed(input: {
  roots: readonly RouteRoot[];
  revision: number;
  capture: CaptureRoot;
}): Promise<CapturedRootSnapshots> {
  const roots = validateRoots(input.roots);
  const outcome = new Array<CaptureOutcome | undefined>(roots.length);
  const running = new Set<Promise<void>>();
  let nextStart = 0;
  let nextConsume = 0;
  let stopped = false;
  let failureIndex = Number.POSITIVE_INFINITY;
  let failure: unknown;

  function recordFailure(index: number, error: unknown): void {
    if (index < failureIndex) {
      failureIndex = index;
      failure = error;
    }
    stopped = true;
  }

  function schedule(): void {
    while (
      !stopped &&
      nextStart < roots.length &&
      nextStart - nextConsume < ROOT_CAPTURE_CONCURRENCY
    ) {
      const index = nextStart;
      nextStart += 1;
      const root = roots[index];
      const baseRef = rootBaseRef(root);
      const promise = (async () => {
        try {
          const value = await input.capture(root.directory, {
            revision: input.revision,
            ...(baseRef === undefined ? {} : { baseRef }),
          });
          outcome[index] = { ok: true, value: validatedCaptureResult(value, input.revision) };
        } catch (error) {
          outcome[index] = { ok: false, error };
          recordFailure(index, error);
        }
      })().finally(() => {
        running.delete(promise);
      });
      running.add(promise);
    }
  }

  const groups: Array<{
    directory: string;
    repoFullName: string;
    summary: WorktreeSnapshotCapture['summary'];
    recovery: WorktreeSnapshotCapture['recovery'];
    files: WorktreeFileRecord[];
  }> = [];
  const active: BudgetActiveRecord[] = [];
  const limit = MAX_WORKTREE_SNAPSHOT_BYTES;
  let currentTotal = GROUPED_ENVELOPE_BYTES;
  schedule();
  try {
    for (let index = 0; index < roots.length; index += 1) {
      while (outcome[index] === undefined && !stopped) {
        if (running.size === 0) break;
        await Promise.race(running);
      }
      if (stopped) break;
      const result = outcome[index];
      if (result === undefined) continue;
      if (!result.ok) {
        recordFailure(index, result.error);
        break;
      }
      const root = roots[index];
      const capture = result.value.capture;
      const captureBytes = result.value.bytes;
      const files = capture.files;
      const placeholders = new Array<WorktreeFileRecord>(files.length);
      const placeholderBytes = new Array<number>(files.length);
      let placeholderTotal = 0;
      for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
        const record = files[fileIndex];
        const placeholder = omittedRecord(record.revision, record, 'budget_exhausted');
        placeholders[fileIndex] = placeholder;
        const bytes = jsonUtf8ByteLength(placeholder);
        placeholderBytes[fileIndex] = bytes;
        placeholderTotal += bytes;
      }
      const shellBytes = groupShellBytesWithBytes(
        root.directory,
        root.repoFullName,
        capture,
        captureBytes.summary,
        captureBytes.recovery
      );
      const omittedDelta = (groups.length > 0 ? 1 : 0) + shellBytes + placeholderTotal;
      const groupIndex = groups.length;
      groups.push({
        directory: root.directory,
        repoFullName: root.repoFullName,
        summary: capture.summary,
        recovery: capture.recovery,
        files: placeholders.slice(),
      });
      currentTotal += omittedDelta;
      if (currentTotal > limit) {
        const activeTotal = active.length > 0 ? active[active.length - 1].cumulative : 0;
        const maxActiveBytes = limit - (currentTotal - activeTotal);
        let low = 0;
        let high = active.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (active[middle].cumulative <= maxActiveBytes) low = middle + 1;
          else high = middle;
        }
        const keepCount = low;
        for (let activeIndex = active.length - 1; activeIndex >= keepCount; activeIndex -= 1) {
          const entry = active[activeIndex];
          groups[entry.groupIndex].files[entry.fileIndex] = entry.placeholder;
          currentTotal -= entry.delta;
        }
        active.length = keepCount;
      }
      for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
        const record = files[fileIndex];
        const placeholderSize = placeholderBytes[fileIndex];
        const recordBytes = captureBytes.files[fileIndex];
        const remainingRecordBytes = limit - currentTotal + placeholderSize;
        if (recordBytes > remainingRecordBytes) continue;
        const nextTotal = currentTotal - placeholderSize + recordBytes;
        if (nextTotal > limit) continue;
        groups[groupIndex].files[fileIndex] = record;
        currentTotal = nextTotal;
        const delta = recordBytes - placeholderSize;
        if (delta > 0) {
          const previousCumulative = active.length > 0 ? active[active.length - 1].cumulative : 0;
          active.push({
            groupIndex,
            fileIndex,
            delta,
            cumulative: previousCumulative + delta,
            placeholder: placeholders[fileIndex],
            placeholderSize,
          });
        }
      }
      outcome[index] = undefined;
      nextConsume = index + 1;
      schedule();
    }
  } finally {
    if (running.size > 0) await Promise.allSettled([...running]);
  }
  if (failureIndex !== Number.POSITIVE_INFINITY) throw failure;
  return {
    snapshot: {
      repositories: groups.map(group => ({
        directory: group.directory,
        repoFullName: group.repoFullName,
        capture: {
          summary: group.summary,
          files: group.files,
          ...(group.recovery === undefined ? {} : { recovery: group.recovery }),
        },
      })),
    },
    totalBytes: currentTotal,
  };
}

/** Captures every root of a V2 route, each against its own base. One failing root fails the capture. */
export async function captureRootSnapshots(input: {
  roots: readonly RouteRoot[];
  revision: number;
  capture: CaptureRoot;
}): Promise<GroupedWorktreeSnapshot> {
  return (await captureRootSnapshotsDetailed(input)).snapshot;
}

/**
 * Keeps the grouped result inside the snapshot budget. Each repository's own
 * capture is bounded, but the total of several is not. A result that is too big
 * keeps its records in order while they fit, and the rest are omitted as
 * `budget_exhausted`, as one repository's capture does. The file lists stay.
 */
export function fitSnapshotBudget(
  grouped: GroupedWorktreeSnapshot,
  limit: number = MAX_WORKTREE_SNAPSHOT_BYTES
): GroupedWorktreeSnapshot {
  const repositories = grouped.repositories;
  const shells = repositories.map(group =>
    groupShellBytes(group.directory, group.repoFullName, group.capture)
  );
  let shellsTotal = GROUPED_ENVELOPE_BYTES + Math.max(0, repositories.length - 1);
  for (const shell of shells) shellsTotal += shell;
  const recordBytes: Array<Array<number | undefined>> = repositories.map(group =>
    new Array<number | undefined>(group.capture.files.length).fill(undefined)
  );
  let total = shellsTotal;
  let fits = total <= limit;
  if (fits) {
    outer: for (let repository = 0; repository < repositories.length; repository += 1) {
      const files = repositories[repository].capture.files;
      const sizes = recordBytes[repository];
      for (let index = 0; index < files.length; index += 1) {
        const record = files[index];
        if (rawRecordPayloadLowerBound(record) > limit - total) {
          fits = false;
          break outer;
        }
        const size = jsonUtf8ByteLength(record);
        sizes[index] = size;
        total += size;
        if (total > limit) {
          fits = false;
          break outer;
        }
      }
    }
  }
  if (fits) return grouped;
  let totalOmitted = shellsTotal;
  const placeholderSizes: number[][] = [];
  const omittedFiles: WorktreeFileRecord[][] = [];
  for (const group of repositories) {
    const placeholders = new Array<WorktreeFileRecord>(group.capture.files.length);
    const sizes = new Array<number>(group.capture.files.length);
    for (let index = 0; index < group.capture.files.length; index += 1) {
      const record = group.capture.files[index];
      const placeholder = omittedRecord(record.revision, record, 'budget_exhausted');
      placeholders[index] = placeholder;
      const size = jsonUtf8ByteLength(placeholder);
      sizes[index] = size;
      totalOmitted += size;
    }
    placeholderSizes.push(sizes);
    omittedFiles.push(placeholders);
  }
  for (let repository = 0; repository < repositories.length; repository += 1) {
    const records = repositories[repository].capture.files;
    const kept = omittedFiles[repository];
    const sizes = placeholderSizes[repository];
    const cached = recordBytes[repository];
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      const placeholderSize = sizes[index];
      let recordSize = cached[index];
      if (recordSize === undefined) {
        if (rawRecordPayloadLowerBound(record) > limit - totalOmitted + placeholderSize) {
          continue;
        }
        recordSize = jsonUtf8ByteLength(record);
        cached[index] = recordSize;
      }
      const next = totalOmitted - placeholderSize + recordSize;
      if (next > limit) continue;
      totalOmitted = next;
      kept[index] = record;
    }
  }
  return {
    repositories: repositories.map((group, index) => ({
      ...group,
      capture: { ...group.capture, files: omittedFiles[index] },
    })),
  };
}

/**
 * Kilo's file diffs for one captured repository, from its bounded worktree
 * patches. `prefix` puts the repository's files below the Kilo cwd: `''` when
 * the repository is the cwd.
 */
export function snapshotFileDiffs(
  capture: WorktreeSnapshotCapture | ValidatedWorktreeSnapshotCapture,
  prefix: string,
  prevalidated = false
): SnapshotFileDiff[] {
  let snapshot: WorktreeSnapshotCapture;
  if (prevalidated) {
    snapshot = isValidatedWorktreeSnapshotCapture(capture) ? capture.capture : capture;
  } else if (isValidatedWorktreeSnapshotCapture(capture)) {
    snapshot = capture.capture;
  } else {
    const validated = validateWorktreeSnapshotCapture(capture);
    if (validated === null) {
      worktreeSnapshotCaptureSchema.parse(capture);
      throw new WorktreeSnapshotCaptureValidationError();
    }
    snapshot = validated.capture;
  }
  if (snapshot.summary.truncated) throw new WorktreeFileCaptureError('too_large');
  const records = new Map(snapshot.files.map(file => [file.path, file]));
  return snapshot.summary.files.map((file): SnapshotFileDiff => {
    const record = records.get(file.path);
    if (!record) throw new Error('Worktree diff is incomplete');
    if (record.diff.status === 'omitted' && record.diff.reason !== 'binary') {
      throw new WorktreeFileCaptureError(record.diff.reason);
    }
    return {
      file: pathBelowCwd(prefix, file.path),
      additions: file.additions,
      deletions: file.deletions,
      status: file.status,
      patch: record.diff.status === 'available' ? record.diff.patch : '',
    };
  });
}
