import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUserAndGoogleAuth } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { reconcileWebOrganizationMemberships } from '@kilocode/web-shared/lib/uts-bff/web-membership-reconciliation';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  enqueueSsoAuthority,
  enqueueUserAuthority,
  primaryEmailAuthorityEvent,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { blockUser } from './block';
import { linkAuthProviderToUser, unlinkAuthProviderFromUser } from './index';
import { disableUserAccessForDeletion } from './deletion-queue/deletion-access';
import { unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import { deletePasskey } from '@/lib/auth/passkey';
import { upsertDirectoryUser } from '@/lib/scim/directory-sync';

const proof = process.env.UTS_WEB_AUTHORITY_LOCAL_RECEIVER === 'on' ? describe : describe.skip;
const issuer = process.env.UTS_WEB_AUTHORITY_LOCAL_RECEIVER_URL ?? 'http://127.0.0.1:8800';
const noRemovalIssuer =
  process.env.UTS_WEB_AUTHORITY_LOCAL_NO_REMOVAL_URL ?? 'http://127.0.0.1:8801';
const transport = (endpoint: string) => ({
  issuer: endpoint,
  mint: async (scope: string) => `uts-dev-sts:web:${scope}`,
});
const sender = (endpoint: string) => createWebAuthoritySender(transport(endpoint));
const send = sender(issuer);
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

// An independent readback and synthetic session seed on the disposable receiver database.
function receiverPg(subject: string, query: string) {
  return execFileSync(
    'psql',
    [
      '-XAt',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `subject=${subject}`,
      '-h',
      '127.0.0.1',
      '-p',
      process.env.UTS_WEB_AUTHORITY_LOCAL_DB_PORT ?? '55434',
      '-U',
      'postgres',
      '-d',
      process.env.UTS_WEB_AUTHORITY_LOCAL_DB_NAME ?? 'uts',
    ],
    { input: query, encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'uts-local-superuser' } }
  ).trim();
}

proof('Web primary to local UTS receiver', () => {
  const flag = process.env.UTS_WEB_AUTHORITY_OUTBOX;
  const scrub = process.env.UTS_WEB_AUTHORITY_SCRUB;
  const browser = process.env.UTS_BROWSER_SESSIONS;
  const copy = process.env.UTS_WEB_ACCOUNT_COPY;
  beforeEach(() => {
    process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
    process.env.UTS_WEB_ACCOUNT_COPY = 'off';
    process.env.UTS_BROWSER_SESSIONS = 'off';
  });
  afterEach(async () => {
    if (flag === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    else process.env.UTS_WEB_AUTHORITY_OUTBOX = flag;
    if (scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    else process.env.UTS_WEB_AUTHORITY_SCRUB = scrub;
    if (browser === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = browser;
    if (copy === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
    else process.env.UTS_WEB_ACCOUNT_COPY = copy;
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
    await withWebAuthorityWriter(tx =>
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
    await withWebAuthorityWriter(async tx => {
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

  it('retains the exact normalized identity on a flag-off replay of a previously imported account', async () => {
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    const user = await setupUser();
    const mixed = `Local-${randomUUID()}@EXAMPLE.test`;
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'email',
      provider_account_id: mixed,
      email: mixed,
      avatar_url: '',
    });
    const replay = await snapshot(user.id);
    const previous = replay.verified_identities.map(method => {
      const { legacy_provider_subject: _sourceId, ...wire } = method;
      return wire;
    });
    await expect(rawImport({ ...replay, verified_identities: previous })).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
    expect(replay.verified_identities).toEqual(previous);
    await expect(rawImport(replay)).resolves.toMatchObject({
      status: 200,
      body: { account_id: user.id },
    });
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const active = await snapshot(user.id);
    expect(active.verified_identities).toEqual(previous);
    await expect(rawImport(active)).resolves.toMatchObject({
      status: 200,
      body: { account_id: user.id },
    });
  });

  it('retries an actual unconfirmed SCIM move with removal off, then revokes only mailbox-origin sessions with protection on', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'email',
      provider_account_id: user.google_user_email,
      email: user.google_user_email,
      avatar_url: '',
    });
    const old = await snapshot(user.id);
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 200,
      body: { account_id: user.id },
    });
    receiverPg(
      user.id,
      `
      INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
      SELECT :'subject', sha256(convert_to(gen_random_uuid()::text, 'UTF8')), now(), ARRAY[origin], now() + interval '1 hour', now() + interval '1 day'
      FROM unnest(ARRAY['email_code', 'sso']::uts.auth_method[]) AS origin;
      INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
      SELECT :'subject', 'desktop', 'synthetic', 'linux', now(), ARRAY[origin]
      FROM unnest(ARRAY['email_code', 'sso']::uts.auth_method[]) AS origin;
    `
    );
    const sessions = () =>
      receiverPg(
        user.id,
        `
      SELECT 'browser', amr[1]::text, status FROM uts.browser_sessions WHERE account_id = :'subject'
      UNION ALL
      SELECT 'device', amr[1]::text, status FROM uts.device_sessions WHERE account_id = :'subject' ORDER BY 1, 2;
    `
      );
    const directoryId = `directory_${randomUUID()}`;
    const externalId = `directory_user_${randomUUID()}`;
    const domain = `company-${randomUUID()}.invalid`;
    const updated = `fixture@${domain}`;
    const organization = await createTestOrganization('Synthetic directory', user.id, 0);
    fixtureIds.push(organization.id);
    await db
      .update(organizations)
      .set({ directory_id: directoryId })
      .where(eq(organizations.id, organization.id));
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain,
    });
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, user.id));
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'workos',
      provider_account_id: externalId,
      email: user.google_user_email,
      avatar_url: '',
    });
    await expect(
      upsertDirectoryUser(externalId, { directoryId, email: updated, firstName: 'Synthetic' })
    ).resolves.toEqual({ id: user.id, created: false });
    await expect(
      db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.provider_account_id, externalId),
      })
    ).resolves.toMatchObject({ email: updated });
    const [row] = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, user.id));
    if (!row) throw new Error('missing mailbox event');
    expect(row).toMatchObject({
      kind: 'email',
      body: { primary_email: updated, move: { kind: 'unconfirmed' } },
    });
    const requestMove = (
      endpoint: string,
      body: object,
      path = '/internal/authority/email-unconfirmed'
    ) =>
      fetch(new URL(path, endpoint), {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer uts-dev-sts:web:uts:authority.sync',
        },
        body: JSON.stringify({
          ...body,
          operation_id: row.operation_id,
          subject: user.id,
          source_version: row.source_version,
        }),
      });
    expect((await requestMove(issuer, row.body, '/internal/authority/email')).status).toBe(400);
    expect((await requestMove(noRemovalIssuer, row.body)).status).toBe(503);
    await expect(
      drainWebAuthority({ send: sender(noRemovalIssuer), lookupSso: async () => null })
    ).resolves.toMatchObject({ retry: 1, done: 0 });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([
      expect.objectContaining({ operation_id: row.operation_id, dead_reason: null, attempts: 1 }),
    ]);
    expect(
      receiverPg(
        user.id,
        `SELECT primary_email FROM uts.accounts WHERE id = :'subject'; SELECT count(*) FROM uts.pending_mailbox_moves WHERE subject = :'subject';`
      )
    ).toBe(`${user.google_user_email}\n0`);
    expect(sessions().split('\n')).toEqual([
      'browser|email_code|active',
      'browser|sso|active',
      'device|email_code|active',
      'device|sso|active',
    ]);
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.operation_id, row.operation_id));
    const forbidden = await requestMove(issuer, { ...row.body, move: { kind: 'confirmed' } });
    expect(forbidden.status).toBe(400);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    await expect(drain()).resolves.toMatchObject({ claimed: 0 });
    expect(sessions().split('\n')).toEqual([
      'browser|email_code|revoked',
      'browser|sso|active',
      'device|email_code|revoked',
      'device|sso|active',
    ]);
    expect(
      receiverPg(
        user.id,
        `SELECT primary_email FROM uts.pending_mailbox_moves WHERE subject = :'subject';`
      )
    ).toBe(updated);
    let replay = await requestMove(noRemovalIssuer, row.body);
    // The second Worker must publish the persisted revocation to its cold local feeds too.
    for (let attempt = 0; replay.status === 503 && attempt < 4; attempt++) {
      await replay.body?.cancel();
      await sleep(1_000);
      replay = await requestMove(noRemovalIssuer, row.body);
    }
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toMatchObject({
      outcome: 'already_applied',
      mailbox_move: 'unconfirmed',
      mailbox_action: 'confirm_with_existing_method',
    });
  });

  it('settles an applied membership replay without creating reconciliation work', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({ status: 200 });
    await withWebAuthorityWriter(tx =>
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
    await withWebAuthorityWriter(tx =>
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

  it('reconciles historical and no_subject ordinary memberships against the real receiver', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const user = await setupUser();
    const stale = await createTestOrganization('Stale membership', user.id, 0);
    const historical = await createTestOrganization('Historical membership', user.id, 0);
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'membership',
        body: { actor, app_organization_id: stale.id, role: 'member' },
      })
    );
    const [old] = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, user.id));
    expect(old).toBeDefined();
    await expect(drain()).resolves.toMatchObject({ dead: 1 });
    await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({ status: 200 });
    await expect(send({ ...old, attempts: 2 })).resolves.toEqual({
      state: 'dead',
      reason: 'membership_reconciliation_required',
    });

    const request = () =>
      reconcileWebOrganizationMemberships(user.id, [historical.id, stale.id], {
        transport: transport(issuer),
        signal: AbortSignal.timeout(5_000),
      });
    await expect(request()).resolves.toEqual({ pendingOrganizationIds: [] });
    await expect(request()).resolves.toEqual({ pendingOrganizationIds: [] });
    expect(
      receiverPg(
        user.id,
        `SELECT role || ':' || status FROM uts.org_memberships WHERE account_id = :'subject' ORDER BY org_id`
      )
    ).toBe('owner:active\nowner:active');
    expect(
      await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).toEqual([]);
  });

  it('refuses a pre-policy generic import, then admits it after superseding an unverified SSO intent with a clear', async () => {
    process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
    const domain = `company-${randomUUID()}.invalid`;
    const user = await insertTestUserAndGoogleAuth({
      google_user_email: `fixture@${domain}`,
      hosted_domain: domain,
    });
    const organization = await createTestOrganization('Synthetic company', user.id, 0);
    fixtureIds.push(user.id, organization.id);
    const old = await snapshot(user.id);
    const updateSso = (ssoDomain: string | null) =>
      withWebAuthorityWriter(async tx => {
        await tx
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id));
        if (ssoDomain) {
          await tx
            .insert(organization_sso_domains)
            .values({ organization_id: organization.id, domain: ssoDomain });
        }
        await enqueueSsoAuthority(tx, organization.id, {
          actor,
          domains: ssoDomain ? [ssoDomain] : [],
          released: false,
        });
      });
    const workos = {
      id: `org_${randomUUID()}`,
      connectionIds: [`conn_${randomUUID()}`],
      verifiedDomains: [domain],
    };
    const dispatch = () => drainWebAuthority({ send, lookupSso: async () => workos });
    await updateSso(domain);
    expect(await loadUtsAccountSnapshot(user.id)).not.toMatchObject({ outcome: 'snapshot' });
    await expect(dispatch()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 409,
      body: { error: 'sso_authority_mismatch' },
    });
    await updateSso(`unverified-${randomUUID()}.invalid`);
    await expect(dispatch()).resolves.toMatchObject({ retry: 1 });
    await updateSso(null);
    await expect(dispatch()).resolves.toMatchObject({ done: 1 });
    await expect(rawImport(old)).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
  });

  it.each(['before', 'after', 'ambiguous-retry'] as const)(
    'supersedes a frozen SSO move after confirmed conflict (%s)',
    async timing => {
      process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
      const domain = `company-${randomUUID()}.invalid`;
      const conflict = `company-${randomUUID()}.invalid`;
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: `fixture@${domain}`,
        hosted_domain: domain,
      });
      const owner = await createTestOrganization('Synthetic owner', user.id, 0);
      const other = await createTestOrganization('Synthetic competitor', user.id, 0);
      fixtureIds.push(user.id, owner.id, other.id);
      const old = await snapshot(user.id);
      const setPolicy = (id: string, ssoDomain: string | null) =>
        withWebAuthorityWriter(async tx => {
          await tx
            .delete(organization_sso_domains)
            .where(eq(organization_sso_domains.organization_id, id));
          if (ssoDomain) {
            await tx
              .insert(organization_sso_domains)
              .values({ organization_id: id, domain: ssoDomain });
          }
          await enqueueSsoAuthority(tx, id, {
            actor,
            domains: ssoDomain ? [ssoDomain] : [],
            released: false,
          });
        });
      const lookupSso = async (id: string) => ({
        id: `org_${id}`,
        connectionIds: [`conn_${id}`],
        verifiedDomains: id === owner.id ? [domain, conflict] : [conflict],
      });
      const pending = () =>
        db
          .select()
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, owner.id));
      const drain = () => drainWebAuthority({ send, lookupSso });
      await setPolicy(owner.id, domain);
      // The other org owns B in UTS even though WorkOS now reports B verified for the first org.
      await withWebAuthorityWriter(tx =>
        enqueueSsoAuthority(tx, other.id, { actor, domains: [conflict], released: false })
      );
      await expect(drain()).resolves.toMatchObject({ done: 2 });
      await expect(rawImport(old)).resolves.toMatchObject({
        status: 409,
        body: { error: 'sso_authority_mismatch' },
      });

      await setPolicy(owner.id, conflict);
      const [operation] = await pending();
      if (!operation) throw new Error('missing conflicting operation');
      const confirmed = async (row: Parameters<typeof send>[0]) => {
        expect(row).toMatchObject({
          operation_id: operation.operation_id,
          source_version: operation.source_version,
          body: { verified_domains: [conflict] },
        });
        expect(row.body).not.toHaveProperty('prewrite_domain_conflict');
        const result = await send(row);
        expect(result).toMatchObject({ state: 'retry', confirmedSsoDomainConflict: true });
        return result;
      };
      const first = await drainWebAuthority({
        lookupSso,
        send: async row => {
          const result = await confirmed(row);
          if (timing === 'before') {
            await setPolicy(owner.id, null);
            expect(await pending()).toContainEqual(
              expect.objectContaining({ operation_id: operation.operation_id })
            );
          }
          return result;
        },
      });
      if (timing !== 'before') {
        expect(first).toMatchObject({ retry: 1 });
        await expect(pending()).resolves.toEqual([
          expect.objectContaining({
            operation_id: operation.operation_id,
            body: expect.objectContaining({ prewrite_domain_conflict: true }),
          }),
        ]);
        const makeDue = () =>
          db
            .update(uts_web_authority_outbox)
            .set({ due_at: sql`now()` })
            .where(eq(uts_web_authority_outbox.operation_id, operation.operation_id));
        await makeDue();
        if (timing === 'ambiguous-retry') {
          await expect(
            drainWebAuthority({
              lookupSso,
              send: async row => {
                expect(row.body).not.toHaveProperty('prewrite_domain_conflict');
                await setPolicy(owner.id, null);
                return { state: 'retry' };
              },
            })
          ).resolves.toMatchObject({ retry: 1 });
          await expect(pending()).resolves.toHaveLength(2);
          await expect(drain()).resolves.toMatchObject({ claimed: 0 });
          await makeDue();
          await expect(
            drainWebAuthority({
              lookupSso,
              send: async row => {
                const receipt = await confirmed(row);
                await db
                  .update(uts_web_authority_outbox)
                  .set({ lease_id: randomUUID() })
                  .where(eq(uts_web_authority_outbox.operation_id, operation.operation_id));
                return receipt;
              },
            })
          ).resolves.toMatchObject({ expired: 1 });
          await expect(pending()).resolves.toHaveLength(2);
          await makeDue();
          await expect(drainWebAuthority({ lookupSso, send: confirmed })).resolves.toMatchObject({
            done: 1,
          });
        } else {
          // No correction yet: a claim retries the exact wire body without its local marker.
          await expect(drainWebAuthority({ lookupSso, send: confirmed })).resolves.toMatchObject({
            retry: 1,
          });
          await setPolicy(owner.id, null);
        }
      }
      await expect(pending()).resolves.toEqual([
        expect.objectContaining({ body: expect.objectContaining({ domains: [] }) }),
      ]);
      await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
      await expect(rawImport(old)).resolves.toMatchObject({
        status: 200,
        body: { outcome: 'imported', account_id: user.id },
      });
    }
  );
});
