import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_sso_domains,
  organizations,
  passkey_credentials,
  user_auth_provider,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { UTS_AUTHORITY_SCOPE } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUserAndGoogleAuth } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import {
  enqueueUserAuthority,
  primaryEmailAuthorityEvent,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { resetAccountToMagicLink } from './account-recovery';
import { blockUser } from './block';
import { utsRecoveryState } from './uts-recovery-state';
import { createOrUpdateUser, linkAuthProviderToUser, unlinkAuthProviderFromUser } from './index';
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
const drain = () => drainWebAuthority({ send });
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

describe('the membership-removed sender', () => {
  it('posts the removal to the authority path with the authority sync scope', async () => {
    const operation_id = randomUUID();
    const subject = randomUUID();
    const scopes: string[] = [];
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ outcome: 'applied', operation_id }));
    try {
      const send = createWebAuthoritySender({
        issuer: 'http://127.0.0.1:8800',
        mint: async scope => {
          scopes.push(scope);
          return 'synthetic';
        },
      });
      const body = {
        actor: 'user:owner-1',
        org_id: randomUUID(),
        change: 'removed',
        notify: ['owner-1'],
      };
      const row = { kind: 'membership-removed', operation_id, subject, source_version: 4 };
      await expect(send({ ...row, body, attempts: 1 })).resolves.toEqual({ state: 'done' });
      expect(scopes).toEqual([UTS_AUTHORITY_SCOPE]);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0] ?? [];
      expect(url).toEqual(new URL('http://127.0.0.1:8800/internal/authority/membership-removed'));
      expect(JSON.parse(String(init?.body))).toEqual({
        ...body,
        subject,
        operation_id,
        source_version: 4,
      });
      // The body is exact: a key the contract does not name is never delivered.
      await expect(
        send({ ...row, body: { ...body, role: 'member' }, attempts: 1 })
      ).resolves.toEqual({ state: 'dead', reason: 'invalid_event' });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  });
});

proof('Web primary to local UTS receiver', () => {
  const browserEnv = {
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
  };
  const restoreBrowserEnv = (env = browserEnv) => {
    if (env.VERCEL === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = env.VERCEL;
    if (env.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = env.VERCEL_ENV;
    if (env.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
    else process.env.VERCEL_TARGET_ENV = env.VERCEL_TARGET_ENV;
  };
  beforeEach(() => {
    delete process.env.VERCEL;
    process.env.VERCEL_ENV = 'development';
    process.env.VERCEL_TARGET_ENV = 'development';
  });
  afterEach(async () => {
    restoreBrowserEnv();
    const ids = fixtureIds.splice(0);
    if (ids.length === 0) return;
    await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, ids));
  });

  it('discriminates the dispatch window from the committed receiver deletion fence', async () => {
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
    const user = await setupUser();
    const old = await snapshot(user.id);
    await blockUser({ kiloUserId: user.id, reason: 'fixture' });
    const blocked = await snapshot(user.id);
    expect(blocked.status).toBe('blocked');
    expect(blocked.source_version).toBeGreaterThan(old.source_version);
    await expect(
      drainWebAuthority({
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
    await db.insert(user_auth_provider).values(linking);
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

  it('fences the stale passkey snapshot and imports the downgrade while another method remains', async () => {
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
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
    expect(
      receiverPg(
        user.id,
        `SELECT status, credential_recovery_required FROM uts.accounts WHERE id = :'subject';`
      )
    ).toBe('active|f');
  });

  it('refuses an older snapshot after the primary mailbox authority moves', async () => {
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

  it('retains the exact normalized identity on a copy-off replay of a previously imported account', async () => {
    const enabled = {
      VERCEL: process.env.VERCEL,
      VERCEL_ENV: process.env.VERCEL_ENV,
      VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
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
    restoreBrowserEnv(enabled);
    const active = await snapshot(user.id);
    expect(active.verified_identities).toEqual(previous);
    await expect(rawImport(active)).resolves.toMatchObject({
      status: 200,
      body: { account_id: user.id },
    });
  });

  it('retries an actual unconfirmed SCIM move with removal off, then revokes only mailbox-origin device sessions with protection on', async () => {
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
    const queued = () =>
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
        .orderBy(uts_web_authority_outbox.source_version);
    const [predecessor] = await queued();
    expect(predecessor).toMatchObject({
      kind: 'end-browser-sessions',
      body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
    });
    await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
    const [row] = await queued();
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
    await expect(drainWebAuthority({ send: sender(noRemovalIssuer) })).resolves.toMatchObject({
      retry: 1,
      done: 0,
    });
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
    // The move's session-end predecessor already ended every browser session.
    expect(sessions().split('\n')).toEqual([
      'browser|email_code|revoked',
      'browser|sso|revoked',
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
      'browser|sso|revoked',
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

  it('delivers a membership removal for a subject the receiver does not hold', async () => {
    const user = await setupUser();
    await expect(
      send({
        kind: 'membership-removed',
        body: { actor, org_id: randomUUID(), change: 'removed', notify: [] },
        operation_id: randomUUID(),
        subject: user.id,
        source_version: 1,
        attempts: 1,
      })
    ).resolves.toEqual({ state: 'done' });
  });

  it('relinks a Google and passkey account to its WorkOS row in UTS and quarantines an unqualified connection', async () => {
    const domain = `workos-${randomUUID().slice(0, 8)}.test`;
    const connection = `conn_${randomUUID().replaceAll('-', '')}`;
    const fixture = await fetch(new URL('/__dev/authority/organizations', issuer), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        {
          id: randomUUID(),
          enforcement: 'off',
          workosOrganizationId: `org_${randomUUID()}`,
          workosConnectionIds: [connection],
          verifiedDomains: [domain],
          members: [],
        },
      ]),
      signal: AbortSignal.timeout(4000),
    });
    expect(fixture.status).toBe(200);

    const receiverState = (subject: string) =>
      JSON.parse(
        receiverPg(
          subject,
          `SELECT json_build_object('status', status,
            'recovery', credential_recovery_required,
            'methods', (SELECT coalesce(json_agg(json_build_array(provider, provider_subject)), '[]')
              FROM uts.sign_in_methods WHERE account_id = :'subject'),
            'passkeys', (SELECT count(*) FROM uts.passkey_credentials WHERE account_id = :'subject'))
          FROM uts.accounts WHERE id = :'subject';`
        )
      );

    const drainSubject = async (subject: string) => {
      for (let attempt = 0; attempt < 12; attempt++) {
        const remaining = await db
          .select({ operation_id: uts_web_authority_outbox.operation_id })
          .from(uts_web_authority_outbox)
          .where(
            and(
              eq(uts_web_authority_outbox.subject, subject),
              isNull(uts_web_authority_outbox.dead_reason)
            )
          );
        if (remaining.length === 0) return;
        await db
          .update(uts_web_authority_outbox)
          .set({ due_at: sql`now()` })
          .where(eq(uts_web_authority_outbox.subject, subject));
        const receipt = await drain();
        if (!('claimed' in receipt) || receipt.claimed === 0) return;
        if (receipt.retry > 0) await sleep(1_000);
      }
    };

    const relink = async (targetConnection: string | null) => {
      const user = await insertTestUserAndGoogleAuth({
        google_user_email: `${randomUUID()}@${domain}`,
      });
      fixtureIds.push(user.id);
      await db.insert(user_auth_provider).values({
        kilo_user_id: user.id,
        provider: 'email',
        provider_account_id: user.google_user_email,
        email: user.google_user_email,
        avatar_url: '',
      });
      await db.insert(passkey_credentials).values({
        kilo_user_id: user.id,
        credential_id: randomBytes(32).toString('base64url'),
        public_key: randomBytes(64).toString('base64url'),
        sign_count: 0,
        device_type: 'multiDevice',
        backed_up: true,
      });
      await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({
        status: 200,
        body: { outcome: 'imported', account_id: user.id },
      });
      const providerSubject = `workos_${randomUUID()}`;
      const result = await createOrUpdateUser(
        {
          google_user_email: user.google_user_email,
          google_user_name: 'WorkOS Member',
          google_user_image_url: '',
          hosted_domain: domain,
          provider: 'workos',
          provider_account_id: providerSubject,
          connection_id: targetConnection,
        },
        undefined,
        true
      );
      expect(result).toMatchObject({ success: true });
      await drainSubject(user.id);
      return { user, providerSubject };
    };

    const linked = await relink(connection);
    expect(receiverState(linked.user.id)).toEqual({
      status: 'active',
      recovery: false,
      methods: [['workos', linked.providerSubject]],
      passkeys: 0,
    });
    expect(
      await db
        .select({ kind: uts_web_authority_outbox.kind })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, linked.user.id))
    ).toEqual([]);

    // An unqualified connection, and a SCIM takeover that proved none, both quarantine.
    for (const unproven of [`conn_${randomUUID().replaceAll('-', '')}`, null]) {
      const quarantined = await relink(unproven);
      expect(receiverState(quarantined.user.id)).toEqual({
        status: 'blocked',
        recovery: true,
        methods: [],
        passkeys: 0,
      });
      expect(
        await db
          .select({
            kind: uts_web_authority_outbox.kind,
            dead_reason: uts_web_authority_outbox.dead_reason,
            connection: sql<
              string | null
            >`${uts_web_authority_outbox.body}->>'workos_connection_id'`,
          })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, quarantined.user.id))
      ).toEqual([
        {
          kind: 'workos-relink',
          dead_reason: 'credential_recovery_required',
          connection: unproven,
        },
      ]);
    }
  });

  async function settledDrain(subject: string) {
    let receipt = await drain();
    // A real local feed can be warming up after its first write. A retry must use the same event.
    for (let attempt = 0; 'retry' in receipt && receipt.retry > 0 && attempt < 4; attempt++) {
      await sleep(1_000);
      await db
        .update(uts_web_authority_outbox)
        .set({ due_at: sql`now()` })
        .where(eq(uts_web_authority_outbox.subject, subject));
      receipt = await drain();
    }
    return receipt;
  }

  function receiverAccount(subject: string) {
    return JSON.parse(
      receiverPg(
        subject,
        `SELECT json_build_object('status', status, 'recovery', credential_recovery_required,
          'methods', (SELECT coalesce(json_agg(json_build_array(provider, provider_subject)), '[]')
            FROM uts.sign_in_methods WHERE account_id = :'subject'),
          'passkeys', (SELECT count(*) FROM uts.passkey_credentials WHERE account_id = :'subject'))
        FROM uts.accounts WHERE id = :'subject';`
      )
    );
  }

  it('resets a Google and passkey account to the mailbox method in UTS', async () => {
    const user = await setupUser();
    await db.insert(passkey_credentials).values({
      kilo_user_id: user.id,
      credential_id: randomBytes(32).toString('base64url'),
      public_key: randomBytes(64).toString('base64url'),
      sign_count: 0,
      device_type: 'multiDevice',
      backed_up: true,
    });
    await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported', account_id: user.id },
    });
    expect(receiverAccount(user.id)).toMatchObject({ status: 'active', passkeys: 1 });

    expect(await resetAccountToMagicLink(user.id)).not.toBeNull();
    await expect(settledDrain(user.id)).resolves.toMatchObject({ done: 1, dead: 0 });

    expect(receiverAccount(user.id)).toEqual({
      status: 'active',
      recovery: false,
      methods: [['email', user.google_user_email.toLowerCase()]],
      passkeys: 0,
    });
    expect(await utsRecoveryState(user.id)).toBe('none');
  });

  it('keeps one UTS owner when another account claims the mailbox under another spelling during the reset', async () => {
    const user = await setupUser();
    const mailbox = user.google_user_email;
    const spelling = mailbox.toUpperCase();
    const other = await insertTestUserAndGoogleAuth({ google_user_email: spelling });
    fixtureIds.push(other.id);
    await expect(rawImport(await snapshot(user.id))).resolves.toMatchObject({
      status: 200,
      body: { outcome: 'imported' },
    });
    const name = `claim_spelling_${randomUUID().replaceAll('-', '')}`;
    // The claim commits inside the reset's own email insert, after its row lock found nothing.
    await db.execute(
      sql.raw(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ` +
          `INSERT INTO user_auth_provider (kilo_user_id, provider, provider_account_id, email, avatar_url) ` +
          `VALUES ('${other.id}', 'email', '${spelling}', '${spelling}', ''); RETURN NEW; END $$`
      )
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER ${name} BEFORE INSERT ON user_auth_provider FOR EACH ROW ` +
          `WHEN (NEW.kilo_user_id = '${user.id}' AND NEW.provider = 'email') EXECUTE FUNCTION ${name}()`
      )
    );
    try {
      expect(await resetAccountToMagicLink(user.id)).not.toBeNull();
    } finally {
      await db.execute(sql.raw(`DROP TRIGGER ${name} ON user_auth_provider`));
      await db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    }
    await expect(settledDrain(user.id)).resolves.toMatchObject({ done: 1, dead: 0 });
    expect(receiverAccount(user.id)).toMatchObject({
      status: 'active',
      methods: [['email', mailbox]],
    });

    // UTS compares delivered mailboxes, so the racing account cannot take the same mailbox there:
    // its primary address is already held, and behind that its email identity is already owned.
    await expect(rawImport(await snapshot(other.id))).resolves.toMatchObject({
      status: 409,
      body: { outcome: 'refused', error: 'email_taken' },
    });
    expect(
      receiverPg(
        other.id,
        `SELECT count(*) FROM uts.sign_in_methods WHERE account_id = :'subject';`
      )
    ).toBe('0');
  });

  it('quarantines the reset account in UTS when another account holds its mailbox there', async () => {
    const user = await setupUser();
    const other = await setupUser();
    for (const id of [user.id, other.id]) {
      await expect(rawImport(await snapshot(id))).resolves.toMatchObject({
        status: 200,
        body: { outcome: 'imported' },
      });
    }
    const mailbox = user.google_user_email.toLowerCase();
    receiverPg(
      other.id,
      `SET ROLE uts_owner;
       INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject, verified_email)
       VALUES (:'subject', 'email', '${mailbox}', '${mailbox}');`
    );

    expect(await resetAccountToMagicLink(user.id)).not.toBeNull();
    await expect(settledDrain(user.id)).resolves.toMatchObject({ dead: 1 });

    expect(receiverAccount(user.id)).toEqual({
      status: 'blocked',
      recovery: true,
      methods: [],
      passkeys: 0,
    });
    // The admin user page reads this state to show the quarantine notice and its clear action.
    expect(await utsRecoveryState(user.id)).toBe('quarantined');
  });
});
