import 'server-only';

import { randomUUID } from 'node:crypto';
import type { EnvelopePrivateKeySlots } from '@kilocode/encryption';
import { and, eq, sql } from 'drizzle-orm';
import { slack_oauth_credentials, type SlackOAuthCredential } from '@kilocode/db/schema';
import {
  buildSlackCredentialLockKey,
  type SlackCredentialOwner,
} from '@kilocode/worker-utils/slack-credential';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  decryptSlackCredentialSecret,
  encryptSlackCredentialSecret,
  resolveSlackCredentialWriter,
  type SlackCredentialIdentity,
} from './credential-encryption';
import { retryStaleCredentialSeal, StaleCredentialSealError } from '@/lib/gcp/kms-envelope';

/**
 * System of record for Slack bot credentials.
 *
 * Install writes and every server read path of the bot credential go through here.
 */

export type WriteSlackCredentialInput = {
  integrationId: string;
  slackTeamId: string;
  owner: SlackCredentialOwner;
  botToken: string;
  botUserId?: string | null;
  slackEnterpriseId?: string | null;
  isEnterpriseInstall?: boolean;
  /**
   * Scopes Slack actually granted. Currently unavailable on the install path — the
   * Chat SDK adapter returns only `{ botToken, botUserId, teamName }` and discards
   * the raw `oauth.v2.access` response — so this is left null rather than being
   * filled with the scopes we merely requested. Populating it is what will let
   * `getMissingSlackScopes` detect a real gap.
   */
  grantedScopes?: string[] | null;
  /** Populated from `expires_in` once Slack token rotation is enabled. */
  accessTokenExpiresAt?: string | null;
  /** Present only once Slack token rotation is enabled. */
  refreshToken?: string | null;
};

export type SlackCredentialWriteOutcome =
  | { status: 'written'; credential: SlackOAuthCredential }
  | { status: 'skipped_existing' };

/**
 * Tokens sealed for one credential identity before any lock is taken. The AAD binds
 * the row id and the next `credential_version`, read without a lock; the locked write
 * re-checks both and refuses a stale seal instead of calling Cloud KMS under the lock.
 */
export type SealedSlackCredential = {
  readonly input: WriteSlackCredentialInput;
  readonly credentialId: string;
  readonly credentialVersion: number;
  readonly accessTokenEncrypted: string;
  readonly refreshTokenEncrypted: string | null;
};

type ObservedSlackCredential = { id: string; credentialVersion: number } | undefined;

/**
 * The owner is part of the encryption AAD, so it must be the exclusive owner recorded
 * on the integration. `platform_integrations_owner_check` guarantees exactly one is
 * set; anything else is corrupt data and is skipped rather than guessed at.
 */
export function readSlackCredentialOwner(integration: {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
}): SlackCredentialOwner | null {
  if (integration.owned_by_organization_id && !integration.owned_by_user_id) {
    return { type: 'org', id: integration.owned_by_organization_id };
  }
  if (integration.owned_by_user_id && !integration.owned_by_organization_id) {
    return { type: 'user', id: integration.owned_by_user_id };
  }
  return null;
}

/** The integration's credential row as an unlocked read sees it, before any lock. */
async function readObservedSlackCredential(
  integrationId: string,
  database: typeof db | DrizzleTransaction
): Promise<ObservedSlackCredential> {
  const [observed] = await database
    .select({
      id: slack_oauth_credentials.id,
      credentialVersion: slack_oauth_credentials.credential_version,
    })
    .from(slack_oauth_credentials)
    .where(eq(slack_oauth_credentials.platform_integration_id, integrationId))
    .limit(1);
  return observed;
}

/**
 * Seals the tokens outside any lock: the Cloud KMS round trip (or the RSA keyset read)
 * runs here, never under the advisory or row lock the write takes.
 */
export async function sealSlackCredential(
  input: WriteSlackCredentialInput,
  database: typeof db | DrizzleTransaction = db
): Promise<SealedSlackCredential> {
  return sealObservedSlackCredential(
    input,
    await readObservedSlackCredential(input.integrationId, database)
  );
}

async function sealObservedSlackCredential(
  input: WriteSlackCredentialInput,
  observed: ObservedSlackCredential
): Promise<SealedSlackCredential> {
  const credentialId = observed?.id ?? randomUUID();
  const credentialVersion = (observed?.credentialVersion ?? 0) + 1;
  const identity: SlackCredentialIdentity = {
    credentialId,
    integrationId: input.integrationId,
    slackTeamId: input.slackTeamId,
    owner: input.owner,
    credentialVersion,
  };
  const writer = await resolveSlackCredentialWriter();
  const [accessTokenEncrypted, refreshTokenEncrypted] = await Promise.all([
    encryptSlackCredentialSecret(input.botToken, identity, 'access', writer),
    input.refreshToken
      ? encryptSlackCredentialSecret(input.refreshToken, identity, 'refresh', writer)
      : null,
  ]);
  return {
    input,
    credentialId,
    credentialVersion,
    accessTokenEncrypted,
    refreshTokenEncrypted,
  };
}

/**
 * Creates or replaces the credential row for an integration.
 *
 * Always re-encrypts under a bumped `credential_version`, because the version is part
 * of the encryption AAD: writing new ciphertext at the old version would leave the
 * previous ciphertext replayable. A transaction-scoped advisory lock serializes
 * concurrent writes for the same integration so two simultaneous installs cannot
 * interleave a read of the current version with a write of the next one. Sealing
 * runs before that lock, and a seal a concurrent writer made stale is redone outside it.
 */
export async function writeSlackCredential(
  input: WriteSlackCredentialInput,
  database: typeof db | DrizzleTransaction = db
): Promise<SlackOAuthCredential> {
  return retryStaleCredentialSeal(async () =>
    writeSealedSlackCredential(await sealSlackCredential(input, database), database)
  );
}

/**
 * Writes a credential sealed by `sealSlackCredential`, with no Cloud KMS call. Throws
 * `StaleCredentialSealError` when the locked row no longer matches the seal.
 */
export async function writeSealedSlackCredential(
  sealed: SealedSlackCredential,
  database: typeof db | DrizzleTransaction = db
): Promise<SlackOAuthCredential> {
  const outcome = await persistSealedSlackCredential(sealed, { onlyIfAbsent: false }, database);
  if (outcome.status === 'skipped_existing') {
    // Unreachable: only `onlyIfAbsent` can skip. Asserted rather than cast so a future
    // change to the skip conditions cannot silently drop a credential write.
    throw new Error('Slack credential write was skipped unexpectedly');
  }
  return outcome.credential;
}

/**
 * Creates the credential row only when the integration does not have one yet.
 *
 * A caller whose token comes from a snapshot rather than from a live Slack response
 * needs the current row to win: existence is re-checked inside the same locked
 * transaction as the write, so a credential written after the snapshot is kept.
 */
export async function createSlackCredentialIfAbsent(
  input: WriteSlackCredentialInput
): Promise<SlackCredentialWriteOutcome> {
  return retryStaleCredentialSeal(async () => {
    // An existing row wins without a Cloud KMS call; the locked write re-checks it.
    const observed = await readObservedSlackCredential(input.integrationId, db);
    if (observed) return { status: 'skipped_existing' };
    const sealed = await sealObservedSlackCredential(input, observed);
    return persistSealedSlackCredential(sealed, { onlyIfAbsent: true });
  });
}

async function persistSealedSlackCredential(
  sealed: SealedSlackCredential,
  { onlyIfAbsent }: { onlyIfAbsent: boolean },
  database: typeof db | DrizzleTransaction = db
): Promise<SlackCredentialWriteOutcome> {
  const { input } = sealed;
  return database.transaction(async tx => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${buildSlackCredentialLockKey(input.integrationId)}, 0))`
    );

    const [existing] = await tx
      .select()
      .from(slack_oauth_credentials)
      .where(eq(slack_oauth_credentials.platform_integration_id, input.integrationId))
      .limit(1)
      .for('update');

    if (existing && onlyIfAbsent) return { status: 'skipped_existing' };

    const credentialId = existing?.id ?? sealed.credentialId;
    const credentialVersion = (existing?.credential_version ?? 0) + 1;
    if (credentialId !== sealed.credentialId || credentialVersion !== sealed.credentialVersion) {
      // The sealed AAD names a row or version another writer replaced; no Cloud KMS
      // call runs under this lock, so the caller seals again outside it.
      throw new StaleCredentialSealError();
    }

    const values = {
      slack_team_id: input.slackTeamId,
      slack_enterprise_id: input.slackEnterpriseId ?? null,
      is_enterprise_install: input.isEnterpriseInstall ?? false,
      bot_user_id: input.botUserId ?? null,
      access_token_encrypted: sealed.accessTokenEncrypted,
      access_token_expires_at: input.accessTokenExpiresAt ?? null,
      refresh_token_encrypted: sealed.refreshTokenEncrypted,
      granted_scopes: input.grantedScopes ?? null,
      credential_version: credentialVersion,
      // A replaced credential starts a fresh refresh lifecycle.
      refresh_claimed_at: null,
      refresh_attempt_count: 0,
      next_refresh_attempt_at: null,
      last_refreshed_at: null,
      revoked_at: null,
      revocation_reason: null,
      updated_at: new Date().toISOString(),
    };

    if (existing) {
      const [updated] = await tx
        .update(slack_oauth_credentials)
        .set(values)
        .where(
          and(
            eq(slack_oauth_credentials.id, existing.id),
            eq(slack_oauth_credentials.credential_version, existing.credential_version)
          )
        )
        .returning();
      if (!updated) {
        throw new Error('Slack credential was modified concurrently');
      }
      return { status: 'written', credential: updated };
    }

    const [created] = await tx
      .insert(slack_oauth_credentials)
      .values({ id: credentialId, platform_integration_id: input.integrationId, ...values })
      .returning();
    return { status: 'written', credential: created };
  });
}

export async function getSlackCredentialByIntegrationId(
  integrationId: string,
  database: typeof db | DrizzleTransaction = db
): Promise<SlackOAuthCredential | null> {
  const [row] = await database
    .select()
    .from(slack_oauth_credentials)
    .where(eq(slack_oauth_credentials.platform_integration_id, integrationId))
    .limit(1);

  return row ?? null;
}

/**
 * Decrypts the bot token from a credential row.
 *
 * Returns null for a revoked row so callers cannot accidentally use a credential we
 * have already given up on. An unreadable row, including a legacy RSA row in
 * production, throws `SlackCredentialDecryptionError` instead.
 */
export async function decryptSlackBotToken(
  credential: SlackOAuthCredential,
  owner: SlackCredentialOwner,
  privateKeys?: EnvelopePrivateKeySlots
): Promise<string | null> {
  if (credential.revoked_at) return null;

  return decryptSlackCredentialSecret(
    credential.access_token_encrypted,
    {
      credentialId: credential.id,
      integrationId: credential.platform_integration_id,
      slackTeamId: credential.slack_team_id,
      owner,
      credentialVersion: credential.credential_version,
    },
    'access',
    privateKeys
  );
}
