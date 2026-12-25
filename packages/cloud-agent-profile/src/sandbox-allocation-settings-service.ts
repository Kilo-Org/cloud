import { TRPCError } from '@trpc/server';
import { sql } from 'drizzle-orm';
import type {
  ProfileDatabase,
  ProfileOwner,
  ProfileTransaction,
  RepositoryPlatform,
} from './types';
import {
  countRepoAllocations,
  deleteContextAllocation,
  deleteRepoAllocation,
  selectAllocationCandidates,
  selectAllocationSettings,
  selectRepoAllocation,
  upsertContextAllocation,
  upsertRepoAllocation,
  type SandboxAllocationSettingRow,
} from './sandbox-allocation-settings-db';
import { withProfileTransaction } from './database';
import { canonicalRepoFullName } from './profile-resolution';

export const MAX_OWNER_REPO_SANDBOX_ALLOCATIONS = 500;

async function lockOwnerRepoAllocationWrites(
  db: ProfileTransaction,
  owner: ProfileOwner
): Promise<void> {
  const ownerId = owner.type === 'organization' ? owner.id.toLowerCase() : owner.id;
  const key = `cloud-agent-sandbox-allocation:${owner.type}:${ownerId}`;
  await db.execute(
    sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`
  );
}

export type RepositoryAllocationSetting = {
  repositoryFullName: string;
  repositoryPlatform: RepositoryPlatform;
  allocation: string;
};

export type SandboxAllocationSettings = {
  contextAllocation: string | null;
  repositories: RepositoryAllocationSetting[];
};

export type SandboxAllocationCandidates = {
  repositoryAllocation?: string;
  contextAllocation?: string;
};

function isRepositoryRow(row: SandboxAllocationSettingRow): row is SandboxAllocationSettingRow & {
  repositoryFullName: string;
  repositoryPlatform: RepositoryPlatform;
} {
  return row.repositoryFullName !== null && row.repositoryPlatform !== null;
}

export async function getSandboxAllocationSettings(
  db: ProfileDatabase,
  owner: ProfileOwner
): Promise<SandboxAllocationSettings> {
  const rows = await selectAllocationSettings(db, owner);
  const context = rows.find(row => row.repositoryFullName === null);
  return {
    contextAllocation: context?.allocation ?? null,
    repositories: rows.filter(isRepositoryRow).map(row => ({
      repositoryFullName: row.repositoryFullName,
      repositoryPlatform: row.repositoryPlatform,
      allocation: row.allocation,
    })),
  };
}

/**
 * Raw saved values in resolution order for a new allocation: the repository
 * override first, then the context default. Eligibility and repository
 * compatibility are decided by the caller.
 */
export async function getSandboxAllocationCandidates(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repository?: { platform: RepositoryPlatform; fullName: string }
): Promise<SandboxAllocationCandidates> {
  const canonicalFullName = repository ? canonicalRepoFullName(repository.fullName) : null;
  const rows = await selectAllocationCandidates(
    db,
    owner,
    repository && canonicalFullName !== null
      ? { platform: repository.platform, fullName: canonicalFullName }
      : undefined
  );
  const context = rows.find(row => row.repositoryFullName === null);
  const repositoryRow =
    repository && canonicalFullName !== null
      ? rows.find(
          row =>
            row.repositoryFullName === canonicalFullName &&
            row.repositoryPlatform === repository.platform
        )
      : undefined;
  return {
    ...(repositoryRow ? { repositoryAllocation: repositoryRow.allocation } : {}),
    ...(context ? { contextAllocation: context.allocation } : {}),
  };
}

export async function setContextSandboxAllocation(
  db: ProfileDatabase,
  owner: ProfileOwner,
  allocation: string
): Promise<void> {
  await upsertContextAllocation(db, owner, allocation);
}

export async function clearContextSandboxAllocation(
  db: ProfileDatabase,
  owner: ProfileOwner
): Promise<void> {
  await deleteContextAllocation(db, owner);
}

export async function getRepoSandboxAllocation(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
): Promise<string | null> {
  const row = await selectRepoAllocation(db, owner, canonicalRepoFullName(repoFullName), platform);
  return row?.allocation ?? null;
}

export async function setRepoSandboxAllocation(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform,
  allocation: string
): Promise<void> {
  const canonicalFullName = canonicalRepoFullName(repoFullName);
  await withProfileTransaction(db, async tx => {
    await lockOwnerRepoAllocationWrites(tx, owner);
    const existing = await selectRepoAllocation(tx, owner, canonicalFullName, platform);
    if (!existing) {
      const repoCount = await countRepoAllocations(tx, owner);
      if (repoCount >= MAX_OWNER_REPO_SANDBOX_ALLOCATIONS) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Repository sandbox allocations are limited to ${MAX_OWNER_REPO_SANDBOX_ALLOCATIONS} per user or organization`,
        });
      }
    }
    await upsertRepoAllocation(tx, owner, canonicalFullName, platform, allocation);
  });
}

export async function clearRepoSandboxAllocation(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
): Promise<void> {
  await deleteRepoAllocation(db, owner, canonicalRepoFullName(repoFullName), platform);
}
