import type {
  GetWorktreeFileOutput,
  WorktreeChangesSnapshot,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  rebaseWorktreeReviewCommentsForFile,
  sameWorktreeReviewCapture,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from './worktree-review';
import type { WorktreeReviewScope } from './worktree-review-state';
import { resolveWorktreeRenderedDiff } from './worktree-file-diff';

export type WorktreeReviewVerification =
  | { status: 'applied'; comment: WorktreeReviewComment }
  | { status: 'unapplied' }
  | { status: 'unverified' };

type WorktreeReviewSnapshotFile = {
  path: string;
  revision: number;
  scope?: WorktreeFileQuery['scope'];
};

export type WorktreeReviewSnapshotIndex = {
  snapshot: WorktreeChangesSnapshot;
  filesByScope: Map<
    string,
    Map<WorktreeFileQuery['scope'] | undefined, WorktreeReviewSnapshotFile>
  >;
  verificationKey: string;
};

export function createWorktreeReviewSnapshotIndex(
  snapshot: WorktreeChangesSnapshot | null | undefined
): WorktreeReviewSnapshotIndex | null {
  if (!snapshot) return null;
  const filesByScope: WorktreeReviewSnapshotIndex['filesByScope'] = new Map();
  const keyFiles: Array<[string, WorktreeFileQuery['scope'] | undefined, number]> = [];
  for (const file of snapshot.files) {
    const path = file.path;
    const scope = file.scope;
    const revision = file.revision;
    keyFiles.push([path, scope, revision]);
    let scopes = filesByScope.get(path);
    if (!scopes) {
      scopes = new Map();
      filesByScope.set(path, scopes);
    }
    if (!scopes.has(scope)) {
      scopes.set(scope, scope === undefined ? { path, revision } : { path, revision, scope });
    }
  }
  return {
    snapshot,
    filesByScope,
    verificationKey: JSON.stringify([
      snapshot.revision,
      snapshot.capturedAt,
      snapshot.comparison.baseRef,
      snapshot.comparison.mergeBase,
      snapshot.comparison.head,
      snapshot.truncated,
      keyFiles,
    ]),
  };
}

export function findWorktreeReviewSnapshotFile(
  index: WorktreeReviewSnapshotIndex,
  path: string,
  scope?: WorktreeFileQuery['scope']
): WorktreeReviewSnapshotFile | undefined {
  return index.filesByScope.get(path)?.get(scope);
}

export function isWorktreeReviewFileAbsentFromIndex(
  comment: WorktreeReviewComment,
  index: WorktreeReviewSnapshotIndex
): boolean {
  const snapshot = index.snapshot;
  const scope = comment.anchor.capture.scope;
  if (
    snapshot.truncated ||
    snapshot.revision < comment.anchor.capture.revision ||
    scope === undefined
  ) {
    return false;
  }
  const scopes = index.filesByScope.get(comment.anchor.path);
  if (!scopes) return true;
  return !scopes.has(scope) && !scopes.has(undefined);
}

export function isWorktreeReviewFileAbsent(
  comment: WorktreeReviewComment,
  snapshot: WorktreeChangesSnapshot | null | undefined
): boolean {
  return Boolean(
    snapshot &&
    !snapshot.truncated &&
    snapshot.revision >= comment.anchor.capture.revision &&
    comment.anchor.capture.scope !== undefined &&
    !snapshot.files.some(
      file =>
        file.path === comment.anchor.path &&
        (file.scope === comment.anchor.capture.scope || file.scope === undefined)
    )
  );
}

export type WorktreeReviewVerificationFetchInput = {
  sourceCloudAgentSessionId: string;
  path: string;
  revision: number;
  scope?: WorktreeFileQuery['scope'];
};

type WorktreeReviewVerificationGroup = {
  source: string;
  path: string;
  revision: number;
  scope?: WorktreeFileQuery['scope'];
  capture: WorktreeReviewCapture;
  entries: Array<{ index: number; comment: WorktreeReviewComment }>;
};

export async function verifyWorktreeReviewComments({
  comments,
  scope,
  snapshotForSource,
  snapshotIndex,
  fetchFile,
  maxConcurrency,
}: {
  comments: readonly WorktreeReviewComment[];
  scope: WorktreeReviewScope;
  snapshotForSource: (
    sourceCloudAgentSessionId: string
  ) => WorktreeChangesSnapshot | null | undefined;
  snapshotIndex?: WorktreeReviewSnapshotIndex | null;
  fetchFile: (input: WorktreeReviewVerificationFetchInput) => Promise<GetWorktreeFileOutput>;
  maxConcurrency?: number;
}): Promise<WorktreeReviewVerification[]> {
  const results: WorktreeReviewVerification[] = comments.map(() => ({ status: 'unverified' }));
  const indexes = new Map<WorktreeChangesSnapshot, WorktreeReviewSnapshotIndex>();
  const groups = new Map<string, WorktreeReviewVerificationGroup>();
  for (let index = 0; index < comments.length; index += 1) {
    const comment = comments[index];
    if (!comment) continue;
    const source = comment.anchor.capture.sourceCloudAgentSessionId;
    const snapshot = snapshotForSource(source);
    if (!snapshot) continue;
    let snapshotFileIndex =
      snapshotIndex && snapshotIndex.snapshot === snapshot ? snapshotIndex : indexes.get(snapshot);
    if (!snapshotFileIndex) {
      const created = createWorktreeReviewSnapshotIndex(snapshot);
      if (created) indexes.set(snapshot, created);
      snapshotFileIndex = created ?? undefined;
    }
    if (!snapshotFileIndex) continue;
    const listed = findWorktreeReviewSnapshotFile(
      snapshotFileIndex,
      comment.anchor.path,
      comment.anchor.capture.scope
    );
    if (!listed) {
      results[index] = isWorktreeReviewFileAbsentFromIndex(comment, snapshotFileIndex)
        ? { status: 'unapplied' }
        : { status: 'unverified' };
      continue;
    }
    const capture: WorktreeReviewCapture = {
      ...scope,
      sourceCloudAgentSessionId: source,
      revision: listed.revision,
      scope: listed.scope,
      capturedAt: snapshot.capturedAt,
      comparison: snapshot.comparison,
    };
    if (sameWorktreeReviewCapture(comment.anchor.capture, capture)) {
      results[index] = { status: 'applied', comment };
      continue;
    }
    const key = JSON.stringify([source, listed.path, listed.revision, listed.scope ?? null]);
    let group = groups.get(key);
    if (!group) {
      group = {
        source,
        path: listed.path,
        revision: listed.revision,
        scope: listed.scope,
        capture,
        entries: [],
      };
      groups.set(key, group);
    }
    group.entries.push({ index, comment });
  }
  const groupList = [...groups.values()];
  const verifyGroup = async (group: WorktreeReviewVerificationGroup) => {
    let fileResult: GetWorktreeFileOutput;
    try {
      fileResult = await fetchFile({
        sourceCloudAgentSessionId: group.source,
        path: group.path,
        revision: group.revision,
        scope: group.scope,
      });
    } catch {
      return;
    }
    if (fileResult.status !== 'available' && fileResult.status !== 'omitted') return;
    if (
      fileResult.file.path !== group.path ||
      fileResult.file.scope !== group.scope ||
      fileResult.file.revision !== group.revision
    )
      return;
    const diff = resolveWorktreeRenderedDiff(fileResult.file);
    if (!diff) return;
    const groupComments = group.entries.map(entry => entry.comment);
    const rebased = rebaseWorktreeReviewCommentsForFile(
      groupComments,
      group.capture,
      fileResult.file,
      diff
    );
    for (let offset = 0; offset < group.entries.length; offset += 1) {
      const entry = group.entries[offset];
      const comment = groupComments[offset];
      if (!entry || !comment) continue;
      const updated = rebased[offset];
      results[entry.index] =
        updated && updated !== comment
          ? { status: 'applied', comment: updated }
          : { status: 'unapplied' };
    }
  };
  const workerCount = Math.max(
    1,
    Math.min(groupList.length, Math.floor(maxConcurrency ?? groupList.length))
  );
  if (groupList.length > 0) {
    let next = 0;
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        for (let group = groupList[next]; group; group = groupList[next]) {
          next += 1;
          await verifyGroup(group);
        }
      })
    );
  }
  return results;
}

export async function verifyWorktreeReviewComment({
  comment,
  scope,
  snapshot,
  snapshotIndex,
  fetchFile,
}: {
  comment: WorktreeReviewComment;
  scope: WorktreeReviewScope;
  snapshot: WorktreeChangesSnapshot | null | undefined;
  snapshotIndex?: WorktreeReviewSnapshotIndex | null;
  fetchFile: (input: {
    path: string;
    revision: number;
    scope?: WorktreeFileQuery['scope'];
  }) => Promise<GetWorktreeFileOutput>;
}): Promise<WorktreeReviewVerification> {
  const [result] = await verifyWorktreeReviewComments({
    comments: [comment],
    scope,
    snapshotForSource: () => snapshot,
    snapshotIndex,
    fetchFile: input =>
      fetchFile({
        path: input.path,
        revision: input.revision,
        scope: input.scope,
      }),
  });
  return result ?? { status: 'unverified' };
}
