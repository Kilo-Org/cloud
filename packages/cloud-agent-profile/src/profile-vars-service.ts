import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_vars, agent_environment_profiles } from '@kilocode/db/schema';
import { eq, and, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  mapWithKmsConcurrency,
} from '@kilocode/encryption';
import { sealSecret, sealsWithKms, type SecretEncryption } from './secret-sealing';
import type { ProfileOwner, ProfileVarResponse } from './types';
import {
  buildOwnershipCondition,
  lockProfileOwnership,
  verifyProfileOwnership,
} from './profile-utils';
import { MAX_PROFILE_VARS } from '@kilocode/app-shared/agent-profile';
import { assertValidEnvironmentKey } from './environment-contracts';
import {
  assertNetworkSecretKeySpace,
  networkSecretColumns,
  validateNetworkSecretChanges,
} from './network-secret-storage';
import type { NetworkSecretInput } from '@kilocode/worker-utils/network-secrets';

/**
 * A profile's variable cap, shared with the repository-environment variable cap
 * so a profile contributes no more rows than one environment may hold.
 */
export { MAX_PROFILE_VARS };

/**
 * A network secret's policy, without the key and value the caller also passes.
 */
export type ProfileNetworkSecretPolicy = Omit<NetworkSecretInput, 'key' | 'value'>;

/**
 * The columns one variable contributes to its row, env variable or network
 * secret, before the profile id. Every write path builds its rows here so a
 * payload's delivery mode and its policy cannot be dropped by one path while
 * another honours them. A secret is sealed under the profile-scoped AAD its
 * reader derives, so `profileId` is the immutable id of the row's profile.
 */
export async function profileVarColumns(
  encryption: SecretEncryption,
  profileId: string,
  variable: {
    key: string;
    value: string;
    isSecret: boolean;
    networkSecret?: ProfileNetworkSecretPolicy;
  }
) {
  if (variable.networkSecret) {
    const input = {
      key: variable.key,
      value: variable.value,
      ...variable.networkSecret,
    };
    validateNetworkSecretChanges([input]);
    return networkSecretColumns(encryption, input, () =>
      buildAgentProfileNetworkSecretAad(profileId, variable.key)
    );
  }
  return {
    key: variable.key,
    value: variable.isSecret
      ? JSON.stringify(
          await sealSecret(encryption, variable.value, () =>
            buildAgentProfileVarAad(profileId, variable.key)
          )
        )
      : variable.value,
    is_secret: variable.isSecret,
    delivery: 'env' as const,
    allowed_hosts: null,
    injection_locations: null,
  };
}

/**
 * One variable in a batch write. `networkSecret` marks the row as a network
 * secret; otherwise it is an environment variable.
 */
export type ProfileVarSetInput = {
  key: string;
  value: string;
  isSecret: boolean;
  networkSecret?: ProfileNetworkSecretPolicy;
};

/**
 * Set or update a batch of environment variables, or network secrets when
 * `networkSecret` is provided, for a profile.
 *
 * The whole batch is validated and sealed before a single transaction opens,
 * then written as one profile row lock, one key lookup, and one multi-row
 * upsert. Duplicate keys are rejected before any database work so a multi-row
 * `ON CONFLICT DO UPDATE` never targets the same row twice.
 *
 * Network-secret inputs are validated (key, value, and host/injection policy)
 * and always stored encrypted with delivery `'network'` and their policy
 * columns. For environment variables, the value is encrypted only when
 * `isSecret` is true.
 *
 * A key's delivery mode is immutable: updating an existing key cannot switch it
 * between env and network. Env/network keys cannot collide, network secrets are
 * bounded by NETWORK_SECRET_LIMITS.MAX_SECRETS, and every new key passes the
 * environment-key rules. A profile holds at most MAX_PROFILE_VARS variables; an
 * update to an existing key skips the profile cap, and only an update to an
 * existing env key skips fresh env-key validation.
 */
export async function setVars(
  db: WorkerDb,
  encryption: SecretEncryption,
  profileId: string,
  vars: readonly ProfileVarSetInput[],
  owner: ProfileOwner
): Promise<void> {
  if (vars.length === 0) return;

  const seen = new Set<string>();
  for (const variable of vars) {
    if (seen.has(variable.key)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Duplicate environment variable key: ${variable.key}`,
      });
    }
    seen.add(variable.key);
  }

  // A caller that does not hold the profile is refused before any Cloud KMS call; the locked
  // check below still decides the write.
  if (
    sealsWithKms(encryption) &&
    vars.some(variable => variable.isSecret || variable.networkSecret !== undefined)
  ) {
    await verifyProfileOwnership(db, profileId, owner);
  }
  // Sealed before the transaction, so no profile lock is held across Cloud KMS.
  const rows = await mapWithKmsConcurrency(vars, async variable => ({
    profile_id: profileId,
    ...(await profileVarColumns(encryption, profileId, variable)),
  }));

  await db.transaction(async tx => {
    // Lock the owning profile row so ownership, the key lookup, the cap check
    // and the write are one serialized unit, keeping concurrent writes within the cap.
    await lockProfileOwnership(tx, profileId, owner);

    const heldKeys = await tx
      .select({
        key: agent_environment_profile_vars.key,
        delivery: agent_environment_profile_vars.delivery,
      })
      .from(agent_environment_profile_vars)
      .where(eq(agent_environment_profile_vars.profile_id, profileId));

    const heldByKey = new Map(heldKeys.map(row => [row.key, row.delivery]));
    for (const row of rows) {
      const current = heldByKey.get(row.key);
      if (current !== undefined && current !== row.delivery) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `"${row.key}" cannot be both an environment variable and a network secret`,
        });
      }
    }

    const envKeys = new Set(heldKeys.filter(row => row.delivery === 'env').map(row => row.key));
    const networkKeys = new Set(
      heldKeys.filter(row => row.delivery === 'network').map(row => row.key)
    );
    for (const row of rows) {
      if (row.delivery === 'network') networkKeys.add(row.key);
      else envKeys.add(row.key);
    }
    assertNetworkSecretKeySpace(envKeys, networkKeys);

    const newRows = rows.filter(row => !heldByKey.has(row.key));
    if (newRows.length > 0) {
      for (const row of newRows) assertValidEnvironmentKey(row.key);
      if (heldKeys.length + newRows.length > MAX_PROFILE_VARS) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Profiles are limited to ${MAX_PROFILE_VARS} variables`,
        });
      }
    }

    await tx
      .insert(agent_environment_profile_vars)
      .values(rows)
      .onConflictDoUpdate({
        target: [agent_environment_profile_vars.profile_id, agent_environment_profile_vars.key],
        set: {
          value: sql`excluded.value`,
          is_secret: sql`excluded.is_secret`,
          delivery: sql`excluded.delivery`,
          allowed_hosts: sql`excluded.allowed_hosts`,
          injection_locations: sql`excluded.injection_locations`,
          updated_at: new Date().toISOString(),
        },
      });
  });
}

/**
 * Set or update one environment variable, or a network secret when
 * `networkSecret` is provided, for a profile. Delegates to {@link setVars}.
 */
export async function setVar(
  db: WorkerDb,
  encryption: SecretEncryption,
  profileId: string,
  key: string,
  value: string,
  isSecret: boolean,
  owner: ProfileOwner,
  networkSecret?: ProfileNetworkSecretPolicy
): Promise<void> {
  await setVars(db, encryption, profileId, [{ key, value, isSecret, networkSecret }], owner);
}

/**
 * Delete an environment variable from a profile.
 */
export async function deleteVar(
  db: WorkerDb,
  profileId: string,
  key: string,
  owner: ProfileOwner
): Promise<void> {
  await verifyProfileOwnership(db, profileId, owner);

  const result = await db
    .delete(agent_environment_profile_vars)
    .where(
      and(
        eq(agent_environment_profile_vars.profile_id, profileId),
        eq(agent_environment_profile_vars.key, key)
      )
    )
    .returning();

  if (result.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Environment variable not found',
    });
  }
}

/**
 * List all variables for a profile.
 * Secret values are masked as '***'.
 */
export async function listVars(
  db: WorkerDb,
  profileId: string,
  owner: ProfileOwner
): Promise<ProfileVarResponse[]> {
  const rows = await db
    .select({
      profileId: agent_environment_profiles.id,
      key: agent_environment_profile_vars.key,
      value: sql<string>`
        CASE
          WHEN ${agent_environment_profile_vars.is_secret} = true OR ${agent_environment_profile_vars.delivery} = 'network'
          THEN '***'
          ELSE ${agent_environment_profile_vars.value}
        END
      `.as('value'),
      isSecret: agent_environment_profile_vars.is_secret,
      delivery: agent_environment_profile_vars.delivery,
      allowedHosts: agent_environment_profile_vars.allowed_hosts,
      locations: agent_environment_profile_vars.injection_locations,
      createdAt: agent_environment_profile_vars.created_at,
      updatedAt: agent_environment_profile_vars.updated_at,
    })
    .from(agent_environment_profiles)
    .leftJoin(
      agent_environment_profile_vars,
      eq(agent_environment_profile_vars.profile_id, agent_environment_profiles.id)
    )
    .where(and(eq(agent_environment_profiles.id, profileId), buildOwnershipCondition(owner)))
    .orderBy(agent_environment_profile_vars.key);

  if (rows.length === 0) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  }

  const vars: ProfileVarResponse[] = [];
  for (const row of rows) {
    if (row.key === null || row.createdAt === null || row.updatedAt === null) continue;
    vars.push({
      key: row.key,
      value: row.value,
      isSecret: row.isSecret ?? false,
      delivery: row.delivery ?? undefined,
      allowedHosts: row.allowedHosts,
      locations: row.locations,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return vars;
}

export async function listVarsForProfile(
  db: WorkerDb,
  profileId: string
): Promise<ProfileVarResponse[]> {
  const vars = await db
    .select({
      key: agent_environment_profile_vars.key,
      value: sql<string>`
        CASE
          WHEN ${agent_environment_profile_vars.is_secret} = true OR ${agent_environment_profile_vars.delivery} = 'network'
          THEN '***'
          ELSE ${agent_environment_profile_vars.value}
        END
      `.as('value'),
      isSecret: agent_environment_profile_vars.is_secret,
      delivery: agent_environment_profile_vars.delivery,
      allowedHosts: agent_environment_profile_vars.allowed_hosts,
      locations: agent_environment_profile_vars.injection_locations,
      createdAt: agent_environment_profile_vars.created_at,
      updatedAt: agent_environment_profile_vars.updated_at,
    })
    .from(agent_environment_profile_vars)
    .where(eq(agent_environment_profile_vars.profile_id, profileId))
    .orderBy(agent_environment_profile_vars.key);

  return vars;
}

/**
 * Internal type for vars returned for session preparation.
 */
export type VarForSession = {
  key: string;
  value: string; // Plaintext for non-secrets. Env secrets store the encryption-envelope JSON; network secrets store wrapper JSON (`{ network: envelope }` or `{ aws: ref }`).
  isSecret: boolean;
  delivery?: 'env' | 'network';
  allowedHosts?: string[] | null;
  locations?: string[] | null;
};

/**
 * Get all variables for a profile for session preparation.
 * Returns stored secret values undecrypted: the encryption-envelope JSON for
 * env secrets, and network-secret wrapper JSON (`{ network: envelope }` or
 * `{ aws: ref }`) for network secrets.
 * This is an internal function - no ownership check.
 */
export async function getVarsForSession(db: WorkerDb, profileId: string): Promise<VarForSession[]> {
  const vars = await db
    .select({
      key: agent_environment_profile_vars.key,
      value: agent_environment_profile_vars.value,
      isSecret: agent_environment_profile_vars.is_secret,
      delivery: agent_environment_profile_vars.delivery,
      allowedHosts: agent_environment_profile_vars.allowed_hosts,
      locations: agent_environment_profile_vars.injection_locations,
    })
    .from(agent_environment_profile_vars)
    .where(eq(agent_environment_profile_vars.profile_id, profileId));

  return vars;
}
