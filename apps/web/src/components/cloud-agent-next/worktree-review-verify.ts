import type {
  GetWorktreeFileOutput,
  WorktreeChangesSnapshot,
  WorktreeFileQuery,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import {
  createWorktreeReviewCapture,
  rebaseWorktreeReviewCommentsForFile,
  sameWorktreeReviewCapture,
  type WorktreeReviewCapture,
  type WorktreeReviewComment,
} from './worktree-review';
import type { WorktreeReviewScope } from './worktree-review-state';

export type WorktreeReviewVerification =
  | { status: 'applied'; comment: WorktreeReviewComment }
  | { status: 'unapplied' }
  | { status: 'unverified' };

export type WorktreeReviewSnapshotFile = {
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

export type WorktreeReviewSnapshotFileEligibility =
  | { status: 'listed'; file: WorktreeReviewSnapshotFile }
  | { status: 'absent' }
  | { status: 'unverified' };

function buildSnapshotFilesByScope(
  snapshot: WorktreeChangesSnapshot
): WorktreeReviewSnapshotIndex['filesByScope'] {
  const filesByScope: WorktreeReviewSnapshotIndex['filesByScope'] = new Map();
  for (const file of snapshot.files) {
    let scopes = filesByScope.get(file.path);
    if (!scopes) {
      scopes = new Map();
      filesByScope.set(file.path, scopes);
    }
    if (!scopes.has(file.scope)) {
      scopes.set(
        file.scope,
        file.scope === undefined
          ? { path: file.path, revision: file.revision }
          : { path: file.path, revision: file.revision, scope: file.scope }
      );
    }
  }
  return filesByScope;
}

export function createWorktreeReviewSnapshotIndex(
  snapshot: WorktreeChangesSnapshot | null | undefined
): WorktreeReviewSnapshotIndex | null {
  if (!snapshot) return null;
  const filesByScope = buildSnapshotFilesByScope(snapshot);
  const keyFiles: Array<[string, WorktreeFileQuery['scope'] | undefined, number]> = [];
  for (const file of snapshot.files) {
    keyFiles.push([file.path, file.scope, file.revision]);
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

function classifyWorktreeReviewSnapshotFile(
  comment: WorktreeReviewComment,
  snapshot: WorktreeChangesSnapshot,
  filesByScope: WorktreeReviewSnapshotIndex['filesByScope']
): WorktreeReviewSnapshotFileEligibility {
  const capture = comment.anchor.capture;
  const scopes = filesByScope.get(comment.anchor.path);
  const listed = scopes?.get(capture.scope);
  if (listed) return { status: 'listed', file: listed };
  if (snapshot.truncated || snapshot.revision < capture.revision || capture.scope === undefined) {
    return { status: 'unverified' };
  }
  if (!scopes || !scopes.has(undefined)) return { status: 'absent' };
  return { status: 'unverified' };
}

export function getWorktreeReviewSnapshotFileEligibility(
  index: WorktreeReviewSnapshotIndex,
  comment: WorktreeReviewComment
): WorktreeReviewSnapshotFileEligibility {
  return classifyWorktreeReviewSnapshotFile(comment, index.snapshot, index.filesByScope);
}

export function isWorktreeReviewFileAbsentFromIndex(
  comment: WorktreeReviewComment,
  index: WorktreeReviewSnapshotIndex
): boolean {
  return getWorktreeReviewSnapshotFileEligibility(index, comment).status === 'absent';
}

export function isWorktreeReviewFileAbsent(
  comment: WorktreeReviewComment,
  snapshot: WorktreeChangesSnapshot | null | undefined
): boolean {
  if (!snapshot) return false;
  const filesByScope = buildSnapshotFilesByScope(snapshot);
  return classifyWorktreeReviewSnapshotFile(comment, snapshot, filesByScope).status === 'absent';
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
    const eligibility = getWorktreeReviewSnapshotFileEligibility(snapshotFileIndex, comment);
    if (eligibility.status === 'unverified') continue;
    if (eligibility.status === 'absent') {
      results[index] = { status: 'unapplied' };
      continue;
    }
    const listed = eligibility.file;
    const capture = createWorktreeReviewCapture({
      scope,
      sourceCloudAgentSessionId: source,
      snapshot,
      file: listed,
    });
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
    const { resolveWorktreeRenderedDiff } = await import('./worktree-file-diff');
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
