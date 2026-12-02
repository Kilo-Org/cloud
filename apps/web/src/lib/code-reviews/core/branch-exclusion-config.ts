import * as z from 'zod';
import type { RepositoryExcludedBaseBranchesInput } from '@kilocode/app-shared/code-review';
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
      ctx.addIssue({ code: 'custom', message: 'Duplicate target branch in the same list' });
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
  repositoryId: z.union([z.number(), z.string()]),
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
          message: 'Duplicate repository in target branch exclusions',
        });
        return;
      }
      seen.add(entry.repositoryId);
    }
  });

/** Owner-wide target branches. Omission preserves the stored list; `[]` clears it. */
export const excludedBaseBranchesInputSchema = ExcludedBaseBranchesSchema.optional();

/** Per-repository target branches. Omission preserves the stored list; `[]` clears it. */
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

/**
 * The owner-wide list to persist from a FULL save. A client that omits the
 * field keeps the stored list; an explicit array, including `[]`, replaces it.
 */
export function excludedBaseBranchesForFullSave(
  input: string[] | undefined,
  previous: string[] | undefined
): string[] {
  return input ?? previous ?? [];
}

/**
 * The per-repository list to persist from a FULL save, in stored shape. Omission
 * keeps the stored list; an explicit array, including `[]`, replaces it.
 */
export function repositoryExcludedBaseBranchesForFullSave(
  input: RepositoryExcludedBaseBranchesInput[] | undefined,
  previous: RepositoryExcludedBaseBranchesEntry[] | undefined
): RepositoryExcludedBaseBranchesEntry[] {
  return input !== undefined ? repositoryExcludedBaseBranchesToStored(input) : (previous ?? []);
}
