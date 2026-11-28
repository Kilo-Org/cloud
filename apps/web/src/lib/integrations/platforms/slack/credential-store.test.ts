import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  kilocode_users,
  platform_integrations,
  slack_oauth_credentials,
} from '@kilocode/db/schema';
import type { SlackCredentialOwner } from '@kilocode/worker-utils/slack-credential';
import {
  createSlackCredentialIfAbsent,
  decryptSlackBotToken,
  getSlackCredentialByIntegrationId,
  writeSlackCredential,
} from './credential-store';
import { SlackCredentialDecryptionError } from './credential-encryption';

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KEY_ID = 'slack-credential-key-v1';
const TEST_KEYSET = JSON.stringify({
  active: { keyId: TEST_KEY_ID, publicKeyPem: testKeyPair.publicKey },
  decrypt: [{ keyId: TEST_KEY_ID, privateKeyPem: testKeyPair.privateKey }],
});

const suffix = `${Date.now()}-${process.env.JEST_WORKER_ID ?? '0'}`;
const userId = `slack-cred-user-${suffix}`;
const teamId = `T${suffix}`.slice(0, 20);
const owner: SlackCredentialOwner = { type: 'user', id: userId };

let integrationId: string;

beforeEach(() => {
  installServerSecretRead(async name => {
    if (name !== 'SLACK_CREDENTIAL_KEYSET_JSON') throw new Error(`unexpected secret read: ${name}`);
    return TEST_KEYSET;
  });
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

beforeEach(async () => {
  await db.insert(kilocode_users).values({
    id: userId,
    google_user_email: `${userId}@example.com`,
    google_user_name: 'Slack Credential Test',
    google_user_image_url: 'https://example.com/avatar.jpg',
    stripe_customer_id: `cus_${suffix}`.slice(0, 40),
  });

  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_user_id: userId,
      platform: 'slack',
      integration_type: 'oauth',
      platform_installation_id: teamId,
      platform_account_id: teamId,
      platform_account_login: 'Test Workspace',
      integration_status: 'active',
    })
    .returning();
  integrationId = integration.id;
});

afterEach(async () => {
  // Cascades platform_integrations → slack_oauth_credentials.
  await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
});

describe('writeSlackCredential', () => {
  it('stores the bot token encrypted and reads it back', async () => {
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
      botUserId: 'U_BOT',
    });

    expect(written.credential_version).toBe(1);
    expect(written.access_token_encrypted).not.toContain('xoxb-first-token');
    expect(written.bot_user_id).toBe('U_BOT');
    expect(written.refresh_token_encrypted).toBeNull();
    expect(written.access_token_expires_at).toBeNull();

    const stored = await getSlackCredentialByIntegrationId(integrationId);
    if (!stored) throw new Error('Expected a stored credential');
    expect(await decryptSlackBotToken(stored, owner)).toBe('xoxb-first-token');
  });

  it('writes credentials in the supplied installation transaction', async () => {
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    const rollback = new Error('Rollback test transaction');

    await expect(
      db.transaction(async tx => {
        const [integration] = await tx
          .insert(platform_integrations)
          .values({
            owned_by_user_id: userId,
            platform: 'slack',
            integration_type: 'oauth',
            platform_installation_id: teamId,
            platform_account_id: teamId,
            platform_account_login: 'Test Workspace',
            integration_status: 'active',
          })
          .returning();
        const written = await writeSlackCredential(
          {
            integrationId: integration.id,
            slackTeamId: teamId,
            owner,
            botToken: 'test-installation-token',
          },
          tx
        );

        const [stored] = await tx
          .select()
          .from(slack_oauth_credentials)
          .where(eq(slack_oauth_credentials.id, written.id));
        expect(stored.platform_integration_id).toBe(integration.id);
        integrationId = integration.id;
        throw rollback;
      })
    ).rejects.toBe(rollback);

    expect(await getSlackCredentialByIntegrationId(integrationId)).toBeNull();
  });

  it('commits the installation after a credential savepoint failure', async () => {
    await db.transaction(async tx => {
      await expect(
        writeSlackCredential(
          {
            integrationId: randomUUID(),
            slackTeamId: teamId,
            owner,
            botToken: 'test-installation-token',
          },
          tx
        )
      ).rejects.toMatchObject({ cause: { code: '23503' } });

      await tx
        .update(platform_integrations)
        .set({ platform_account_login: 'Saved Workspace' })
        .where(eq(platform_integrations.id, integrationId));
    });

    const [stored] = await db
      .select()
      .from(platform_integrations)
      .where(eq(platform_integrations.id, integrationId));
    expect(stored.platform_account_login).toBe('Saved Workspace');
    expect(await getSlackCredentialByIntegrationId(integrationId)).toBeNull();
  });

  it('bumps credential_version on replacement and keeps the new token readable', async () => {
    await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });
    const replaced = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-second-token',
    });

    expect(replaced.credential_version).toBe(2);

    const stored = await getSlackCredentialByIntegrationId(integrationId);
    if (!stored) throw new Error('Expected a stored credential');
    expect(await decryptSlackBotToken(stored, owner)).toBe('xoxb-second-token');
  });

  it('keeps exactly one row per integration', async () => {
    await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });
    await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-second-token',
    });

    const rows = await db
      .select()
      .from(slack_oauth_credentials)
      .where(eq(slack_oauth_credentials.platform_integration_id, integrationId));

    expect(rows).toHaveLength(1);
  });

  it('resets refresh bookkeeping when the credential is replaced', async () => {
    const first = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });
    await db
      .update(slack_oauth_credentials)
      .set({
        refresh_attempt_count: 4,
        revoked_at: new Date().toISOString(),
        revocation_reason: 'refresh_token_rejected',
      })
      .where(eq(slack_oauth_credentials.id, first.id));

    const replaced = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-second-token',
    });

    expect(replaced.refresh_attempt_count).toBe(0);
    expect(replaced.revoked_at).toBeNull();
    expect(replaced.revocation_reason).toBeNull();
  });

  it('stores a refresh token and expiry when rotation data is supplied', async () => {
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxe.xoxb-rotating-token',
      refreshToken: 'xoxe-refresh-token',
      accessTokenExpiresAt: expiresAt,
    });

    expect(written.refresh_token_encrypted).not.toBeNull();
    expect(written.refresh_token_encrypted).not.toContain('xoxe-refresh-token');
    expect(written.access_token_expires_at).not.toBeNull();
  });
});

describe('createSlackCredentialIfAbsent', () => {
  it('creates the credential when the integration has none', async () => {
    const outcome = await createSlackCredentialIfAbsent({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-backfilled-token',
    });

    if (outcome.status !== 'written') throw new Error('Expected the credential to be written');
    expect(outcome.credential.credential_version).toBe(1);
    expect(await decryptSlackBotToken(outcome.credential, owner)).toBe('xoxb-backfilled-token');
  });

  it('leaves an existing credential untouched instead of replacing it', async () => {
    await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-reinstalled-token',
    });

    const outcome = await createSlackCredentialIfAbsent({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-stale-snapshot-token',
    });

    expect(outcome.status).toBe('skipped_existing');

    const stored = await getSlackCredentialByIntegrationId(integrationId);
    if (!stored) throw new Error('Expected a stored credential');
    expect(stored.credential_version).toBe(1);
    expect(await decryptSlackBotToken(stored, owner)).toBe('xoxb-reinstalled-token');
  });
});

describe('decryptSlackBotToken', () => {
  it('returns null for a revoked credential rather than a usable token', async () => {
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });

    await expect(
      decryptSlackBotToken({ ...written, revoked_at: new Date().toISOString() }, owner)
    ).resolves.toBeNull();
  });

  it('refuses to decrypt under a different owner', async () => {
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });

    await expect(decryptSlackBotToken(written, { type: 'org', id: userId })).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });

  it('refuses to decrypt a row whose stored version has been tampered with', async () => {
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'xoxb-first-token',
    });

    await expect(
      decryptSlackBotToken({ ...written, credential_version: 99 }, owner)
    ).rejects.toThrow(SlackCredentialDecryptionError);
  });

  it('propagates a failed keyset read instead of reporting the row unreadable', async () => {
    const written = await writeSlackCredential({
      integrationId,
      slackTeamId: teamId,
      owner,
      botToken: 'test-bot-token-for-read-failure',
    });
    const readFailure = new Error('STS unavailable');
    installServerSecretRead(async () => {
      throw readFailure;
    });

    const error = await decryptSlackBotToken(written, owner).catch((caught: unknown) => caught);

    expect(error).toBe(readFailure);
    expect(error).not.toBeInstanceOf(SlackCredentialDecryptionError);
  });

  it('writes nothing when the keyset read fails', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(
      writeSlackCredential({
        integrationId,
        slackTeamId: teamId,
        owner,
        botToken: 'test-bot-token-for-read-failure',
      })
    ).rejects.toThrow('STS unavailable');

    globalThis.__kilocodeServerSecretRead = undefined;
    await expect(getSlackCredentialByIntegrationId(integrationId)).resolves.toBeNull();
  });
});
