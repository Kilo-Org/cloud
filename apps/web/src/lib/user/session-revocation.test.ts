import { describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import {
  app_shell_handoff_tokens,
  device_auth_requests,
  device_refresh_tokens,
  device_sessions,
  native_attested_keys,
  passkey_challenges,
  passkey_credentials,
  passkey_management_authorizations,
  passkey_sign_in_tickets,
  session_step_up_proofs,
  user_activity_tokens,
  user_push_tokens,
  web_browser_authorities,
  web_browser_continuations,
} from '@kilocode/db/schema';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { deleteUserPasskeys, revokeUserSessions } from './session-revocation';

type ExecuteQuery = Parameters<DrizzleTransaction['execute']>[0];

function countingTx(tx: DrizzleTransaction, onExecute: () => void): DrizzleTransaction {
  return {
    execute: (query: ExecuteQuery) => {
      onExecute();
      return tx.execute(query);
    },
  } as unknown as DrizzleTransaction;
}

describe('revokeUserSessions', () => {
  test('returns [] without executing SQL for an empty user list', async () => {
    let executions = 0;
    const tx = countingTx({} as DrizzleTransaction, () => {
      executions++;
    });

    await expect(
      revokeUserSessions(tx, [], { stepUp: 'test_step_up', deviceSession: 'test_session' })
    ).resolves.toEqual([]);
    expect(executions).toBe(0);
  });

  test('deletes legacy push and activity tokens but keeps UTS-managed and retired rows', async () => {
    const user = await insertTestUser();
    const bystander = await insertTestUser();
    const legacyPush = `legacy-push-${randomUUID()}`;
    const utsPush = `uts-push-${randomUUID()}`;
    const bystanderPush = `bystander-push-${randomUUID()}`;
    const legacyActivity = `legacy-activity-${randomUUID()}`;
    const utsActivity = `uts-activity-${randomUUID()}`;
    const grantWidget = `grant-widget-${randomUUID()}`;
    const retiredWidget = `retired-widget-${randomUUID()}`;
    const bystanderActivity = `bystander-activity-${randomUUID()}`;

    await db.insert(user_push_tokens).values([
      { user_id: user.id, token: legacyPush, platform: 'ios' },
      { user_id: user.id, token: utsPush, platform: 'ios', uts_sid: 'uts-session' },
      { user_id: bystander.id, token: bystanderPush, platform: 'ios' },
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
        operation_sequence: 4,
      },
      { user_id: bystander.id, token: bystanderActivity, kind: 'ios_activity', platform: 'ios' },
    ]);

    await db.transaction(tx =>
      revokeUserSessions(tx, user.id, { stepUp: 'test_step_up', deviceSession: 'test_session' })
    );

    const pushRows = await db
      .select({ token: user_push_tokens.token })
      .from(user_push_tokens)
      .where(inArray(user_push_tokens.user_id, [user.id, bystander.id]));
    expect(pushRows.map(row => row.token)).toEqual(
      expect.arrayContaining([utsPush, bystanderPush])
    );
    expect(pushRows).toHaveLength(2);

    const activityRows = await db
      .select({ token: user_activity_tokens.token })
      .from(user_activity_tokens)
      .where(inArray(user_activity_tokens.user_id, [user.id, bystander.id]));
    expect(activityRows.map(row => row.token)).toEqual(
      expect.arrayContaining([utsActivity, grantWidget, retiredWidget, bystanderActivity])
    );
    expect(activityRows).toHaveLength(4);
  });

  test('revokes live session rows and derived credentials in one SQL statement', async () => {
    const user = await insertTestUser();
    const batchUser = await insertTestUser();
    const bystander = await insertTestUser();
    const future = new Date(Date.now() + 60_000).toISOString();

    const credentialId = randomUUID();
    await db.insert(passkey_credentials).values({
      id: credentialId,
      kilo_user_id: user.id,
      credential_id: `session-revocation-credential-${credentialId}`,
      public_key: 'unused',
    });
    const [liveProof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('revocation-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credentialId,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: future,
      })
      .returning({ id: session_step_up_proofs.id });
    const [oldProof] = await db
      .insert(session_step_up_proofs)
      .values({
        kilo_user_id: user.id,
        session_id_hash: hashWebSessionId('old-session'),
        method: 'webauthn_uv',
        passkey_credential_id: credentialId,
        purpose: 'session',
        verified_at: new Date().toISOString(),
        expires_at: future,
        revoked_at: new Date().toISOString(),
        revoked_reason: 'prior_revocation',
      })
      .returning({ id: session_step_up_proofs.id });

    const [pendingRequest] = await db
      .insert(device_auth_requests)
      .values({ kilo_user_id: user.id, status: 'pending', expires_at: future })
      .returning({ id: device_auth_requests.id });
    const [approvedRequest] = await db
      .insert(device_auth_requests)
      .values({ kilo_user_id: user.id, status: 'approved', expires_at: future })
      .returning({ id: device_auth_requests.id });
    const [deniedRequest] = await db
      .insert(device_auth_requests)
      .values({ kilo_user_id: user.id, status: 'denied', expires_at: future })
      .returning({ id: device_auth_requests.id });
    const [batchPendingRequest] = await db
      .insert(device_auth_requests)
      .values({ kilo_user_id: batchUser.id, status: 'pending', expires_at: future })
      .returning({ id: device_auth_requests.id });
    const [bystanderRequest] = await db
      .insert(device_auth_requests)
      .values({ kilo_user_id: bystander.id, status: 'pending', expires_at: future })
      .returning({ id: device_auth_requests.id });

    const [liveSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id, user_agent: 'RevocationTest/1.0' })
      .returning({ id: device_sessions.id });
    const [batchSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: batchUser.id, user_agent: 'RevocationTest/2.0' })
      .returning({ id: device_sessions.id });
    const [oldSession] = await db
      .insert(device_sessions)
      .values({
        kilo_user_id: user.id,
        revoked_at: new Date().toISOString(),
        revoked_reason: 'manual_revoke',
      })
      .returning({ id: device_sessions.id });
    const [bystanderSession] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: bystander.id })
      .returning({ id: device_sessions.id });

    const liveToken = `live-refresh-${randomUUID()}`;
    const consumedToken = `consumed-refresh-${randomUUID()}`;
    const bystanderToken = `bystander-refresh-${randomUUID()}`;
    await db.insert(device_refresh_tokens).values([
      { token_hash: liveToken, device_session_id: liveSession!.id, expires_at: future },
      {
        token_hash: consumedToken,
        device_session_id: liveSession!.id,
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
      { token_hash: bystanderToken, device_session_id: bystanderSession!.id, expires_at: future },
    ]);

    const userKey = `key-${randomUUID()}`;
    const bystanderKey = `key-${randomUUID()}`;
    await db.insert(native_attested_keys).values([
      {
        key_id: userKey,
        kilo_user_id: user.id,
        platform: 'ios',
        public_key: 'unused',
        attested_at: new Date().toISOString(),
      },
      {
        key_id: bystanderKey,
        kilo_user_id: bystander.id,
        platform: 'ios',
        public_key: 'unused',
        attested_at: new Date().toISOString(),
      },
    ]);

    const pendingHandoff = `handoff-pending-${randomUUID()}`;
    const consumedHandoff = `handoff-consumed-${randomUUID()}`;
    const bystanderHandoff = `handoff-bystander-${randomUUID()}`;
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
      {
        token_hash: bystanderHandoff,
        kilo_user_id: bystander.id,
        target_path: '/app-shell/bystander',
        expires_at: future,
      },
    ]);

    const bindingHash = `binding-${randomUUID()}`;
    const generation = randomUUID();
    await db.insert(web_browser_authorities).values({
      binding_hash: bindingHash,
      generation,
      state: 'live',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      binding_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await db.insert(web_browser_continuations).values([
      {
        proof_hash: `continuation-${randomUUID()}`,
        binding_hash: bindingHash,
        generation,
        kind: 'passkey_start',
        user_id: user.id,
        expires_at: future,
      },
      {
        proof_hash: `continuation-${randomUUID()}`,
        binding_hash: bindingHash,
        generation,
        kind: 'passkey_start',
        user_id: bystander.id,
        expires_at: future,
      },
    ]);

    const pendingTicket = `ticket-pending-${randomUUID()}`;
    const consumedTicket = `ticket-consumed-${randomUUID()}`;
    const bystanderTicket = `ticket-bystander-${randomUUID()}`;
    await db.insert(passkey_sign_in_tickets).values([
      { ticket_hash: pendingTicket, kilo_user_id: user.id, expires_at: future },
      {
        ticket_hash: consumedTicket,
        kilo_user_id: user.id,
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
      { ticket_hash: bystanderTicket, kilo_user_id: bystander.id, expires_at: future },
    ]);

    const openChallenge = randomUUID();
    const consumedChallenge = randomUUID();
    const bystanderChallenge = randomUUID();
    await db.insert(passkey_challenges).values([
      {
        id: openChallenge,
        challenge: 'open',
        kind: 'authentication',
        kilo_user_id: user.id,
        expires_at: future,
      },
      {
        id: consumedChallenge,
        challenge: 'consumed',
        kind: 'authentication',
        kilo_user_id: user.id,
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
      {
        id: bystanderChallenge,
        challenge: 'bystander',
        kind: 'authentication',
        kilo_user_id: bystander.id,
        expires_at: future,
      },
    ]);

    await db.insert(passkey_management_authorizations).values([
      {
        token_hash: `authz-pending-${randomUUID()}`,
        kilo_user_id: user.id,
        uts_sid: 'sid',
        operation: 'enroll',
        state: 'issued',
        expires_at: future,
      },
      {
        token_hash: `authz-consumed-${randomUUID()}`,
        kilo_user_id: user.id,
        uts_sid: 'sid',
        operation: 'enroll',
        state: 'issued',
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
      {
        token_hash: `authz-bystander-${randomUUID()}`,
        kilo_user_id: bystander.id,
        uts_sid: 'sid',
        operation: 'enroll',
        state: 'issued',
        expires_at: future,
      },
    ]);

    let executions = 0;
    let revokedIds: string[] = [];
    await db.transaction(async tx => {
      revokedIds = await revokeUserSessions(
        countingTx(tx, () => executions++),
        [user.id, batchUser.id],
        {
          stepUp: 'test_step_up',
          deviceSession: 'test_device_session',
        }
      );
    });

    expect(executions).toBe(1);
    expect(revokedIds).toHaveLength(2);
    expect(revokedIds).toEqual(expect.arrayContaining([liveSession!.id, batchSession!.id]));

    const proofs = await db
      .select({
        id: session_step_up_proofs.id,
        revokedAt: session_step_up_proofs.revoked_at,
        revokedReason: session_step_up_proofs.revoked_reason,
      })
      .from(session_step_up_proofs)
      .where(eq(session_step_up_proofs.kilo_user_id, user.id));
    expect(proofs.find(row => row.id === liveProof!.id)).toMatchObject({
      revokedAt: expect.any(String),
      revokedReason: 'test_step_up',
    });
    expect(proofs.find(row => row.id === oldProof!.id)).toMatchObject({
      revokedReason: 'prior_revocation',
    });

    const requests = await db
      .select({ id: device_auth_requests.id, status: device_auth_requests.status })
      .from(device_auth_requests)
      .where(
        inArray(device_auth_requests.id, [
          pendingRequest!.id,
          approvedRequest!.id,
          deniedRequest!.id,
          batchPendingRequest!.id,
          bystanderRequest!.id,
        ])
      );
    const statusById = new Map(requests.map(row => [row.id, row.status]));
    expect(statusById.get(pendingRequest!.id)).toBe('denied');
    expect(statusById.get(approvedRequest!.id)).toBe('denied');
    expect(statusById.get(deniedRequest!.id)).toBe('denied');
    expect(statusById.get(batchPendingRequest!.id)).toBe('denied');
    expect(statusById.get(bystanderRequest!.id)).toBe('pending');

    const sessions = await db
      .select({
        id: device_sessions.id,
        revokedAt: device_sessions.revoked_at,
        revokedReason: device_sessions.revoked_reason,
      })
      .from(device_sessions)
      .where(
        inArray(device_sessions.id, [
          liveSession!.id,
          batchSession!.id,
          oldSession!.id,
          bystanderSession!.id,
        ])
      );
    const sessionById = new Map(sessions.map(row => [row.id, row]));
    expect(sessionById.get(liveSession!.id)).toMatchObject({
      revokedAt: expect.any(String),
      revokedReason: 'test_device_session',
    });
    expect(sessionById.get(batchSession!.id)).toMatchObject({
      revokedAt: expect.any(String),
      revokedReason: 'test_device_session',
    });
    expect(sessionById.get(oldSession!.id)?.revokedReason).toBe('manual_revoke');
    expect(sessionById.get(bystanderSession!.id)?.revokedAt).toBeNull();

    const refreshTokens = await db
      .select({ tokenHash: device_refresh_tokens.token_hash })
      .from(device_refresh_tokens)
      .where(inArray(device_refresh_tokens.token_hash, [liveToken, consumedToken, bystanderToken]));
    expect(refreshTokens.map(row => row.tokenHash)).toEqual(
      expect.arrayContaining([consumedToken, bystanderToken])
    );
    expect(refreshTokens).toHaveLength(2);

    const keys = await db
      .select({ keyId: native_attested_keys.key_id })
      .from(native_attested_keys)
      .where(inArray(native_attested_keys.key_id, [userKey, bystanderKey]));
    expect(keys.map(row => row.keyId)).toEqual([bystanderKey]);

    const handoffs = await db
      .select({ tokenHash: app_shell_handoff_tokens.token_hash })
      .from(app_shell_handoff_tokens)
      .where(
        inArray(app_shell_handoff_tokens.token_hash, [
          pendingHandoff,
          consumedHandoff,
          bystanderHandoff,
        ])
      );
    expect(handoffs.map(row => row.tokenHash)).toEqual(
      expect.arrayContaining([consumedHandoff, bystanderHandoff])
    );
    expect(handoffs).toHaveLength(2);

    const continuations = await db
      .select({ userId: web_browser_continuations.user_id })
      .from(web_browser_continuations)
      .where(eq(web_browser_continuations.binding_hash, bindingHash));
    expect(continuations).toEqual([{ userId: bystander.id }]);

    const tickets = await db
      .select({ ticketHash: passkey_sign_in_tickets.ticket_hash })
      .from(passkey_sign_in_tickets)
      .where(
        inArray(passkey_sign_in_tickets.ticket_hash, [
          pendingTicket,
          consumedTicket,
          bystanderTicket,
        ])
      );
    expect(tickets.map(row => row.ticketHash)).toEqual(
      expect.arrayContaining([consumedTicket, bystanderTicket])
    );
    expect(tickets).toHaveLength(2);

    const challenges = await db
      .select({ id: passkey_challenges.id })
      .from(passkey_challenges)
      .where(
        inArray(passkey_challenges.id, [openChallenge, consumedChallenge, bystanderChallenge])
      );
    expect(challenges.map(row => row.id)).toEqual(
      expect.arrayContaining([consumedChallenge, bystanderChallenge])
    );
    expect(challenges).toHaveLength(2);

    const userAuthorizations = await db
      .select({ consumedAt: passkey_management_authorizations.consumed_at })
      .from(passkey_management_authorizations)
      .where(eq(passkey_management_authorizations.kilo_user_id, user.id));
    expect(userAuthorizations).toEqual([{ consumedAt: expect.any(String) }]);
    const bystanderAuthorizations = await db
      .select({ id: passkey_management_authorizations.id })
      .from(passkey_management_authorizations)
      .where(eq(passkey_management_authorizations.kilo_user_id, bystander.id));
    expect(bystanderAuthorizations).toHaveLength(1);
  });
});

describe('deleteUserPasskeys', () => {
  test('deletes credentials and passkey ceremonies in two SQL statements', async () => {
    const user = await insertTestUser();
    const bystander = await insertTestUser();
    const future = new Date(Date.now() + 60_000).toISOString();

    await db.insert(passkey_credentials).values([
      {
        kilo_user_id: user.id,
        credential_id: `delete-passkeys-user-${randomUUID()}`,
        public_key: 'unused',
      },
      {
        kilo_user_id: bystander.id,
        credential_id: `delete-passkeys-bystander-${randomUUID()}`,
        public_key: 'unused',
      },
    ]);

    const openChallenge = randomUUID();
    const consumedChallenge = randomUUID();
    const usernamelessChallenge = randomUUID();
    const bystanderChallenge = randomUUID();
    await db.insert(passkey_challenges).values([
      {
        id: openChallenge,
        challenge: 'open',
        kind: 'authentication',
        kilo_user_id: user.id,
        expires_at: future,
      },
      {
        id: consumedChallenge,
        challenge: 'consumed',
        kind: 'authentication',
        kilo_user_id: user.id,
        expires_at: future,
        consumed_at: new Date().toISOString(),
      },
      {
        id: usernamelessChallenge,
        challenge: 'usernameless',
        kind: 'authentication',
        kilo_user_id: null,
        expires_at: future,
      },
      {
        id: bystanderChallenge,
        challenge: 'bystander',
        kind: 'authentication',
        kilo_user_id: bystander.id,
        expires_at: future,
      },
    ]);

    const userTicket = `ticket-delete-${randomUUID()}`;
    const bystanderTicket = `ticket-delete-bystander-${randomUUID()}`;
    await db.insert(passkey_sign_in_tickets).values([
      { ticket_hash: userTicket, kilo_user_id: user.id, expires_at: future },
      { ticket_hash: bystanderTicket, kilo_user_id: bystander.id, expires_at: future },
    ]);

    const userAuthorization = randomUUID();
    const bystanderAuthorization = randomUUID();
    await db.insert(passkey_management_authorizations).values([
      {
        id: userAuthorization,
        token_hash: `authz-delete-${randomUUID()}`,
        kilo_user_id: user.id,
        uts_sid: 'sid',
        operation: 'enroll',
        state: 'issued',
        expires_at: future,
      },
      {
        id: bystanderAuthorization,
        token_hash: `authz-delete-bystander-${randomUUID()}`,
        kilo_user_id: bystander.id,
        uts_sid: 'sid',
        operation: 'enroll',
        state: 'issued',
        expires_at: future,
      },
    ]);

    const bindingHash = `binding-delete-${randomUUID()}`;
    const generation = randomUUID();
    await db.insert(web_browser_authorities).values({
      binding_hash: bindingHash,
      generation,
      state: 'live',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      binding_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await db.insert(web_browser_continuations).values([
      {
        proof_hash: `continuation-delete-${randomUUID()}`,
        binding_hash: bindingHash,
        generation,
        kind: 'passkey_start',
        user_id: user.id,
        expires_at: future,
      },
      {
        proof_hash: `continuation-delete-bystander-${randomUUID()}`,
        binding_hash: bindingHash,
        generation,
        kind: 'passkey_start',
        user_id: bystander.id,
        expires_at: future,
      },
    ]);

    let executions = 0;
    let removed = -1;
    await db.transaction(async tx => {
      removed = await deleteUserPasskeys(
        countingTx(tx, () => executions++),
        user.id,
        {
          kind: 'covered',
          by: 'credential-reset',
        }
      );
    });

    expect(executions).toBe(2);
    expect(removed).toBe(1);

    const credentials = await db
      .select({ kiloUserId: passkey_credentials.kilo_user_id })
      .from(passkey_credentials)
      .where(inArray(passkey_credentials.kilo_user_id, [user.id, bystander.id]));
    expect(credentials).toEqual([{ kiloUserId: bystander.id }]);

    const challenges = await db
      .select({ id: passkey_challenges.id })
      .from(passkey_challenges)
      .where(
        and(
          inArray(passkey_challenges.id, [
            openChallenge,
            consumedChallenge,
            usernamelessChallenge,
            bystanderChallenge,
          ])
        )
      );
    expect(challenges.map(row => row.id)).toEqual(
      expect.arrayContaining([consumedChallenge, usernamelessChallenge, bystanderChallenge])
    );
    expect(challenges).toHaveLength(3);

    const tickets = await db
      .select({ ticketHash: passkey_sign_in_tickets.ticket_hash })
      .from(passkey_sign_in_tickets)
      .where(inArray(passkey_sign_in_tickets.ticket_hash, [userTicket, bystanderTicket]));
    expect(tickets).toEqual([{ ticketHash: bystanderTicket }]);

    const authorizations = await db
      .select({ id: passkey_management_authorizations.id })
      .from(passkey_management_authorizations)
      .where(
        inArray(passkey_management_authorizations.id, [userAuthorization, bystanderAuthorization])
      );
    expect(authorizations).toEqual([{ id: bystanderAuthorization }]);

    const continuations = await db
      .select({ userId: web_browser_continuations.user_id })
      .from(web_browser_continuations)
      .where(eq(web_browser_continuations.binding_hash, bindingHash));
    expect(continuations).toEqual([{ userId: bystander.id }]);
  });
});
