import type { ProfileDatabase, ProfileOwner, RepositoryPlatform } from './types';
import { TRPCError } from '@trpc/server';
import { lockOwnerWrite, lockProfileOwnership } from './profile-utils';
import { withProfileTransaction } from './database';
import { MAX_OWNER_REPO_BINDINGS } from './contracts/profiles';
import { canonicalRepoFullName } from './profile-resolution';
import {
  upsertBinding,
  countBindings,
  findBinding,
  deleteBindingForRepo,
  selectBindingsWithProfiles,
} from './repo-binding-db';

export type RepoBinding = {
  repoFullName: string;
  platform: string;
  profileId: string;
  profileName: string;
};

/**
 * Bind an environment profile to a repository. Locks the profile row before the
 * insert so a concurrent profile delete cannot cascade the new binding. A new
 * binding past the owner's limit is refused; an existing one can always move to
 * another profile.
 */
export async function bindProfileToRepo(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform,
  profileId: string
): Promise<void> {
  await withProfileTransaction(db, async tx => {
    const repo = canonicalRepoFullName(repoFullName);
    await lockProfileOwnership(tx, profileId, owner);
    await lockOwnerWrite(tx, 'agent-environment-profile-repo-bindings', owner);
    if (
      !(await findBinding(tx, owner, repo, platform)) &&
      (await countBindings(tx, owner)) >= MAX_OWNER_REPO_BINDINGS
    ) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `Repository bindings are limited to ${MAX_OWNER_REPO_BINDINGS} per user or organization`,
      });
    }
    await upsertBinding(tx, owner, repo, platform, profileId);
  });
}

export async function unbindRepo(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
): Promise<void> {
  const deleted = await deleteBindingForRepo(
    db,
    owner,
    canonicalRepoFullName(repoFullName),
    platform
  );

  if (deleted.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Repo binding not found',
    });
  }
}

/**
 * Idempotent remove for a repository binding. Absent bindings are a no-op.
 */
export async function removeRepoBinding(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
): Promise<void> {
  await deleteBindingForRepo(db, owner, canonicalRepoFullName(repoFullName), platform);
}

/**
 * Look up which profile is bound to a repo for the given owner.
 * Returns the profile_id if found, null otherwise.
 */
export async function getBindingForRepo(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
): Promise<string | null> {
  const repoLower = canonicalRepoFullName(repoFullName);
  const binding = await findBinding(db, owner, repoLower, platform);
  return binding?.profileId ?? null;
}

export async function listBindings(
  db: ProfileDatabase,
  owner: ProfileOwner,
  profileId?: string
): Promise<RepoBinding[]> {
  return selectBindingsWithProfiles(db, owner, profileId);
}
