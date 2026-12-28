import 'server-only';
import { and, eq, sql } from 'drizzle-orm';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { user_github_app_tokens, user_github_forge_grants } from '@kilocode/db/schema';
import {
  assertGitHubIdentityPrecondition,
  GitHubIdentityConflictError,
  hasActiveGitHubDisconnectReservation,
  tryLockGitHubGrant,
  tryLockGitHubIdentityWrites,
  type GitHubIdentityPrecondition,
} from '@kilocode/db/github-identity';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  bindGitHubForgeGrant,
  retireAbandonedGitHubForgeGrant,
  retireGitHubForgeGrants,
  type GitHubForgeGrantConsent,
} from './forge-grant';

const LOCK_NOT_AVAILABLE = '55P03';

async function findStoreConflict(
  reader: DrizzleConnection,
  values: typeof user_github_app_tokens.$inferInsert,
  existing: typeof user_github_app_tokens.$inferSelect | undefined
) {
  const [owner] = await reader
    .select({ kiloUserId: user_github_app_tokens.kilo_user_id })
    .from(user_github_app_tokens)
    .where(
      and(
        eq(user_github_app_tokens.github_user_id, values.github_user_id),
        eq(user_github_app_tokens.github_app_type, 'standard')
      )
    )
    .limit(1);
  if (owner && owner.kiloUserId !== values.kilo_user_id) {
    return { status: 'already_connected_to_another_account' } as const;
  }
  if (existing && existing.github_user_id !== values.github_user_id) {
    return { status: 'disconnect_existing_identity_first' } as const;
  }
  return null;
}

export async function storeGitHubIdentity(
  values: typeof user_github_app_tokens.$inferInsert,
  expected: GitHubIdentityPrecondition,
  forgeGrantConsent?: GitHubForgeGrantConsent
) {
  const precheckExisting = await assertGitHubIdentityPrecondition(
    db,
    values.kilo_user_id,
    expected
  );
  const precheckConflict = await findStoreConflict(db, values, precheckExisting);
  if (precheckConflict) return precheckConflict;

  const generation = crypto.randomUUID();
  const forgeGrant = forgeGrantConsent ? await forgeGrantConsent() : null;
  const stored = await db
    .transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      if (!(await tryLockGitHubIdentityWrites(tx, values.kilo_user_id))) {
        throw new GitHubIdentityConflictError();
      }
      if (!(await tryLockGitHubGrant(tx, values.github_user_id))) {
        throw new GitHubIdentityConflictError();
      }
      const existing = await assertGitHubIdentityPrecondition(tx, values.kilo_user_id, expected);
      const conflict = await findStoreConflict(tx, values, existing);
      if (conflict) return conflict;
      if (existing && (await hasActiveGitHubDisconnectReservation(tx, existing.id))) {
        throw new GitHubIdentityConflictError();
      }
      if (existing) {
        await tx
          .update(user_github_forge_grants)
          .set({ next_retire_attempt_at: sql`now()` })
          .where(
            and(
              eq(user_github_forge_grants.authorization_id, existing.id),
              eq(user_github_forge_grants.next_retire_attempt_at, sql`'infinity'::timestamptz`)
            )
          );
      }
      const replacement = {
        ...values,
        connection_generation: generation,
        revoked_at: null,
        revocation_reason: null,
        credential_version: sql`${user_github_app_tokens.credential_version} + 1`,
        updated_at: new Date().toISOString(),
      };
      const [authorization] = existing
        ? await tx
            .update(user_github_app_tokens)
            .set(replacement)
            .where(eq(user_github_app_tokens.id, existing.id))
            .returning()
        : await tx
            .insert(user_github_app_tokens)
            .values({ ...values, connection_generation: generation })
            .returning();
      if (forgeGrant != null) {
        await bindGitHubForgeGrant(tx, authorization.id, generation, forgeGrant);
      }
      return {
        status: 'connected',
        githubLogin: authorization.github_login,
        credentialSource: authorization.credential_source,
        expiresAt: authorization.access_token_expires_at
          ? new Date(authorization.access_token_expires_at).toISOString()
          : null,
        authorizationId: authorization.id,
        credentialVersion: authorization.credential_version,
      } as const;
    })
    .catch(async (error: unknown) => {
      if (forgeGrant != null) await retireAbandonedGitHubForgeGrant(forgeGrant);
      if (getPostgresErrorCode(error) === LOCK_NOT_AVAILABLE) {
        throw new GitHubIdentityConflictError();
      }
      throw error;
    });
  if (stored.status === 'connected') {
    await retireGitHubForgeGrants(stored.authorizationId);
  } else if (forgeGrant != null) {
    await retireAbandonedGitHubForgeGrant(forgeGrant);
  }
  return stored;
}
