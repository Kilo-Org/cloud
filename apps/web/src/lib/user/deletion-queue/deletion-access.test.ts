import { describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  device_sessions,
  kilocode_users,
  passkey_challenges,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  session_step_up_proofs,
  user_activity_tokens,
  user_push_tokens,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  isDeviceSessionActive,
  resetDeviceSessionCacheForTest,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { openAiChatGptConnectorGone } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector';
import {
  openAiChatGptConnectorCacheGeneration,
  readOpenAiChatGptConnectorCache,
  resetOpenAiChatGptConnectorCacheForTest,
  writeOpenAiChatGptConnectorCache,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import {
  cachedInferenceToken,
  clearBotInferenceTokenCache,
  inferenceBindingKey,
  inFlightInferenceExchange,
  startInferenceExchange,
  type InferenceBinding,
  type InferenceToken,
} from '@/lib/bot/inference-token-cache';
import { disableUserAccessForDeletion } from './deletion-access';

describe('disableUserAccessForDeletion', () => {
  it('revokes live step-up proofs and closes the account', async () => {
    const user = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    const [credential] = await db
      .insert(passkey_credentials)
      .values({
        kilo_user_id: user.id,
        credential_id: `deletion-credential-${crypto.randomUUID()}`,
        public_key: 'unused',
      })
      .returning();
    const [proof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('deletion-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credential!.id,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      .returning();
    const nowIso = new Date().toISOString();

    await withWebAuthorityWriter(tx =>
      disableUserAccessForDeletion(tx, {
        userId: user.id,
        requestedByKiloUserId: actor.id,
        nowIso,
      })
    );

    const [blocked] = await db
      .select({ blocked_reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(blocked?.blocked_reason).toContain('deletion');

    const [revoked] = await db
      .select()
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.id, proof!.id));
    expect(revoked?.revoked_reason).toBe('deletion');
    expect(revoked?.revoked_at).not.toBeNull();
  });

  it('deletes legacy delivery tokens immediately while keeping UTS-managed rows', async () => {
    const user = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    const legacyPush = `deletion-legacy-push-${crypto.randomUUID()}`;
    const utsPush = `deletion-uts-push-${crypto.randomUUID()}`;
    const legacyActivity = `deletion-legacy-activity-${crypto.randomUUID()}`;
    const utsActivity = `deletion-uts-activity-${crypto.randomUUID()}`;
    const grantWidget = `deletion-grant-widget-${crypto.randomUUID()}`;
    const retiredWidget = `deletion-retired-widget-${crypto.randomUUID()}`;

    await db.insert(user_push_tokens).values([
      { user_id: user.id, token: legacyPush, platform: 'ios' },
      { user_id: user.id, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
    ]);
    await db.insert(user_activity_tokens).values([
      { user_id: user.id, token: legacyActivity, kind: 'ios_activity', platform: 'ios' },
      {
        user_id: user.id,
        token: utsActivity,
        kind: 'ios_session_activity',
        platform: 'ios',
        uts_sid: 'uts-session',
      },
      {
        user_id: user.id,
        token: grantWidget,
        kind: 'ios_widget',
        platform: 'ios',
        grant_id: 'grant',
      },
      {
        user_id: user.id,
        token: retiredWidget,
        kind: 'ios_widget',
        platform: 'ios',
        retired_at: new Date().toISOString(),
        operation_sequence: 2,
      },
    ]);

    await withWebAuthorityWriter(tx =>
      disableUserAccessForDeletion(tx, {
        userId: user.id,
        requestedByKiloUserId: actor.id,
        nowIso: new Date().toISOString(),
      })
    );

    const pushes = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.user_id, user.id));
    expect(pushes.map(row => row.token)).toEqual([utsPush]);

    const activities = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.user_id, user.id));
    expect(activities.map(row => row.token).sort()).toEqual(
      [utsActivity, grantWidget, retiredWidget].sort()
    );
  });

  it('revokes handoff tokens and passkey ceremonies and evicts device sessions after commit', async () => {
    const user = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    const future = new Date(Date.now() + 60_000).toISOString();
    resetDeviceSessionCacheForTest();

    const pendingHandoff = `deletion-handoff-${crypto.randomUUID()}`;
    const consumedHandoff = `deletion-consumed-handoff-${crypto.randomUUID()}`;
    await db.insert(app_shell_handoff_tokens).values([
      {
        token_hash: pendingHandoff,
        kilo_user_id: user.id,
        target_path: '/app-shell/pending',
        expires_at: future,
      },
      {
        token_hash: consumedHandoff,
        kilo_user_id: user.id,
        target_path: '/app-shell/consumed',
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
    ]);
    const openChallenge = crypto.randomUUID();
    await db.insert(passkey_challenges).values({
      id: openChallenge,
      challenge: 'deletion-challenge',
      kind: 'authentication',
      kilo_user_id: user.id,
      expires_at: future,
    });
    const pendingTicket = `deletion-ticket-${crypto.randomUUID()}`;
    await db.insert(passkey_sign_in_tickets).values({
      ticket_hash: pendingTicket,
      kilo_user_id: user.id,
      expires_at: future,
    });
    const pendingAuthorization = `deletion-authz-${crypto.randomUUID()}`;
    await db.insert(passkey_management_authorizations).values({
      token_hash: pendingAuthorization,
      kilo_user_id: user.id,
      uts_sid: 'deletion-uts-session',
      operation: 'enroll',
      expires_at: future,
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'DeletionTest/1.0' })
      .returning({ id: device_sessions.id });

    expect(await isDeviceSessionActive(session!.id, user.id, async () => true)).toBe(true);

    let invalidateAfterCommit: (() => void) | undefined;
    await withWebAuthorityWriter(async tx => {
      invalidateAfterCommit = await disableUserAccessForDeletion(tx, {
        userId: user.id,
        requestedByKiloUserId: actor.id,
        nowIso: new Date().toISOString(),
      });
      expect(await isDeviceSessionActive(session!.id, user.id, async () => false)).toBe(true);
    });

    const handoffs = await db
      .select({ token_hash: app_shell_handoff_tokens.token_hash })
      .from(app_shell_handoff_tokens)
      .where(eq(app_shell_handoff_tokens.kilo_user_id, user.id));
    expect(handoffs.map(row => row.token_hash)).toEqual([consumedHandoff]);
    await expect(
      db.select().from(passkey_challenges).where(eq(passkey_challenges.id, openChallenge))
    ).resolves.toHaveLength(0);
    await expect(
      db
        .select()
        .from(passkey_sign_in_tickets)
        .where(eq(passkey_sign_in_tickets.ticket_hash, pendingTicket))
    ).resolves.toHaveLength(0);
    await expect(
      db
        .select()
        .from(passkey_management_authorizations)
        .where(eq(passkey_management_authorizations.token_hash, pendingAuthorization))
    ).resolves.toHaveLength(0);

    const [revokedSession] = await db
      .select({ revoked_reason: device_sessions.revoked_reason })
      .from(device_sessions)
      .where(eq(device_sessions.id, session!.id));
    expect(revokedSession?.revoked_reason).toBe('user_deletion');

    expect(await isDeviceSessionActive(session!.id, user.id, async () => false)).toBe(true);
    invalidateAfterCommit?.();
    expect(await isDeviceSessionActive(session!.id, user.id, async () => false)).toBe(false);
    resetDeviceSessionCacheForTest();
  });

  it('defers connector cache invalidation until after the transaction commits', async () => {
    const user = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    resetOpenAiChatGptConnectorCacheForTest();
    let invalidateAfterCommit: (() => void) | undefined;

    await withWebAuthorityWriter(async tx => {
      invalidateAfterCommit = await disableUserAccessForDeletion(tx, {
        userId: user.id,
        requestedByKiloUserId: actor.id,
        nowIso: new Date().toISOString(),
      });
      // A concurrent lookup sees the pre-commit account row as present and
      // repopulates the cache after any in-transaction invalidation would run.
      writeOpenAiChatGptConnectorCache(user.id, false, openAiChatGptConnectorCacheGeneration());
      expect(readOpenAiChatGptConnectorCache(user.id)).toBe(false);
    });

    expect(invalidateAfterCommit).toEqual(expect.any(Function));
    invalidateAfterCommit?.();
    expect(readOpenAiChatGptConnectorCache(user.id)).toBeNull();
    await expect(openAiChatGptConnectorGone({ createdBy: user.id })).resolves.toBe(true);
  });

  it('evicts cached and in-flight bot inference tokens for the deleted user after commit', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const actor = await insertTestUser({ is_admin: true });
    clearBotInferenceTokenCache();
    try {
      const expiresAt = Math.floor(Date.now() / 1000) + 300;
      const deletedBinding: InferenceBinding = {
        platform: 'slack',
        integrationId: '00000000-0000-4000-8000-000000000011',
        providerAccountId: 'deleted-account',
        subject: user.id,
        organizationId: null,
      };
      const inFlightBinding: InferenceBinding = {
        ...deletedBinding,
        providerAccountId: 'deleted-in-flight-account',
      };
      const otherBinding: InferenceBinding = {
        ...deletedBinding,
        integrationId: '00000000-0000-4000-8000-000000000012',
        providerAccountId: 'other-account',
        subject: other.id,
      };
      const deletedKey = inferenceBindingKey(deletedBinding);
      const inFlightKey = inferenceBindingKey(inFlightBinding);
      const otherKey = inferenceBindingKey(otherBinding);

      await startInferenceExchange(deletedKey, deletedBinding, async () => ({
        value: 'deleted-cached-token',
        expiresAt,
        resource: 'https://example.com',
      }));
      await startInferenceExchange(otherKey, otherBinding, async () => ({
        value: 'other-cached-token',
        expiresAt,
        resource: 'https://example.com',
      }));

      let resolveExchange: (token: InferenceToken) => void = () => {};
      const exchangeGate = new Promise<InferenceToken>(resolve => {
        resolveExchange = resolve;
      });
      const pendingExchange = startInferenceExchange(
        inFlightKey,
        inFlightBinding,
        () => exchangeGate
      );

      let invalidateAfterCommit: (() => void) | undefined;
      await withWebAuthorityWriter(async tx => {
        invalidateAfterCommit = await disableUserAccessForDeletion(tx, {
          userId: user.id,
          requestedByKiloUserId: actor.id,
          nowIso: new Date().toISOString(),
        });
      });

      expect(cachedInferenceToken(deletedKey)).toBeDefined();
      expect(inFlightInferenceExchange(inFlightKey)).toBeDefined();
      expect(cachedInferenceToken(otherKey)).toBeDefined();

      invalidateAfterCommit?.();

      expect(cachedInferenceToken(deletedKey)).toBeUndefined();
      expect(inFlightInferenceExchange(inFlightKey)).toBeUndefined();
      expect(cachedInferenceToken(otherKey)).toBeDefined();

      resolveExchange({
        value: 'deleted-in-flight-token',
        expiresAt,
        resource: 'https://example.com',
      });
      await pendingExchange;
      expect(cachedInferenceToken(inFlightKey)).toBeUndefined();
    } finally {
      clearBotInferenceTokenCache();
    }
  });
});
