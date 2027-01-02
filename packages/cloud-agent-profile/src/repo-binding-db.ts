import {
  agent_environment_profiles,
  agent_environment_profile_repo_bindings,
} from '@kilocode/db/schema';
import { eq, and, count, isNotNull } from 'drizzle-orm';
import type { ProfileDatabase, ProfileOwner, RepositoryPlatform } from './types';
import { buildOwnerCondition, ownerColumnValues } from './profile-utils';

/**
 * Upsert a repo binding: insert or update the profile for this owner+repo+platform.
 * Uses ON CONFLICT on the partial unique index to atomically resolve races.
 */
export async function upsertBinding(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform,
  profileId: string
): Promise<void> {
  const b = agent_environment_profile_repo_bindings;

  if (owner.type === 'user') {
    await db
      .insert(b)
      .values({
        repo_full_name: repoFullName,
        platform,
        profile_id: profileId,
        ...ownerColumnValues(owner),
      })
      .onConflictDoUpdate({
        target: [b.repo_full_name, b.platform, b.owned_by_user_id],
        targetWhere: isNotNull(b.owned_by_user_id),
        set: { profile_id: profileId },
      });
  } else {
    await db
      .insert(b)
      .values({
        repo_full_name: repoFullName,
        platform,
        profile_id: profileId,
        ...ownerColumnValues(owner),
      })
      .onConflictDoUpdate({
        target: [b.repo_full_name, b.platform, b.owned_by_organization_id],
        targetWhere: isNotNull(b.owned_by_organization_id),
        set: { profile_id: profileId },
      });
  }
}

export async function countBindings(db: ProfileDatabase, owner: ProfileOwner): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(agent_environment_profile_repo_bindings)
    .where(buildOwnerCondition(agent_environment_profile_repo_bindings, owner));
  return Number(row.n);
}

/**
 * Find a binding by repo+platform+owner.
 */
export async function findBinding(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
) {
  const [row] = await db
    .select({
      bindingId: agent_environment_profile_repo_bindings.id,
      profileId: agent_environment_profile_repo_bindings.profile_id,
    })
    .from(agent_environment_profile_repo_bindings)
    .where(
      and(
        eq(agent_environment_profile_repo_bindings.repo_full_name, repoFullName),
        eq(agent_environment_profile_repo_bindings.platform, platform),
        buildOwnerCondition(agent_environment_profile_repo_bindings, owner)
      )
    )
    .limit(1);

  return row;
}

/**
 * Delete the binding for an owner+repo+platform if present, returning the
 * deleted rows. Idempotent: absent bindings return an empty list.
 */
export async function deleteBindingForRepo(
  db: ProfileDatabase,
  owner: ProfileOwner,
  repoFullName: string,
  platform: RepositoryPlatform
) {
  return db
    .delete(agent_environment_profile_repo_bindings)
    .where(
      and(
        eq(agent_environment_profile_repo_bindings.repo_full_name, repoFullName),
        eq(agent_environment_profile_repo_bindings.platform, platform),
        buildOwnerCondition(agent_environment_profile_repo_bindings, owner)
      )
    )
    .returning({ id: agent_environment_profile_repo_bindings.id });
}

/**
 * List all bindings for an owner, joined with profile names. When `profileId` is
 * supplied, only bindings for that profile are returned.
 */
export async function selectBindingsWithProfiles(
  db: ProfileDatabase,
  owner: ProfileOwner,
  profileId?: string
) {
  const ownerCondition = buildOwnerCondition(agent_environment_profile_repo_bindings, owner);
  const condition =
    profileId === undefined
      ? ownerCondition
      : and(ownerCondition, eq(agent_environment_profile_repo_bindings.profile_id, profileId));
  return db
    .select({
      repoFullName: agent_environment_profile_repo_bindings.repo_full_name,
      platform: agent_environment_profile_repo_bindings.platform,
      profileId: agent_environment_profile_repo_bindings.profile_id,
      profileName: agent_environment_profiles.name,
    })
    .from(agent_environment_profile_repo_bindings)
    .innerJoin(
      agent_environment_profiles,
      eq(agent_environment_profile_repo_bindings.profile_id, agent_environment_profiles.id)
    )
    .where(condition)
    .orderBy(agent_environment_profile_repo_bindings.repo_full_name);
}
