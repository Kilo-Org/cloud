import { randomUUID } from 'crypto';
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import {
  agent_environment_profiles,
  cloud_agent_webhook_triggers,
  kilocode_users,
  magic_link_tokens,
  organization_memberships,
  organizations,
  passkey_credentials,
  pending_auth_links,
  platform_bot_grants,
  user_auth_provider,
} from '@kilocode/db/schema';
import { getDeliveredEmailAddress, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { isGmailEmailDomain } from '@kilocode/uts-contracts';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  prepareOpenAiIdentityHasher,
  reserveOpenAiIdentities,
} from '@/lib/user/blocked-openai-identities';
import {
  clearOpenAiChatGptConnection,
  openAiChatGptPersonalOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { DeletionHmacCredentialUnavailableError } from '@/lib/user/deletion-queue/deletion-hmac';
import { deleteUserPasskeys, revokeUserSessions } from '@/lib/user/session-revocation';
import { enqueueWebhookTriggerErasure } from '@kilocode/db/external-side-effect-outbox';
import {
  flushWebhookTriggerErasureForUser,
  WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
} from '@/lib/user/webhook-trigger-erasure';
import {
  credentialResetAuthorityEvent,
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { evictBotInferenceTokens } from '@/lib/bot/inference-token-cache';

export type MagicLinkRecoveryResult = {
  removedProviders: AuthProviderId[];
  removedPasskeyCount: number;
  revokedDeviceSessionCount: number;
  /** Identifies this reset by the browser-session pepper it installed, without revealing it. */
  rotationId: string;
};

/** The account's primary mailbox is already the email sign-in method of another account. */
export class RecoveryMailboxOwnedElsewhereError extends Error {
  constructor() {
    super('The primary mailbox is the email sign-in method of another account');
    this.name = 'RecoveryMailboxOwnedElsewhereError';
  }
}

/** A non-superadmin attempted to reset a superadmin account's credentials. */
export class SuperadminRecoveryForbiddenError extends Error {
  constructor() {
    super('Only a superadmin can reset login credentials for a superadmin account');
    this.name = 'SuperadminRecoveryForbiddenError';
  }
}

/**
 * Locks every email method of the delivered `mailbox`, whatever spelling it was stored under: a
 * magic-link sign-in stores the address as typed, while UTS and the mirror compare delivered
 * forms. `kept` means this account already holds the method under the delivered spelling.
 */
async function lockMailboxMethod(
  tx: DrizzleTransaction,
  kiloUserId: string,
  mailbox: string
): Promise<'owned_elsewhere' | 'kept' | 'absent'> {
  const rows = await tx
    .select({
      kilo_user_id: user_auth_provider.kilo_user_id,
      provider_account_id: user_auth_provider.provider_account_id,
    })
    .from(user_auth_provider)
    .where(
      and(
        eq(user_auth_provider.provider, 'email'),
        or(
          eq(user_auth_provider.provider_account_id, mailbox),
          sql`lower(${user_auth_provider.email}) = ${mailbox}`
        ),
        sql`lower(btrim(${user_auth_provider.provider_account_id})) = ${mailbox}`
      )
    )
    .for('update');
  if (rows.some(row => row.kilo_user_id !== kiloUserId)) return 'owned_elsewhere';
  return rows.some(row => row.provider_account_id === mailbox) ? 'kept' : 'absent';
}

/**
 * Resets an account to magic-link sign-in and evicts whoever held it.
 *
 * The account keeps exactly one sign-in method, the email method for its
 * delivered primary mailbox. Removing the other provider rows alone restores the
 * owner's access but leaves a prior holder signed in, so the same transaction
 * rotates the browser-session and API-token peppers, revokes the remaining
 * sessions through `revokeUserSessions`, and deletes the account's passkeys,
 * which sign in by credential id alone. A failure in any step rolls back the
 * provider deletion with it.
 *
 * UTS applies the same reset as one `credential-reset` effect: it revokes
 * everything the account holds, keeps or adds only the mailbox method, and
 * quarantines the account when it cannot leave that method usable. Standalone
 * removals would land before UTS knew of the mailbox method and quarantine a
 * recoverable account, and leaving retirement to the next mirror snapshot
 * would keep the removed methods signing in whenever UTS refused that snapshot.
 *
 * Once a held reset is prepared, UTS holds the subject until the commit, so a
 * mailbox method another account claims after that point no longer aborts the
 * reset: the account keeps no method on the Web side, and UTS quarantines it.
 *
 * Returns null when the user does not exist.
 */
export async function resetAccountToMagicLink(
  kiloUserId: string,
  options?: { allowSuperadmin?: boolean }
): Promise<MagicLinkRecoveryResult | null> {
  const allowSuperadmin = options?.allowSuperadmin === true;
  const webSessionRotation = newPepperRotation();
  const actor = 'system:account-recovery';
  const sourceProviders = eq(user_auth_provider.kilo_user_id, kiloUserId);
  const hashOpenAiIdentity = await prepareOpenAiIdentityHasher();
  const apply = async (tx: DrizzleTransaction, held: boolean) => {
    const [existing] = await tx
      .select({
        id: kilocode_users.id,
        isSuperAdmin: kilocode_users.is_super_admin,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, kiloUserId))
      .for('update');
    if (!existing) return null;
    if (existing.isSuperAdmin && !allowSuperadmin) {
      throw new SuperadminRecoveryForbiddenError();
    }
    const [user] = await tx
      .update(kilocode_users)
      .set({ web_session_pepper: webSessionRotation.pepper, api_token_pepper: randomUUID() })
      .where(eq(kilocode_users.id, kiloUserId))
      .returning({ id: kilocode_users.id, email: kilocode_users.google_user_email });
    if (!user) return null;
    // Retire every pre-reset mailbox proof and pending link bound to this
    // account, in the same transaction: an unspent sign-in code or pending
    // link issued before the reset must not survive it as authority. Claimed
    // rows go too: a link claimed before the reset is completing against the
    // pre-reset account, and leaving the row lets its completion reattach a
    // provider after the reset.
    await tx.delete(pending_auth_links).where(eq(pending_auth_links.kilo_user_id, kiloUserId));
    // Personal webhook triggers run under the account's recovered authority.
    // Delete them with their durable Trigger DO cleanup in this transaction;
    // organization triggers belong to the organization and stay intact.
    // A single DELETE ... RETURNING captures every row it removes, so a
    // concurrent insert between a separate SELECT and DELETE cannot have its
    // Trigger DO erased without being enqueued for cleanup.
    const personalWebhookTriggers = await tx
      .delete(cloud_agent_webhook_triggers)
      .where(
        and(
          eq(cloud_agent_webhook_triggers.user_id, kiloUserId),
          isNull(cloud_agent_webhook_triggers.organization_id)
        )
      )
      .returning({
        id: cloud_agent_webhook_triggers.id,
        triggerId: cloud_agent_webhook_triggers.trigger_id,
      });
    const personalWebhookTriggerIds = personalWebhookTriggers.map(row => row.triggerId);
    const personalTriggerRowIds =
      personalWebhookTriggers.length > 0
        ? Object.fromEntries(personalWebhookTriggers.map(row => [row.triggerId, row.id]))
        : undefined;
    const ownedProfileIds = (
      await tx
        .select({ id: agent_environment_profiles.id })
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.owned_by_user_id, kiloUserId))
    ).map(row => row.id);
    const organizationProfileTriggers =
      ownedProfileIds.length === 0
        ? []
        : await tx
            .select({
              id: cloud_agent_webhook_triggers.id,
              triggerId: cloud_agent_webhook_triggers.trigger_id,
              organizationId: cloud_agent_webhook_triggers.organization_id,
              profileId: cloud_agent_webhook_triggers.profile_id,
            })
            .from(cloud_agent_webhook_triggers)
            .where(
              and(
                isNotNull(cloud_agent_webhook_triggers.organization_id),
                inArray(cloud_agent_webhook_triggers.profile_id, ownedProfileIds)
              )
            )
            .for('update');
    const clearedOrganizationProfileTriggerIds =
      organizationProfileTriggers.length === 0
        ? new Set<string>()
        : new Set(
            (
              await tx
                .update(cloud_agent_webhook_triggers)
                .set({ profile_id: null })
                .where(
                  and(
                    inArray(
                      cloud_agent_webhook_triggers.id,
                      organizationProfileTriggers.map(row => row.id)
                    ),
                    inArray(cloud_agent_webhook_triggers.profile_id, ownedProfileIds)
                  )
                )
                .returning({ id: cloud_agent_webhook_triggers.id })
            ).map(row => row.id)
          );
    const directOrganizationIds = (
      await tx
        .select({ organizationId: organization_memberships.organization_id })
        .from(organization_memberships)
        .innerJoin(
          organizations,
          and(
            eq(organizations.id, organization_memberships.organization_id),
            isNull(organizations.deleted_at)
          )
        )
        .where(eq(organization_memberships.kilo_user_id, kiloUserId))
    ).map(row => row.organizationId);
    let organizationCreatorDetach: { organizationIds: string[]; createdBefore: string } | undefined;
    if (directOrganizationIds.length > 0) {
      const memberOrganizationTriggerRows = await tx
        .select({ organizationId: cloud_agent_webhook_triggers.organization_id })
        .from(cloud_agent_webhook_triggers)
        .where(
          and(
            isNotNull(cloud_agent_webhook_triggers.organization_id),
            inArray(cloud_agent_webhook_triggers.organization_id, directOrganizationIds),
            inArray(cloud_agent_webhook_triggers.target_type, ['cloud_agent', 'cloud_agent_chat'])
          )
        );
      const organizationIds = [
        ...new Set(
          memberOrganizationTriggerRows.flatMap(row =>
            row.organizationId ? [row.organizationId] : []
          )
        ),
      ];
      if (organizationIds.length > 0) {
        const result = await tx.execute<{ cutoff: string }>(
          sql`SELECT clock_timestamp()::text AS cutoff`
        );
        const createdBefore = result.rows[0]?.cutoff;
        if (createdBefore) {
          organizationCreatorDetach = { organizationIds, createdBefore };
        }
      }
    }
    const organizationTriggers = organizationProfileTriggers.flatMap(row =>
      row.organizationId && clearedOrganizationProfileTriggerIds.has(row.id)
        ? [
            {
              triggerId: row.triggerId,
              organizationId: row.organizationId,
              rowId: row.id,
              ...(row.profileId ? { clearedProfileId: row.profileId } : {}),
            },
          ]
        : []
    );
    if (
      personalWebhookTriggerIds.length > 0 ||
      organizationTriggers.length > 0 ||
      organizationCreatorDetach
    ) {
      await enqueueWebhookTriggerErasure(tx, {
        userId: kiloUserId,
        personalTriggerIds: personalWebhookTriggerIds,
        ...(personalTriggerRowIds ? { personalTriggerRowIds } : {}),
        organizationTriggers,
        ...(organizationCreatorDetach ? { organizationCreatorDetach } : {}),
      });
    }
    // Delegated credentials prove the removed methods, not the mailbox: the
    // personal ChatGPT connection and live bot grants die with the reset,
    // and the Discord membership state the removed Discord method proved is
    // cleared with them.
    await clearOpenAiChatGptConnection(openAiChatGptPersonalOwner(kiloUserId), tx);
    await tx
      .update(platform_bot_grants)
      .set({
        provider_account_id: null,
        revoked_at: sql`coalesce(${platform_bot_grants.revoked_at}, now())`,
      })
      .where(eq(platform_bot_grants.kilo_user_id, kiloUserId));
    await tx
      .update(kilocode_users)
      .set({ discord_server_membership_verified_at: null })
      .where(eq(kilocode_users.id, kiloUserId));
    // Tokens are stored under the delivered address at issuance, so a lookup
    // by the account's exact or normalized spelling misses mixed-case and
    // `+tag`/Gmail-dot spellings of the same mailbox. Scan the account's
    // normalized domain but preserve alias tokens owned by a different account.
    const normalizedAccountEmail = normalizeEmail(user.email);
    const accountDomain = normalizedAccountEmail.slice(normalizedAccountEmail.lastIndexOf('@') + 1);
    const candidateDomains = isGmailEmailDomain(accountDomain)
      ? ['gmail.com', 'googlemail.com']
      : [accountDomain];
    const candidates = await tx
      .select({ token_hash: magic_link_tokens.token_hash, email: magic_link_tokens.email })
      .from(magic_link_tokens)
      .where(
        and(
          inArray(sql`lower(split_part(${magic_link_tokens.email}, '@', 2))`, candidateDomains),
          isNull(magic_link_tokens.consumed_at)
        )
      );
    const matchingTokens = candidates.filter(
      row => normalizeEmail(row.email) === normalizedAccountEmail
    );
    const accountEmail = user.email.toLowerCase();
    const aliases = new Set<string>();
    for (const { email } of matchingTokens) {
      const address = email.toLowerCase();
      if (address !== accountEmail) aliases.add(address);
    }
    const ownedAliases = new Set<string>();
    if (aliases.size > 0) {
      const lowerUserEmail = sql<string>`lower(${kilocode_users.google_user_email})`;
      const otherUsers = await tx
        .select({ email: lowerUserEmail })
        .from(kilocode_users)
        .where(and(ne(kilocode_users.id, kiloUserId), inArray(lowerUserEmail, [...aliases])));
      for (const { email } of otherUsers) ownedAliases.add(email);
    }
    const retireHashes = matchingTokens
      .filter(row => !ownedAliases.has(row.email.toLowerCase()))
      .map(row => row.token_hash);
    if (retireHashes.length > 0) {
      await tx.delete(magic_link_tokens).where(inArray(magic_link_tokens.token_hash, retireHashes));
    }
    if (!webAuthorityEnabled()) {
      await revokeInternalReadProxyForSubjects(tx, [kiloUserId], 'permission_revoked');
    }
    const mailbox = getDeliveredEmailAddress(user.email);
    const reset = credentialResetAuthorityEvent(mailbox, actor);
    const method = await lockMailboxMethod(tx, kiloUserId, mailbox);
    if (method === 'owned_elsewhere' && !held) throw new RecoveryMailboxOwnedElsewhereError();
    await reserveOpenAiIdentities(tx, kiloUserId, hashOpenAiIdentity);
    // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-reset
    const removed = await tx
      .delete(user_auth_provider)
      .where(
        and(
          sourceProviders,
          sql`(${user_auth_provider.provider}, ${user_auth_provider.provider_account_id}) <> ('email', ${mailbox})`
        )
      )
      .returning({ provider: user_auth_provider.provider });
    if (method === 'absent') {
      // The row lock above cannot cover a row that does not exist yet, so a concurrent sign-in
      // can still create it: settle that race on the key instead of surfacing a raw 23505.
      const [inserted] = await tx
        .insert(user_auth_provider)
        .values({
          kilo_user_id: kiloUserId,
          provider: 'email',
          provider_account_id: mailbox,
          email: mailbox,
          avatar_url: '',
        })
        .onConflictDoNothing()
        .returning({ kilo_user_id: user_auth_provider.kilo_user_id });
      if (!inserted && !held && (await lockMailboxMethod(tx, kiloUserId, mailbox)) !== 'kept') {
        throw new RecoveryMailboxOwnedElsewhereError();
      }
    }

    const revokedSessionIds = await revokeUserSessions(tx, kiloUserId, {
      stepUp: 'account_recovery',
      deviceSession: 'account_recovery',
    });
    // oxlint-disable-next-line drizzle/credential-delete-owner -- credential-reset
    const removedPasskeyCount = await deleteUserPasskeys(tx, kiloUserId, {
      kind: 'covered',
      by: 'credential-reset',
    });
    if (!held && webAuthorityEnabled()) await enqueueUserAuthority(tx, kiloUserId, reset);

    return {
      removedProviders: removed.map(row => row.provider),
      removedPasskeyCount,
      revokedSessionIds,
      reset,
      webhookTriggerCleanupQueued:
        personalWebhookTriggerIds.length > 0 ||
        organizationTriggers.length > 0 ||
        organizationCreatorDetach !== undefined,
    };
  };
  // The hold plans once to prepare UTS and again inside the commit. Only the first plan may
  // refuse the reset; after the prepare, `apply` lets UTS contain a late mailbox conflict.
  let planned = false;
  const outcome = (await requiresWebAuthorityHold(kiloUserId))
    ? await runHeldWebAuthorityMutation({
        subject: kiloUserId,
        async plan(tx) {
          const [user] = await tx
            .select({
              id: kilocode_users.id,
              email: kilocode_users.google_user_email,
              pepper: kilocode_users.web_session_pepper,
              isSuperAdmin: kilocode_users.is_super_admin,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, kiloUserId))
            .for('update');
          if (!user) return null;
          if (user.isSuperAdmin && !allowSuperadmin) {
            throw new SuperadminRecoveryForbiddenError();
          }
          const mailbox = getDeliveredEmailAddress(user.email);
          if (!planned && (await lockMailboxMethod(tx, kiloUserId, mailbox)) === 'owned_elsewhere')
            throw new RecoveryMailboxOwnedElsewhereError();
          planned = true;
          const providers = await tx
            .select({
              provider: user_auth_provider.provider,
              provider_account_id: user_auth_provider.provider_account_id,
              created: user_auth_provider.created_at,
            })
            .from(user_auth_provider)
            .where(sourceProviders)
            .orderBy(user_auth_provider.provider, user_auth_provider.provider_account_id)
            .for('update');
          // Refuse before UTS holds the account: `apply` could not reserve the identity.
          if (hashOpenAiIdentity instanceof Error && providers.some(p => p.provider === 'openai'))
            throw hashOpenAiIdentity;
          await tx
            .select({ id: passkey_credentials.credential_id })
            .from(passkey_credentials)
            .where(eq(passkey_credentials.kilo_user_id, kiloUserId))
            .orderBy(passkey_credentials.credential_id)
            .for('update');
          return {
            mutation: [
              'account-recovery',
              user.email,
              user.pepper,
              ...providers.flatMap(row => [row.provider, row.provider_account_id, row.created]),
            ],
            effects: [credentialResetAuthorityEvent(mailbox, actor)],
          };
        },
        async apply(tx) {
          const value = await apply(tx, true);
          return { value, effects: value ? [value.reset] : [] };
        },
      })
    : await withWebAuthorityWriter(tx => apply(tx, false));

  if (!outcome) return null;

  evictBotInferenceTokens({ subject: kiloUserId });

  for (const sessionId of outcome.revokedSessionIds) {
    invalidateDeviceSession(sessionId);
  }

  await scheduleDeviceSessionRealtimeClose({ kiloUserId });

  if (outcome.webhookTriggerCleanupQueued) {
    try {
      await flushWebhookTriggerErasureForUser(kiloUserId, {
        deadlineMs: Date.now() + WEBHOOK_TRIGGER_ERASURE_CLEANUP_BUDGET_MS,
      });
    } catch (error) {
      console.warn('Webhook trigger erasure deferred', {
        errorName: error instanceof Error ? error.name : 'Unknown',
      });
    }
  }

  return {
    removedProviders: outcome.removedProviders,
    removedPasskeyCount: outcome.removedPasskeyCount,
    revokedDeviceSessionCount: outcome.revokedSessionIds.length,
    rotationId: webSessionRotation.rotationId,
  };
}

const RETRYABLE_POSTGRES_CODES: Record<string, true> = {
  '40001': true,
  '40P01': true,
  '55P03': true,
  '57014': true,
  '08000': true,
  '08003': true,
  '08006': true,
};

/** Whether a failed reset hit a transient database condition that a retry can clear. */
export function isRetryableRecoveryError(error: unknown): boolean {
  if (error instanceof DeletionHmacCredentialUnavailableError) return true;
  const code = getPostgresErrorCode(error);
  return code !== null && RETRYABLE_POSTGRES_CODES[code] === true;
}
