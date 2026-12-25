import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_vars } from '@kilocode/db/schema';
import { eq, and, inArray, sql } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import {
  buildAgentProfileNetworkSecretAad,
  buildAgentProfileVarAad,
  mapWithKmsConcurrency,
} from '@kilocode/encryption';
import { sealSecret, sealsWithKms, type SecretEncryption } from './secret-sealing';
import type { ProfileOwner, ProfileVarResponse } from './types';
import { lockProfileOwnership, verifyProfileOwnership } from './profile-utils';
import { MAX_PROFILE_VARS } from '@kilocode/app-shared/agent-profile';
import { assertValidEnvironmentKey } from './environment-contracts';
import {
  assertNetworkSecretKeySpace,
  networkSecretColumns,
  validateNetworkSecretChanges,
} from './network-secret-storage';
import type {
  NetworkSecretChange,
  NetworkSecretInput,
} from '@kilocode/worker-utils/network-secrets';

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
 * Set or update an environment variable, or a network secret when
 * `networkSecret` is provided, for a profile.
 *
 * Network-secret inputs are validated (key, value, and host/injection policy)
 * and always stored encrypted with delivery `'network'` and their policy
 * columns. For environment variables, the value is encrypted only when
 * `isSecret` is true.
 *
 * A key's delivery mode is immutable: updating an existing key cannot switch it
 * between env and network. Env/network keys cannot collide, network secrets are
 * bounded by NETWORK_SECRET_LIMITS.MAX_SECRETS, and every write passes the
 * environment-key rules for new env keys. A profile holds at most
 * MAX_PROFILE_VARS variables; an update to an existing key skips the profile
 * cap, and only an update to an existing env key skips fresh env-key validation.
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
  // A caller that does not hold the profile is refused before any Cloud KMS call; the locked
  // check below still decides the write.
  if (sealsWithKms(encryption) && (isSecret || networkSecret !== undefined)) {
    await verifyProfileOwnership(db, profileId, owner);
  }
  // Sealed before the transaction, so no profile lock is held across Cloud KMS.
  const columns = await profileVarColumns(encryption, profileId, {
    key,
    value,
    isSecret,
    networkSecret,
  });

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
    const current = heldKeys.find(row => row.key === key);
    if (current && current.delivery !== columns.delivery) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `"${key}" cannot be both an environment variable and a network secret`,
      });
    }
    assertNetworkSecretKeySpace(
      heldKeys.filter(row => row.delivery === 'env').map(row => row.key),
      [
        ...heldKeys.filter(row => row.delivery === 'network').map(row => row.key),
        ...(networkSecret ? [key] : []),
      ]
    );

    if (!heldKeys.some(row => row.key === key)) {
      assertValidEnvironmentKey(key);
      if (heldKeys.length >= MAX_PROFILE_VARS) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: `Profiles are limited to ${MAX_PROFILE_VARS} variables`,
        });
      }
    }

    await tx
      .insert(agent_environment_profile_vars)
      .values({
        profile_id: profileId,
        ...columns,
      })
      .onConflictDoUpdate({
        target: [agent_environment_profile_vars.profile_id, agent_environment_profile_vars.key],
        set: {
          ...columns,
          updated_at: new Date().toISOString(),
        },
      });
  });
}

/**
 * Apply a batch of network-secret deletions and upserts to a profile in one
 * row-locked transaction.
 *
 * Every change is validated before any Cloud KMS call or write. Upserts are
 * sealed concurrently outside the transaction, then the post-delete and
 * post-upsert key set is checked for delivery-mode immutability, env/network
 * key-space disjointness, the network-secret cap, and the profile variable cap
 * before a single batched delete and insert run.
 */
export async function applyNetworkSecretChanges(
  db: WorkerDb,
  encryption: SecretEncryption,
  profileId: string,
  changes: readonly NetworkSecretChange[],
  owner: ProfileOwner
): Promise<void> {
  validateNetworkSecretChanges(changes);
  const deleteKeys = changes.flatMap(change => ('delete' in change ? [change.key] : []));
  const upserts = changes.flatMap(change => ('delete' in change ? [] : [change]));

  // A caller that does not hold the profile is refused before any Cloud KMS call; the locked
  // check below still decides the write.
  if (sealsWithKms(encryption) && upserts.length > 0) {
    await verifyProfileOwnership(db, profileId, owner);
  }
  // Sealed before the transaction, so no profile lock is held across Cloud KMS.
  const columns = await mapWithKmsConcurrency(upserts, input =>
    networkSecretColumns(encryption, input, () =>
      buildAgentProfileNetworkSecretAad(profileId, input.key)
    )
  );

  await db.transaction(async tx => {
    await lockProfileOwnership(tx, profileId, owner);

    const heldKeys = await tx
      .select({
        key: agent_environment_profile_vars.key,
        delivery: agent_environment_profile_vars.delivery,
      })
      .from(agent_environment_profile_vars)
      .where(eq(agent_environment_profile_vars.profile_id, profileId));
    const heldByKey = new Map(heldKeys.map(row => [row.key, row]));
    const deleteSet = new Set(deleteKeys);
    for (const key of deleteKeys) {
      const current = heldByKey.get(key);
      if (current && current.delivery !== 'network') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `"${key}" is not a network secret`,
        });
      }
    }
    const remaining = heldKeys.filter(row => !deleteSet.has(row.key));

    for (const input of upserts) {
      const current = heldByKey.get(input.key);
      if (current && current.delivery !== 'network') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `"${input.key}" cannot be both an environment variable and a network secret`,
        });
      }
    }

    const envKeys = remaining.filter(row => row.delivery === 'env').map(row => row.key);
    const networkKeys = new Set(
      remaining.filter(row => row.delivery === 'network').map(row => row.key)
    );
    for (const input of upserts) networkKeys.add(input.key);
    assertNetworkSecretKeySpace(envKeys, networkKeys);

    const addedKeys = upserts.filter(input => !heldByKey.has(input.key)).length;
    if (addedKeys > 0 && remaining.length + addedKeys > MAX_PROFILE_VARS) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: `Profiles are limited to ${MAX_PROFILE_VARS} variables`,
      });
    }

    if (deleteKeys.length > 0) {
      await tx
        .delete(agent_environment_profile_vars)
        .where(
          and(
            eq(agent_environment_profile_vars.profile_id, profileId),
            eq(agent_environment_profile_vars.delivery, 'network'),
            inArray(agent_environment_profile_vars.key, deleteKeys)
          )
        );
    }

    if (columns.length > 0) {
      await tx
        .insert(agent_environment_profile_vars)
        .values(columns.map(column => ({ profile_id: profileId, ...column })))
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
    }
  });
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
  await verifyProfileOwnership(db, profileId, owner);
  return listVarsForProfile(db, profileId);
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
