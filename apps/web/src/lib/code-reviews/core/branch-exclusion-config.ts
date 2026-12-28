import * as z from 'zod';
import type { RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  ExcludedBaseBranchNameSchema,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
  type RepositoryExcludedBaseBranchesEntry,
} from '@kilocode/db/schema-types';

function rejectDuplicateBranchNames(branches: string[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const branch of branches) {
    if (seen.has(branch)) {
      ctx.addIssue({ code: 'custom', message: 'List each branch to skip only once per list' });
      return;
    }
    seen.add(branch);
  }
}

const ExcludedBaseBranchesSchema = z
  .array(ExcludedBaseBranchNameSchema)
  .max(MAX_EXCLUDED_BASE_BRANCHES)
  .superRefine(rejectDuplicateBranchNames);

const RepositoryExcludedBaseBranchesEntryInputSchema = z.object({
  repositoryId: z
    .union([z.number(), z.string()])
    .describe('GitHub/GitLab: numeric repository ID. Bitbucket: canonical lowercase UUID string.'),
  repoFullName: z.string().max(511),
  branches: z
    .array(ExcludedBaseBranchNameSchema)
    .min(1)
    .max(MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY)
    .superRefine(rejectDuplicateBranchNames),
});

// Duplicate repository IDs are rejected by exact typed value (`17` and `"17"` are different
// repositories), never by display name: two repositories may share a display name.
const RepositoryExcludedBaseBranchesInputSchema = z
  .array(RepositoryExcludedBaseBranchesEntryInputSchema)
  .max(MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES)
  .superRefine((entries, ctx) => {
    const seen = new Set<number | string>();
    for (const entry of entries) {
      if (seen.has(entry.repositoryId)) {
        ctx.addIssue({
          code: 'custom',
          message: 'List each repository only once in Skip branches',
        });
        return;
      }
      seen.add(entry.repositoryId);
    }
  });

/** Owner-wide excluded source branches. Omission preserves the stored list; `[]` clears it. */
export const excludedBaseBranchesInputSchema = ExcludedBaseBranchesSchema.optional();

/**
 * Per-repository excluded source branches. Omission leaves the stored list untouched (the DB conflict
 * update copies the absent key under the write lock); `[]` clears it.
 */
export const repositoryExcludedBaseBranchesInputSchema =
  RepositoryExcludedBaseBranchesInputSchema.optional();

export function repositoryExcludedBaseBranchesToStored(
  entries: RepositoryExcludedBaseBranchesInput[]
): RepositoryExcludedBaseBranchesEntry[] {
  return entries.map(entry => ({
    repository_id: entry.repositoryId,
    repo_full_name: entry.repoFullName,
    branches: entry.branches,
  }));
}

export function repositoryExcludedBaseBranchesFromStored(
  entries: RepositoryExcludedBaseBranchesEntry[] | undefined
): RepositoryExcludedBaseBranchesInput[] {
  return (entries ?? []).map(entry => ({
    repositoryId: entry.repository_id,
    repoFullName: entry.repo_full_name,
    branches: entry.branches,
  }));
}

export type BranchExclusionWriteFields = {
  excluded_base_branches?: string[];
  repository_excluded_base_branches?: RepositoryExcludedBaseBranchesEntry[];
};

/**
 * The only stored exclusion fields a settings mutation supplies, in stored shape.
 *
 * An omitted field is absent from the result and is left untouched in the DB: the
 * `ON CONFLICT DO UPDATE` in `agent-configs.ts` copies an absent exclusion key from
 * the stored row under the write lock, so a save that read the row before a
 * concurrent writer committed cannot overwrite that writer's list. An explicit
 * field, including `[]`, is present and replaces the stored value.
 *
 * The mapper never reads a previous row, on full save or patch.
 */
export function storedExclusionFieldsForWrite(input: {
  excludedBaseBranches?: string[] | undefined;
  repositoryExcludedBaseBranches?: RepositoryExcludedBaseBranchesInput[] | undefined;
}): BranchExclusionWriteFields {
  return {
    ...(input.excludedBaseBranches !== undefined
      ? { excluded_base_branches: input.excludedBaseBranches }
      : {}),
    ...(input.repositoryExcludedBaseBranches !== undefined
      ? {
          repository_excluded_base_branches: repositoryExcludedBaseBranchesToStored(
            input.repositoryExcludedBaseBranches
          ),
        }
      : {}),
  };
}

// Bitbucket normalizes its repository IDs to canonical lowercase UUIDs before the webhook
// compares them exactly; GitHub and GitLab use numeric repository IDs. The platform rule is
// enforced here so an unmatchable ID is refused with BAD_REQUEST instead of being stored.
const CANONICAL_REPOSITORY_UUID = z
  .string()
  .uuid()
  .refine(value => value === value.toLowerCase());

/**
 * Refines the exclusion repository IDs against the selected platform. The platform
 * itself is already defaulted to GitHub by each input schema before this runs.
 */
export function refineExclusionRepositoryIdsForPlatform(
  platform: 'github' | 'gitlab' | 'bitbucket',
  entries: Array<{ repositoryId: number | string }> | undefined,
  ctx: z.RefinementCtx
): void {
  let rejected = false;
  for (const [index, { repositoryId }] of (entries ?? []).entries()) {
    const valid =
      platform === 'bitbucket'
        ? typeof repositoryId === 'string' &&
          CANONICAL_REPOSITORY_UUID.safeParse(repositoryId).success
        : typeof repositoryId === 'number' &&
          Number.isSafeInteger(repositoryId) &&
          repositoryId > 0;
    if (!valid) {
      rejected = true;
      ctx.addIssue({
        code: 'custom',
        message:
          platform === 'bitbucket'
            ? 'Bitbucket repository IDs must be canonical lowercase UUIDs'
            : 'GitHub and GitLab repository IDs must be positive safe integers',
        path: [index, 'repositoryId'],
      });
    }
  }
  if (rejected) {
    logExceptInTest(
      JSON.stringify({ event: 'code_review.skip_branches_invalid_repository_id', platform })
    );
  }
}
