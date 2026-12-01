import { afterEach, describe, expect, it } from '@jest/globals';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organizations,
  passkey_credentials,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUserAndGoogleAuth } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  enqueueSsoAuthority,
  enqueueUserAuthority,
  primaryEmailAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { blockUser } from './block';
import { linkAuthProviderToUser, unlinkAuthProviderFromUser } from './index';
import { disableUserAccessForDeletion } from './deletion-queue/deletion-access';
import { unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import { deletePasskey } from '@/lib/auth/passkey';

const proof = process.env.UTS_WEB_AUTHORITY_LOCAL_RECEIVER === 'on' ? describe : describe.skip;
const issuer = 'http://127.0.0.1:8800';
const send = createWebAuthoritySender({ issuer, mint: async scope => `uts-dev-sts:web:${scope}` });
const drain = () => drainWebAuthority({ send, lookupSso: async () => null });
const actor = 'system:proof';
const fixtureIds: string[] = [];

async function setupUser() {
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: `${randomUUID()}@gmail.com`,
  });
  fixtureIds.push(user.id);
  return user;
}

async function snapshot(id: string) {
  const source = await loadUtsAccountSnapshot(id);
  if (source.outcome !== 'snapshot')
    throw new Error(`Unexpected synthetic source result: ${source.outcome}`);
  return source.snapshot;
}

async function rawImport(body: object) {
  const response = await fetch(new URL('/internal/accounts/import', issuer), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer uts-dev-sts:web:uts:accounts.import',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  return { status: response.status, body: await response.json() };
}

proof('Web primary to local UTS receiver', () => {
  const flag = process.env.UTS_WEB_AUTHORITY_OUTBOX;
  afterEach(async () => {
    if (flag === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    else process.env.UTS_WEB_AUTHORITY_OUTBOX = flag;
    const ids = fixtureIds.splice(0);
    if (ids.length === 0) return;
    await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, ids));
  });

  it('discriminates the dispatch window from the committed receiver deletion fence', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const old = await snapshot(user.id);
    await db.transaction(tx =>
      disableUserAccessForDeletion(tx, {
        userId: user.id,
        requestedByKiloUserId: null,
        nowIso: new Date().toISOString(),
      })
    );
    expect(await loadUtsAccountSnapshot(user.id)).not.toMatchObject({ outcome: 'snapshot' });
    // This can still import before the asynchronous deletion reaches UTS, so it is not a hold.
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, user.id));
    const row = rows[0];
    if (!row) throw new Error('Missing deletion operation');
    let receipt = await drain();
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 409,
      body: { error: 'deleted' },
    });
    // A real local feed can be warming up after its first write. A retry must use the same event.
    for (let attempt = 0; 'retry' in receipt && receipt.retry > 0 && attempt < 4; attempt++) {
      await sleep(1_000);
      await db
        .update(uts_web_authority_outbox)
        .set({ due_at: sql`now()` })
        .where(eq(uts_web_authority_outbox.subject, user.id));
      receipt = await drain();
    }
    expect(receipt).toMatchObject({ done: 1 });
    await expect(send({ ...row, attempts: 2 })).resolves.toEqual({ state: 'done' });
  });

  it('refuses an in-flight unblocked snapshot after sync and survives a sender restart', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const old = await snapshot(user.id);
    await blockUser({ kiloUserId: user.id, reason: 'fixture' });
    const blocked = await snapshot(user.id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.source_version).toBeGreaterThan(old.source_version);
    await expect(
      drainWebAuthority({
        lookupSso: async () => null,
        send: async row => {
          expect(await send(row)).toEqual({ state: 'done' });
          throw new Error('lost sender response');
        },
      })
    ).rejects.toThrow('lost sender response');
    await expect(rawImport(old)).resolves.toMatchObject({ status: 409, body: { error: 'stale' } });
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.subject, user.id));
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await unblockBulkBlockedUsers('fixture', new Date().toISOString().slice(0, 10), null);
    const active = await snapshot(user.id);
    expect(active.status).toBe('active');
    expect(active.source_version).toBeGreaterThan(blocked.source_version);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(blocked)).resolves.toMatchObject({
      status: 409,
      body: { error: 'stale' },
    });
    await expect(rawImport(active)).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
  });

  it('writes a credential fence for an unimported Web account using the exact removed legacy identifier', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const legacySubject = randomUUID();
    const linking = {
      kilo_user_id: user.id,
      provider: 'github' as const,
      provider_account_id: legacySubject,
      email: user.google_user_email,
      avatar_url: '',
      hosted_domain: null,
      display_name: null,
    };
    await expect(linkAuthProviderToUser(linking)).resolves.toMatchObject({ success: true });
    const old = await snapshot(user.id);
    await expect(unlinkAuthProviderFromUser(user.id, 'github')).resolves.toMatchObject({
      success: true,
    });
    const fresh = await snapshot(user.id);
    expect(fresh.source_version).toBeGreaterThan(old.source_version);
    expect(fresh.verified_identities).not.toContainEqual(
      expect.objectContaining({ provider_subject: legacySubject })
    );
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({ status: 409, body: { error: 'stale' } });
    await expect(linkAuthProviderToUser(linking)).resolves.toMatchObject({ success: true });
    const relinked = await snapshot(user.id);
    expect(relinked.source_version).toBeGreaterThan(fresh.source_version);
    expect(relinked.verified_identities).toContainEqual(
      expect.objectContaining({ provider_subject: legacySubject })
    );
    await expect(rawImport(relinked)).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
  });

  it('fences the stale passkey snapshot and requires recovery for an unattested downgrade', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const credentialId = randomBytes(32).toString('base64url');
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: credentialId,
      public_key: randomBytes(64).toString('base64url'),
      sign_count: 0,
      device_type: 'multiDevice',
      backed_up: true,
    });
    const old = await snapshot(user.id);
    expect(old.passkeys).toMatchObject([{ credential_id: credentialId }]);
    await expect(deletePasskey(user.id, credentialId)).resolves.not.toBeNull();
    const fresh = await snapshot(user.id);
    expect(fresh.passkeys).toEqual([]);
    expect(fresh.source_version).toBeGreaterThan(old.source_version);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({ status: 409, body: { error: 'stale' } });
    await expect(rawImport(fresh)).resolves.toMatchObject({
      status: 409,
      body: { outcome: 'refused', error: 'credential_recovery_required' },
    });
  });

  it('refuses an older snapshot after the primary mailbox authority moves', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const old = await snapshot(user.id);
    const updated = `${randomUUID()}@gmail.com`;
    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ google_user_email: updated })
        .where(eq(kilocode_users.id, user.id));
      await enqueueUserAuthority(tx, user.id, primaryEmailAuthorityEvent(updated, actor));
    });
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({ status: 409, body: { error: 'stale' } });
    await expect(loadUtsAccountSnapshot(user.id)).resolves.toMatchObject({
      outcome: 'unverified_primary_email',
    });
  });

  it('retains unconfirmed movement as a next step for the already imported account', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const old = await snapshot(user.id);
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 200,
      body: { account_id: user.id },
    });
    const updated = `${randomUUID()}@gmail.com`;
    await db.transaction(async tx => {
      await tx
        .update(kilocode_users)
        .set({ google_user_email: updated })
        .where(eq(kilocode_users.id, user.id));
      await enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent(updated, 'system:scim-mailbox-move')
      );
    });
    const [row] = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, user.id));
    if (!row) throw new Error('missing mailbox event');
    const forbidden = await fetch(new URL('/internal/authority/email', issuer), {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer uts-dev-sts:web:uts:authority.sync',
      },
      body: JSON.stringify({
        ...row.body,
        move: { kind: 'confirmed' },
        operation_id: row.operation_id,
        subject: user.id,
        source_version: row.source_version,
      }),
    });
    expect(forbidden.status).toBe(400);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    const replay = await fetch(new URL('/internal/authority/email', issuer), {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer uts-dev-sts:web:uts:authority.sync',
      },
      body: JSON.stringify({
        ...row.body,
        operation_id: row.operation_id,
        subject: user.id,
        source_version: row.source_version,
      }),
    });
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({
      outcome: 'already_applied',
      mailbox_action: 'confirm_with_existing_method',
    });
  });

  it('settles an applied membership replay without creating reconciliation work', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({ status: 200 });
    await db.transaction(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'membership',
        body: { actor, app_organization_id: randomUUID(), role: 'member' },
      })
    );
    await expect(
      drainWebAuthority({
        lookupSso: async () => null,
        send: async row => {
          expect(await send(row)).toEqual({ state: 'done' });
          throw new Error('lost membership receipt');
        },
      })
    ).rejects.toThrow('lost membership receipt');
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.subject, user.id));
    await expect(drain()).resolves.toMatchObject({ done: 1, dead: 0 });
  });

  it('does not mistake a pre-import membership fence for membership synchronization', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    await db.transaction(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'membership', body: { actor, app_organization_id: randomUUID(), role: 'member' } },
        { kind: 'revoke', body: { actor, reason: 'access_block' } }
      )
    );
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(drain()).resolves.toMatchObject({ dead: 1 });
    const rows = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, user.id));
    expect(rows).toEqual([
      expect.objectContaining({ dead_reason: 'membership_reconciliation_required' }),
    ]);
  });

  it('refuses a pre-policy generic import once the required domain is synced', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const domain = `company-${randomUUID()}.invalid`;
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `fixture@${domain}`,
      hosted_domain: domain,
    });
    const organization = await createTestOrganization('Synthetic company', user.id, 0);
    fixtureIds.push(user.id, organization.id);
    const old = await snapshot(user.id);
    await db.transaction(async tx => {
      await tx
        .update(organizations)
        .set({ sso_domain: domain })
        .where(eq(organizations.id, organization.id));
      await enqueueSsoAuthority(tx, organization.id, { actor, domain, released: false });
    });
    expect(await loadUtsAccountSnapshot(user.id)).not.toMatchObject({ outcome: 'snapshot' });
    await expect(
      drainWebAuthority({
        send,
        lookupSso: async () => ({
          id: `org_${randomUUID()}`,
          connectionIds: [`conn_${randomUUID()}`],
          verifiedDomains: [domain],
        }),
      })
    ).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 409,
      body: { error: 'sso_authority_mismatch' },
    });
  });
});
