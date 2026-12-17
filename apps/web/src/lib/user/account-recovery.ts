import { randomUUID } from 'crypto';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  kilocode_users,
  magic_link_tokens,
  passkey_credentials,
  pending_auth_links,
  platform_bot_grants,
  user_auth_provider,
} from '@kilocode/db/schema';
import { getDeliveredEmailAddress, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import type { AuthProviderId } from '@kilocode/db/schema-types';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { newPepperRotation } from '@kilocode/web-shared/lib/auth/pepper-rotation';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  clearOpenAiChatGptConnection,
  openAiChatGptPersonalOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { deleteUserPasskeys, revokeUserSessions } from '@/lib/user/session-revocation';
import {
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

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

async function requireMailboxMethodOwner(
  tx: DrizzleTransaction,
  kiloUserId: string,
  mailbox: string
) {
  const [owner] = await tx
    .select({ kilo_user_id: user_auth_provider.kilo_user_id })
    .from(user_auth_provider)
    .where(
      and(
        eq(user_auth_provider.provider, 'email'),
        eq(user_auth_provider.provider_account_id, mailbox)
      )
    )
    .for('update');
  if (owner && owner.kilo_user_id !== kiloUserId) throw new RecoveryMailboxOwnedElsewhereError();
  return owner !== undefined;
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
 * Removed methods and passkeys are not retired as standalone authority effects:
 * UTS would apply each removal before it learns of the email method and
 * quarantine the account for having none left. The `revoke` advances the
 * authority version instead, so the next mirror snapshot carries the email
 * method and UTS adds it before it retires what the snapshot no longer lists.
 *
 * Returns null when the user does not exist.
 */
export async function resetAccountToMagicLink(
  kiloUserId: string
): Promise<MagicLinkRecoveryResult | null> {
  const webSessionRotation = newPepperRotation();
  const actor = 'system:account-recovery';
  const revocation = { kind: 'revoke', body: { actor, reason: 'account_recovery' } } as const;
  const sourceProviders = eq(user_auth_provider.kilo_user_id, kiloUserId);
  const apply = async (tx: DrizzleTransaction, capture = true) => {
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
    const candidateDomains =
      accountDomain === 'gmail.com' ? ['gmail.com', 'googlemail.com'] : [accountDomain];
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
    const keepsMailbox = await requireMailboxMethodOwner(tx, kiloUserId, mailbox);
    const removed = await tx
      .delete(user_auth_provider)
      .where(
        and(
          sourceProviders,
          sql`(${user_auth_provider.provider}, ${user_auth_provider.provider_account_id}) <> ('email', ${mailbox})`
        )
      )
      .returning({ provider: user_auth_provider.provider });
    if (!keepsMailbox) {
      await tx.insert(user_auth_provider).values({
        kilo_user_id: kiloUserId,
        provider: 'email',
        provider_account_id: mailbox,
        email: mailbox,
        avatar_url: '',
      });
    }

    const revokedSessionIds = await revokeUserSessions(tx, kiloUserId, {
      stepUp: 'account_recovery',
      deviceSession: 'account_recovery',
    });
    const removedPasskeyCount = await deleteUserPasskeys(tx, kiloUserId);
    if (capture && webAuthorityEnabled()) {
      await enqueueUserAuthority(tx, kiloUserId, revocation);
    }

    return {
      removedProviders: removed.map(row => row.provider),
      removedPasskeyCount,
      revokedSessionIds,
    };
  };
  const outcome = (await requiresWebAuthorityHold(kiloUserId))
    ? await runHeldWebAuthorityMutation({
        subject: kiloUserId,
        async plan(tx) {
          const [user] = await tx
            .select({
              id: kilocode_users.id,
              email: kilocode_users.google_user_email,
              pepper: kilocode_users.web_session_pepper,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, kiloUserId))
            .for('update');
          if (!user) return null;
          // Refuse before UTS holds the subject, not after it prepared.
          await requireMailboxMethodOwner(tx, kiloUserId, getDeliveredEmailAddress(user.email));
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
          await tx
            .select({ id: passkey_credentials.credential_id })
            .from(passkey_credentials)
            .where(eq(passkey_credentials.kilo_user_id, kiloUserId))
            .for('update');
          return {
            mutation: [
              'account-recovery',
              user.email,
              user.pepper,
              ...providers.flatMap(row => [row.provider, row.provider_account_id, row.created]),
            ],
            effects: [revocation],
          };
        },
        async apply(tx) {
          const value = await apply(tx, false);
          return { value, effects: value ? [revocation] : [] };
        },
      })
    : await withWebAuthorityWriter(apply);

  if (!outcome) return null;

  for (const sessionId of outcome.revokedSessionIds) {
    invalidateDeviceSession(sessionId);
  }

  await scheduleDeviceSessionRealtimeClose({ kiloUserId });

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
  const code = getPostgresErrorCode(error);
  return code !== null && RETRYABLE_POSTGRES_CODES[code] === true;
}
