// Session diff → the PR diff viewer's file shape, so the session changes
// screen reuses the PR diff rows. Pure, so it runs in plain Node tests.

import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import * as z from 'zod';

import {
  canonicalPrReviewFileStatus,
  type PrReviewFile,
} from '@/lib/pr-review/diff/pr-review-file-types';

type SessionDiff = inferRouterOutputs<MobileRouter>['cliSessionsV2']['getSessionDiff'];
export type SessionDiffFile = Extract<SessionDiff, { kind: 'files' }>['files'][number];

/**
 * The PR status vocabulary (`pr-diff-file-status.ts`) names a deleted file
 * `removed`. A file without a status is a modification. An empty patch is a
 * binary file: it has no hunks to render.
 */
export function sessionDiffFileToPrReviewFile(file: SessionDiffFile): PrReviewFile {
  return {
    path: file.file,
    previousPath: null,
    status: canonicalPrReviewFileStatus(file.status ?? 'modified'),
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch || null,
    patchMissing: file.patch === '',
  };
}

type SessionChangesBaseRefFallback = {
  requested: string;
  used: string;
};

export type SessionChangesComparisonMeta = {
  baseRef: string | null;
  repositoryCount: number | null;
  baseRefFallback: SessionChangesBaseRefFallback | null;
};

const snapshotRootSchema = z.object({
  comparison: z.unknown().optional(),
  repositories: z.unknown().optional(),
});

const comparisonSchema = z.object({
  baseRef: z.string().optional(),
  baseRefFallback: z
    .object({
      requested: z.string(),
      used: z.string(),
    })
    .optional(),
});

const repositoriesSchema = z.array(z.unknown());

/** Strip only a leading remote-tracking prefix, keeping nested branch path segments. */
export function formatSessionChangesBaseBranch(baseRef: string): string {
  return baseRef.replace(/^refs\/remotes\/[^/]+\//, '');
}

/**
 * Read the comparison label and base-branch fallback notice defensively from a
 * saved worktree snapshot. Older cached or partial snapshots may omit either
 * member, in which case that field is simply absent.
 */
export function getSessionChangesComparisonMeta(snapshot: unknown): SessionChangesComparisonMeta {
  const root = snapshotRootSchema.safeParse(snapshot).data;
  const comparison = comparisonSchema.safeParse(root?.comparison).data;
  const rawBaseRef = comparison?.baseRef;
  const baseRef =
    rawBaseRef !== undefined && rawBaseRef.length > 0
      ? formatSessionChangesBaseBranch(rawBaseRef)
      : null;
  const repositories = repositoriesSchema.safeParse(root?.repositories);
  const repositoryCount =
    repositories.success && repositories.data.length > 1 ? repositories.data.length : null;
  const fallback = comparison?.baseRefFallback;
  const baseRefFallback =
    fallback !== undefined && fallback.requested.length > 0 && fallback.used.length > 0
      ? { requested: fallback.requested, used: fallback.used }
      : null;
  return { baseRef, repositoryCount, baseRefFallback };
}
