import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { importPKCS8, SignJWT } from 'jose';
import { NextRequest } from 'next/server';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  device_refresh_tokens,
  device_sessions,
  kilocode_users,
  organization_sso_domains,
  organizations,
  user_auth_provider,
  uts_web_authority_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { APPLE_CLIENT_ID } from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  insertTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthority,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { POST as appleNotification } from '@/app/api/auth/apple-notifications/route';
import { upsertDirectoryUser } from '@/lib/scim/directory-sync';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { resetAccountToMagicLink } from './account-recovery';
import { linkAuthProviderToUser, unlinkAuthProviderFromUser } from './index';

const keyPath = process.env.UTS_WEB_AUTHORITY_LOCAL_SIGNING_KEY;
const proof = keyPath ? describe : describe.skip;
const issuer = 'http://127.0.0.1:8800';
const actor = 'system:proof';
const mint = async (scope: string) => {
  if (!keyPath) throw new Error('missing loopback signing fixture');
  const key = await importPKCS8(readFileSync(keyPath, 'utf8'), 'EdDSA');
  return new SignJWT({ client_id: 'web', req: 'web', scope, env: 'development' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'mailbox-local' })
    .setIssuer(STS_ISSUERS.development)
    .setAudience('uts')
    .setSubject('service:web')
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(key);
};
const send = createWebAuthoritySender({ issuer, mint });
const drain = (deliver = send) => drainWebAuthority({ send: deliver });

async function importAccount(body: object) {
  const response = await fetch(`${issuer}/internal/accounts/import`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await mint('uts:accounts.import')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  expect({ status: response.status, body: await response.json() }).toMatchObject({
    status: 200,
    body: { outcome: 'imported' },
  });
}

const fixtureIds: string[] = [];
async function fixture({ github = false, collision = true } = {}) {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: `${randomUUID()}@gmail.com`,
  });
  fixtureIds.push(user.id);
  if (github) {
    expect(
      await linkAuthProviderToUser({
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: randomUUID(),
        email: user.google_user_email,
        avatar_url: '',
        hosted_domain: null,
        display_name: null,
      })
    ).toMatchObject({ success: true });
  }
  const snapshot = await loadUtsAccountSnapshot(user.id);
  if (snapshot.outcome !== 'snapshot') throw new Error(`missing snapshot: ${snapshot.outcome}`);
  await importAccount(snapshot.snapshot);
  const domain = `company-${randomUUID()}.invalid`;
  const conflicting = `first@${domain}`;
  const correction = `corrected@${domain}`;
  const holder = `fixture-holder-${randomUUID()}`;
  if (collision) {
    await importAccount({
      app_user_id: holder,
      source_version: 1,
      primary_email: conflicting,
      status: 'active',
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          verified_email: conflicting,
          workos_connection_id: null,
          linked_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      sso_authority: null,
      passkeys: [],
    });
  }
  const directoryId = `directory_${randomUUID()}`;
  const externalId = `directory_user_${randomUUID()}`;
  const org = await createTestOrganization('Synthetic directory', user.id, 0);
  await db
    .update(organizations)
    .set({ directory_id: directoryId })
    .where(eq(organizations.id, org.id));
  await db.insert(organization_sso_domains).values({ organization_id: org.id, domain });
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
  const move = (email: string) => upsertDirectoryUser(externalId, { directoryId, email });
  const queued = () =>
    db.select().from(outbox).where(eq(outbox.subject, user.id)).orderBy(outbox.source_version);
  const due = (operationId: string) =>
    db
      .update(outbox)
      .set({ due_at: sql`now()` })
      .where(eq(outbox.operation_id, operationId));
  const receiver: Receiver = (query, variables = {}) =>
    execFileSync(
      'psql',
      [
        '-XAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        `subject=${user.id}`,
        ...Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]),
        '-h',
        '127.0.0.1',
        '-p',
        '55434',
        '-U',
        'postgres',
        '-d',
        'uts',
      ],
      { input: query, encoding: 'utf8', env: { ...process.env, PGPASSWORD: 'uts-local-superuser' } }
    ).trim();
  return { user, conflicting, correction, holder, move, queued, due, receiver };
}
const mailbox = `SELECT primary_email FROM uts.accounts WHERE id = :'subject';`;
type Receiver = (query: string, variables?: Record<string, string>) => string;
type QueuedOperation = typeof outbox.$inferSelect;
type Fixture = {
  user: Pick<typeof kilocode_users.$inferSelect, 'id'>;
  conflicting: string;
  move: (email: string) => Promise<unknown>;
  queued: () => Promise<QueuedOperation[]>;
  receiver: Receiver;
};

function receiverCredentials(receiver: Receiver) {
  const ids = receiver(`
    WITH browser AS (
      INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
      VALUES (:'subject', sha256(uuid_send(gen_random_uuid())), now(), '{oauth}',
        now() + interval '1 hour', now() + interval '1 day') RETURNING id
    ), device AS (
      INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
      VALUES (:'subject', 'mobile', 'fixture phone', 'android', now(), '{oauth}') RETURNING id
    ), mobile AS (
      INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
        token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
      SELECT :'subject', id, 'kilo-mobile', 'mobile', sha256(uuid_send(gen_random_uuid())),
        sha256(uuid_send(gen_random_uuid())), '{uts:pats.manage}', now() + interval '1 hour',
        now() + interval '1 day' FROM device RETURNING id
    ), gate AS (
      INSERT INTO uts.gate_passes (account_id, browser_session_id, tier, action, satisfied_by, expires_at)
      SELECT :'subject', id, 'b', 'pat_create', '{recent_sign_in}', now() + interval '5 minutes'
      FROM browser RETURNING id
    ), pat AS (
      INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
        scope, gate_pass_id, expires_at)
      SELECT :'subject', 'fixture PAT', sha256(uuid_send(gen_random_uuid())), 'test',
        'uts', 'uts:probe.read', id, now() + interval '1 day' FROM gate RETURNING id
    ) SELECT browser.id, mobile.id, pat.id FROM browser, mobile, pat;
  `);
  const [browser, mobile, pat] = ids.split('|');
  if (!browser || !mobile || !pat) throw new Error('missing receiver credentials');
  return { browser, mobile, pat };
}

function receiverState(receiver: Receiver) {
  return JSON.parse(
    receiver(`SELECT json_build_object(
    'browser', (SELECT coalesce(revoke_reason::text, status::text)
      FROM uts.browser_sessions WHERE account_id = :'subject'),
    'mobile', (SELECT coalesce(revoke_reason::text, status::text)
      FROM uts.refresh_grants WHERE account_id = :'subject'),
    'pat', (SELECT coalesce(revoke_reason::text, status::text)
      FROM uts.personal_access_tokens WHERE account_id = :'subject'),
    'revoked', revoked_before IS NOT NULL,
    'status', status,
    'providers', (SELECT json_agg(provider ORDER BY provider::text)
      FROM uts.sign_in_methods WHERE account_id = :'subject')
  ) FROM uts.accounts WHERE id = :'subject';`)
  );
}

async function settleScimSessionEndPredecessor(queued: Fixture['queued']) {
  const [predecessor] = await queued();
  expect(predecessor).toMatchObject({
    kind: 'end-browser-sessions',
    body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
  });
  await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
}

async function retryingMailbox({ conflicting, move, queued }: Fixture) {
  await move(conflicting);
  await settleScimSessionEndPredecessor(queued);
  await expect(drain()).resolves.toMatchObject({ claimed: 1, retry: 1 });
  const [row] = await queued();
  if (!row) throw new Error('missing retrying mailbox');
  expect(row).toMatchObject({
    kind: 'email',
    body: { move: { kind: 'unconfirmed' }, prewrite_mailbox_conflict: true },
    attempts: 1,
    lease_id: null,
  });
  return row;
}

async function deliverAndReadReceipt(
  { receiver, user }: Fixture,
  operation: QueuedOperation,
  effects: readonly (readonly [kind: string, id: string])[],
  credentialRef: string | null = null
) {
  await expect(
    drain(row => {
      expect(row).toMatchObject({
        operation_id: operation.operation_id,
        source_version: Number(operation.source_version),
        kind: operation.kind,
        body: operation.body,
      });
      return send(row);
    })
  ).resolves.toMatchObject({ claimed: 1, done: 1, retry: 0, dead: 0, expired: 0 });
  expect(
    JSON.parse(
      receiver(
        `SELECT coalesce((SELECT jsonb_build_object(
      'operation', receipt.operation, 'target', receipt.target,
      'version', receipt.source_version, 'credential', encode(receipt.credential_target_ref, 'hex'),
      'recoveryRequired', receipt.credential_recovery_required,
      'effects', (SELECT coalesce(jsonb_agg(jsonb_build_array(entry->>'kind', entry->>'id')
        ORDER BY entry->>'kind', entry->>'id'), '[]'::jsonb)
        FROM jsonb_array_elements(receipt.feed_entries) entry)
    ) FROM uts.subject_operations receipt WHERE operation_id = :'operation'), 'null'::jsonb);`,
        {
          operation: operation.operation_id,
        }
      )
    )
  ).toEqual({
    operation:
      operation.kind === 'credential-removal'
        ? 'credential_removal_sync'
        : operation.kind.replaceAll('-', '_'),
    target: user.id,
    version: Number(operation.source_version),
    credential: credentialRef,
    recoveryRequired: false,
    effects,
  });
}

async function postAppleConsentRevoked(sub: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = 'synthetic-apple-notification';
  const payload = await new SignJWT({
    events: JSON.stringify({ type: 'consent-revoked', sub, event_time: Date.now() }),
  })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setIssuer('https://appleid.apple.com')
    .setAudience(APPLE_CLIENT_ID)
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(privateKey);
  const keySet = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    expect(url).toBe('https://appleid.apple.com/auth/keys');
    return Response.json(
      { keys: [{ ...publicKey.export({ format: 'jwk' }), kid }] },
      { headers: { Date: new Date().toUTCString() } }
    );
  });
  try {
    const body = new URLSearchParams({ payload });
    const response = await appleNotification(
      new NextRequest('http://127.0.0.1/api/auth/apple-notifications', {
        method: 'POST',
        body,
      })
    );
    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(keySet).toHaveBeenCalledTimes(1);
  } finally {
    keySet.mockRestore();
  }
}

proof('signed Web authority mailbox retries', () => {
  const browserSessions = process.env.UTS_BROWSER_SESSIONS;
  afterEach(async () => {
    if (browserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = browserSessions;
    for (const id of fixtureIds.splice(0)) {
      await db.delete(outbox).where(eq(outbox.subject, id));
      await db.delete(versions).where(eq(versions.subject, id));
    }
  });

  it.each(['before', 'after'] as const)(
    'dispatches the corrected SCIM move committed %s settlement',
    async timing => {
      const { user, conflicting, correction, move, queued, receiver } = await fixture();
      await move(conflicting);
      await settleScimSessionEndPredecessor(queued);
      const [first] = await queued();
      if (!first) throw new Error('missing first move');
      expect(
        await drain(async row => {
          const result = await send(row);
          if (timing === 'before') await move(correction);
          return result;
        })
      ).toMatchObject(timing === 'before' ? { done: 1 } : { retry: 1 });
      expect(receiver(mailbox)).toBe(user.google_user_email);
      if (timing === 'after') {
        await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, user.id));
        expect((await queued())[0]).toMatchObject({ operation_id: first.operation_id });
        await move(correction);
        await settleScimSessionEndPredecessor(queued);
        expect((await queued())[0]).toMatchObject({
          kind: 'email',
          body: { primary_email: correction },
        });
      }
      if (timing === 'before') {
        const [predecessor] = await queued();
        expect(predecessor).toMatchObject({
          kind: 'end-browser-sessions',
          body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
        });
        await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
      }
      await expect(drain()).resolves.toMatchObject({ done: 1 });
      expect(receiver(mailbox)).toBe(correction);
      expect(await queued()).toEqual([]);
    }
  );

  it.each(['account_recovery', 'account_reset', 'credential-removal'] as const)(
    'dispatches %s without dropping or redelivering the retrying mailbox',
    async effect => {
      const { user, conflicting, move, queued, due, receiver } = await fixture({
        github: effect === 'credential-removal',
      });
      receiver(`INSERT INTO uts.browser_sessions
        (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
        VALUES (:'subject', sha256(convert_to(gen_random_uuid()::text, 'UTF8')), now(), '{sso}',
          now() + interval '1 hour', now() + interval '1 day');`);
      await move(conflicting);
      await settleScimSessionEndPredecessor(queued);
      await expect(drain()).resolves.toMatchObject({ retry: 1 });
      const [first] = await queued();
      if (!first) throw new Error('missing retrying mailbox');
      if (effect === 'account_recovery') {
        expect(await resetAccountToMagicLink(user.id)).not.toBeNull();
      } else if (effect === 'credential-removal') {
        expect(await unlinkAuthProviderFromUser(user.id, 'github')).toMatchObject({
          success: true,
        });
      } else {
        await withWebAuthorityWriter(tx =>
          enqueueUserAuthority(tx, user.id, {
            kind: 'revoke',
            body: { actor, reason: 'account_reset' },
          })
        );
      }
      const [, securityEffect, ...rest] = await queued();
      if (!securityEffect) throw new Error('missing security effect');
      if (effect === 'account_recovery') {
        expect(securityEffect).toMatchObject({
          kind: 'credential-reset',
          body: { actor: 'system:account-recovery', primary_email: conflicting },
        });
        expect(rest).toEqual([]);
      }
      await due(first.operation_id);
      const result = await drain(row => {
        expect(row.operation_id).toBe(securityEffect.operation_id);
        return send(row);
      });
      if (effect === 'account_recovery') {
        // The stuck move left UTS on the old primary while another account holds the new one,
        // so UTS cannot leave a usable mailbox method: the reset quarantines the account.
        expect(result).toMatchObject({ enabled: true, claimed: 1, done: 0, dead: 1, expired: 0 });
        expect(receiver(mailbox)).toBe(user.google_user_email);
        expect(
          JSON.parse(
            receiver(`SELECT json_build_object('status', status,
              'recovery', credential_recovery_required,
              'methods', (SELECT count(*) FROM uts.sign_in_methods WHERE account_id = :'subject'),
              'passkeys', (SELECT count(*) FROM uts.passkey_credentials WHERE account_id = :'subject'),
              'live', (SELECT count(*) FROM uts.browser_sessions
                WHERE account_id = :'subject' AND status = 'active'))
              FROM uts.accounts WHERE id = :'subject';`)
          )
        ).toEqual({ status: 'blocked', recovery: true, methods: 0, passkeys: 0, live: 0 });
        expect(await queued()).toEqual([
          expect.objectContaining({ operation_id: first.operation_id, attempts: 1 }),
          expect.objectContaining({
            operation_id: securityEffect.operation_id,
            dead_reason: 'credential_recovery_required',
          }),
        ]);
        return;
      }
      expect(result).toMatchObject({ enabled: true, claimed: 1, dead: 0, expired: 0 });
      expect(receiver(mailbox)).toBe(user.google_user_email);
      const remaining = await queued();
      expect(remaining[0]).toMatchObject({ operation_id: first.operation_id, attempts: 1 });
      if (effect === 'credential-removal') {
        expect(
          receiver(
            `SELECT count(*) FROM uts.sign_in_methods WHERE account_id = :'subject' AND provider = 'github';`
          )
        ).toBe('0');
        expect(
          receiver(`SELECT count(*) FROM uts.credential_removal_fences WHERE subject = :'subject';`)
        ).toBe('1');
      } else {
        expect(
          receiver(`SELECT revoke_reason FROM uts.browser_sessions WHERE account_id = :'subject';`)
        ).toBe(effect);
      }
      // A cold receiver feed can return 503 after committing the negative effect. The exact
      // operation stays queued in that case; the database assertions above still require a write.
      if ('retry' in result && result.retry === 1) {
        expect(remaining).toContainEqual(
          expect.objectContaining({
            operation_id: securityEffect.operation_id,
            attempts: 1,
            dead_reason: null,
          })
        );
      } else {
        expect(result).toMatchObject({ done: 1 });
        expect(remaining).not.toContainEqual(
          expect.objectContaining({ operation_id: securityEffect.operation_id })
        );
      }
    }
  );

  it.each(['before', 'after', 'expired'] as const)(
    'retains ambiguous custody (%s)',
    async timing => {
      const { user, conflicting, correction, holder, move, queued, due, receiver } =
        await fixture();
      await move(conflicting);
      await settleScimSessionEndPredecessor(queued);
      const [first] = await queued();
      if (!first) throw new Error('missing first move');
      const received = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const dispatch = drain(async row => {
        const receipt = await send(row);
        expect(receipt.state).toBe('retry');
        if (timing !== 'expired') return { state: 'retry' };
        received.resolve();
        await release.promise;
        return receipt;
      });
      try {
        if (timing === 'expired') await Promise.race([dispatch, received.promise]);
        else await dispatch;
        if (timing !== 'before') await move(correction);
        await due(first.operation_id);
        await expect(
          drain(async row => {
            expect(row).toMatchObject({
              operation_id: first.operation_id,
              source_version: first.source_version,
              body: first.body,
            });
            expect(row.body).not.toHaveProperty('mailbox_replay_only');
            return send(row);
          })
        ).resolves.toMatchObject({ retry: 1 });
        if (timing === 'before') await move(correction);
      } finally {
        release.resolve();
        await dispatch;
      }
      if (timing === 'expired') expect(await dispatch).toMatchObject({ expired: 1 });
      expect(await queued()).toMatchObject([
        { operation_id: first.operation_id, body: { mailbox_replay_only: true }, attempts: 2 },
        {
          kind: 'end-browser-sessions',
          body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
        },
        { kind: 'email', body: { primary_email: correction }, attempts: 0 },
      ]);
      expect(receiver(mailbox)).toBe(user.google_user_email);
      await expect(
        send({
          subject: holder,
          operation_id: randomUUID(),
          source_version: 2,
          attempts: 1,
          kind: 'revoke',
          body: { actor, reason: 'account_deleted' },
        })
      ).resolves.toEqual({ state: 'done' });
      await due(first.operation_id);
      await expect(drain()).resolves.toMatchObject({ done: 1 });
      expect(receiver(mailbox)).toBe(conflicting);
      await expect(drain()).resolves.toMatchObject({ done: 1 });
      expect(receiver(mailbox)).toBe(conflicting);
      await expect(drain()).resolves.toMatchObject({ done: 1 });
      expect(receiver(mailbox)).toBe(correction);
    }
  );

  it('rejects a mismatched conflict and replays an applied move exactly after response loss', async () => {
    const { conflicting, correction, move, queued, due, receiver } = await fixture({
      collision: false,
    });
    await move(conflicting);
    await settleScimSessionEndPredecessor(queued);
    const [first] = await queued();
    if (!first) throw new Error('missing first move');
    const realFetch = globalThis.fetch;
    const intercept = jest.spyOn(globalThis, 'fetch').mockImplementationOnce(async (...args) => {
      const response = await realFetch(...args);
      expect(response.status).toBe(200);
      await response.body?.cancel();
      return Response.json(
        { outcome: 'retry_later', error: 'email_taken', operation_id: randomUUID() },
        { status: 409 }
      );
    });
    try {
      await expect(drain()).resolves.toMatchObject({ retry: 1 });
    } finally {
      intercept.mockRestore();
    }
    await move(correction);
    expect(await queued()).toMatchObject([
      { operation_id: first.operation_id },
      {
        kind: 'end-browser-sessions',
        body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
      },
      { kind: 'email', body: { primary_email: correction } },
    ]);
    expect(receiver(mailbox)).toBe(conflicting);
    await due(first.operation_id);
    await expect(
      drain(async row => {
        expect(row).toMatchObject({
          operation_id: first.operation_id,
          source_version: first.source_version,
          body: first.body,
        });
        return send(row);
      })
    ).resolves.toMatchObject({ done: 1 });
    expect(receiver(mailbox)).toBe(conflicting);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    expect(receiver(mailbox)).toBe(conflicting);
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    expect(receiver(mailbox)).toBe(correction);
  });

  it('reserves the mailbox retry while a security lease is held and sends security effects in order', async () => {
    const { user, conflicting, move, queued, due } = await fixture();
    await move(conflicting);
    await settleScimSessionEndPredecessor(queued);
    await expect(drain()).resolves.toMatchObject({ retry: 1 });
    const [first] = await queued();
    if (!first) throw new Error('missing retrying mailbox');
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'revoke', body: { actor, reason: 'account_reset' } },
        { kind: 'revoke', body: { actor, reason: 'account_recovery' } }
      )
    );
    await due(first.operation_id);
    const claimed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const active = drain(async row => {
      expect(row.body).toMatchObject({ reason: 'account_reset' });
      claimed.resolve();
      await release.promise;
      return send(row);
    });
    try {
      await Promise.race([active, claimed.promise]);
      await expect(drain()).resolves.toMatchObject({ claimed: 0 });
    } finally {
      release.resolve();
      await active;
    }
    await expect(active).resolves.toMatchObject({ done: 1 });
    await expect(
      drain(async row => {
        expect(row.body).toMatchObject({ reason: 'account_recovery' });
        return send(row);
      })
    ).resolves.toMatchObject({ done: 1 });
    await expect(drain()).resolves.toMatchObject({ retry: 1 });
  });

  it('does not bypass a queued unblock, or reorder security effects behind it', async () => {
    const { user, conflicting, correction, move, queued } = await fixture();
    await move(conflicting);
    await settleScimSessionEndPredecessor(queued);
    await expect(drain()).resolves.toMatchObject({ retry: 1 });
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } },
        { kind: 'end-browser-sessions', body: { actor, reason: 'staff_signout' } }
      )
    );
    await expect(drain()).resolves.toMatchObject({ claimed: 0 });
    await move(correction);
    for (const [kind, expectedBody] of [
      ['unblock', { reason: 'access_unblock' }],
      ['end-browser-sessions', { reason: 'staff_signout' }],
      ['end-browser-sessions', { reason: 'scim_mailbox_move' }],
      ['email', { primary_email: correction }],
    ] as const) {
      await expect(
        drain(async row => {
          expect(row).toMatchObject({ kind, body: expectedBody });
          return send(row);
        })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
    }
  });

  it('dispatches the signed Apple revocation batch in order while leaving the mailbox queued', async () => {
    const f = await fixture();
    const { user, queued, receiver } = f;
    const sub = randomUUID();
    const credentialRef = createHash('sha256').update(`identity:apple:${sub}`).digest('hex');
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'apple',
      provider_account_id: sub,
      email: user.google_user_email,
      avatar_url: '',
    });
    receiver(
      `INSERT INTO uts.sign_in_methods
      (account_id, provider, provider_subject, verified_email, legacy_credential_ref)
      SELECT id, 'apple', :'apple', primary_email, decode(:'credential_ref', 'hex')
      FROM uts.accounts WHERE id = :'subject';`,
      { apple: sub, credential_ref: credentialRef }
    );
    const [webDevice] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning();
    const refreshHash = randomUUID();
    await db.insert(device_refresh_tokens).values({
      device_session_id: webDevice.id,
      token_hash: refreshHash,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const first = await retryingMailbox(f);
    const { browser, mobile, pat } = receiverCredentials(receiver);
    const active = {
      browser: 'active',
      mobile: 'active',
      pat: 'active',
      revoked: false,
      status: 'active',
      providers: ['apple', 'google'],
    };
    expect(receiverState(receiver)).toEqual(active);

    await postAppleConsentRevoked(sub);
    expect(
      await db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.provider_account_id, sub),
      })
    ).toBeUndefined();
    expect(
      await db.query.device_sessions.findFirst({ where: eq(device_sessions.id, webDevice.id) })
    ).toMatchObject({ revoked_reason: 'apple_provider_revoked' });
    expect(
      await db.query.device_refresh_tokens.findFirst({
        where: eq(device_refresh_tokens.token_hash, refreshHash),
      })
    ).toBeUndefined();
    const [, endBrowser, endDevice, unlink] = await queued();
    if (!endBrowser || !endDevice || !unlink) throw new Error('missing Apple operations');
    const appleActor = 'system:apple-notification';
    expect(await queued()).toMatchObject([
      first,
      {
        kind: 'end-browser-sessions',
        body: { actor: appleActor, reason: 'apple_consent_revoked' },
      },
      { kind: 'end-device-sessions', body: { actor: appleActor, reason: 'apple_consent_revoked' } },
      {
        kind: 'credential-removal',
        body: {
          actor: appleActor,
          credential: { kind: 'identity', provider: 'apple', provider_subject: sub },
          assurance: { kind: 'not_attested' },
        },
      },
    ]);

    await deliverAndReadReceipt(f, endBrowser, [['session', browser]]);
    expect(receiverState(receiver)).toEqual({ ...active, browser: 'apple_consent_revoked' });
    expect(await queued()).toEqual([first, endDevice, unlink]);
    await deliverAndReadReceipt(f, endDevice, [['grant', mobile]]);
    expect(receiverState(receiver)).toEqual({
      ...active,
      browser: 'apple_consent_revoked',
      mobile: 'apple_consent_revoked',
    });
    expect(await queued()).toEqual([first, unlink]);
    await deliverAndReadReceipt(
      f,
      unlink,
      [
        ['pat', pat],
        ['subject', user.id],
      ],
      credentialRef
    );
    expect(receiverState(receiver)).toEqual({
      ...active,
      browser: 'apple_consent_revoked',
      mobile: 'apple_consent_revoked',
      pat: 'credential_change',
      revoked: true,
      providers: ['google'],
    });
    expect(
      receiver(`SELECT encode(target_ref, 'hex'), encode(effective_ref, 'hex'), source_version
      FROM uts.credential_removal_fences WHERE subject = :'subject';`)
    ).toBe(`${credentialRef}|${credentialRef}|${unlink.source_version}`);
    expect(await queued()).toEqual([first]);
    expect(receiver(mailbox)).toBe(user.google_user_email);
  });

  it.each([
    [
      'signOutBrowserSessions',
      'end-browser-sessions',
      'staff_signout',
      'web_session_pepper',
      'session',
    ],
    ['resetAPIKey', 'revoke-api-credentials', 'staff_api_reset', 'api_token_pepper', 'pat'],
  ] as const)(
    'dispatches staff %s without changing other credentials or the queued mailbox',
    async (action, kind, reason, pepper, feedKind) => {
      const f = await fixture();
      const { user, queued, receiver } = f;
      const first = await retryingMailbox(f);
      const { browser, pat } = receiverCredentials(receiver);
      const active = {
        browser: 'active',
        mobile: 'active',
        pat: 'active',
        revoked: false,
        status: 'active',
        providers: ['google'],
      };
      expect(receiverState(receiver)).toEqual(active);

      const admin = await insertTestUser({ is_admin: true });
      const caller = await createSessionCallerForUser(admin.id);
      await expect(caller.admin.users[action]({ userId: user.id })).resolves.toEqual({
        success: true,
      });
      const [web] = await db
        .select({
          rotated: sql<boolean>`
      ${kilocode_users[pepper]} IS DISTINCT FROM ${user[pepper]}
    `,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(web?.rotated).toBe(true);
      const [, operation] = await queued();
      if (!operation) throw new Error('missing staff operation');
      expect(operation).toMatchObject({ kind, body: { actor: `admin:${admin.id}`, reason } });

      await deliverAndReadReceipt(f, operation, [
        [feedKind, feedKind === 'session' ? browser : pat],
      ]);
      expect(receiverState(receiver)).toEqual({
        ...active,
        [feedKind === 'session' ? 'browser' : 'pat']: reason,
      });
      expect(await queued()).toEqual([first]);
      expect(receiver(mailbox)).toBe(user.google_user_email);
    }
  );

  it('keeps a queued unblock ahead of an explicit session revocation', async () => {
    const f = await fixture();
    const { user, correction, move, queued, receiver } = f;
    const first = await retryingMailbox(f);
    const { browser } = receiverCredentials(receiver);
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } },
        { kind: 'end-browser-sessions', body: { actor, reason: 'staff_signout' } }
      )
    );
    const [, addition, signout] = await queued();
    if (!addition || !signout) throw new Error('missing ordered effects');
    await expect(drain()).resolves.toMatchObject({ claimed: 0 });
    expect(await queued()).toEqual([first, addition, signout]);
    expect(receiverState(receiver)).toMatchObject({ browser: 'active' });

    await move(correction);
    await expect(
      drain(row => {
        expect(row.operation_id).toBe(addition.operation_id);
        return send(row);
      })
    ).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(receiverState(receiver)).toMatchObject({ browser: 'active' });
    await deliverAndReadReceipt(f, signout, [['session', browser]]);
    expect(receiverState(receiver)).toMatchObject({ browser: 'staff_signout' });
    expect(await queued()).toMatchObject([
      {
        kind: 'end-browser-sessions',
        body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
      },
      { kind: 'email', body: { primary_email: correction } },
    ]);
    await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(receiver(mailbox)).toBe(user.google_user_email);
    await expect(drain()).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(receiver(mailbox)).toBe(correction);
    expect(await queued()).toEqual([]);
  });
});
