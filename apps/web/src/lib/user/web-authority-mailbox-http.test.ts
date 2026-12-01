import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { importPKCS8, SignJWT } from 'jose';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  kilocode_users,
  organizations,
  user_auth_provider,
  uts_web_authority_outbox as outbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUserAndGoogleAuth } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { upsertDirectoryUser } from '@/lib/scim/directory-sync';
import { resetAccountToMagicLink } from './account-recovery';
import { linkAuthProviderToUser, unlinkAuthProviderFromUser } from './index';

const keyPath = process.env.UTS_WEB_AUTHORITY_LOCAL_SIGNING_KEY;
const proof = keyPath ? describe : describe.skip;
const issuer = 'http://127.0.0.1:8800';
const actor = 'system:proof';
const mint = async (scope: string) => {
  if (!keyPath) throw new Error('missing loopback signing fixture');
  const key = await importPKCS8(readFileSync(keyPath, 'utf8'), 'EdDSA');
  return new SignJWT({ client_id: 'web', req: 'web', scope, env: 'staging' })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'mailbox-local' })
    .setIssuer(STS_ISSUERS.staging)
    .setAudience('uts')
    .setSubject('service:web')
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(key);
};
const send = createWebAuthoritySender({ issuer, mint });
const drain = (deliver = send) => drainWebAuthority({ send: deliver, lookupSso: async () => null });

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
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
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
    .set({ directory_id: directoryId, sso_domain: domain })
    .where(eq(organizations.id, org.id));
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
  const receiver = (query: string) =>
    execFileSync(
      'psql',
      [
        '-XAt',
        '-v',
        'ON_ERROR_STOP=1',
        '-v',
        `subject=${user.id}`,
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

proof('signed Web authority mailbox retries', () => {
  const flags = ['UTS_WEB_AUTHORITY_OUTBOX', 'UTS_WEB_AUTHORITY_SCRUB'] as const;
  const originals = flags.map(flag => process.env[flag]);
  afterEach(async () => {
    flags.forEach((flag, i) => {
      const original = originals[i];
      if (original === undefined) delete process.env[flag];
      else process.env[flag] = original;
    });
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
        await db.transaction(tx => advanceUserAuthorityVersion(tx, user.id));
        expect((await queued())[0]).toMatchObject({ operation_id: first.operation_id });
        await move(correction);
        expect((await queued())[0]).toMatchObject({
          kind: 'email',
          body: { primary_email: correction },
        });
      }
      await expect(drain()).resolves.toMatchObject({ done: 1 });
      expect(receiver(mailbox)).toBe(correction);
      expect(await queued()).toEqual([]);
    }
  );

  it.each(['account_recovery', 'account_reset', 'credential-removal', 'membership'] as const)(
    'dispatches %s without dropping or redelivering the retrying mailbox',
    async effect => {
      const { user, conflicting, move, queued, due, receiver } = await fixture({
        github: effect === 'credential-removal',
      });
      const org = randomUUID();
      if (effect === 'membership') {
        await db.transaction(tx =>
          enqueueUserAuthority(tx, user.id, {
            kind: 'membership',
            body: { actor, app_organization_id: org, role: 'member' },
          })
        );
        await expect(drain()).resolves.toMatchObject({ done: 1 });
      }
      receiver(`INSERT INTO uts.browser_sessions
        (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
        VALUES (:'subject', sha256(convert_to(gen_random_uuid()::text, 'UTF8')), now(), '{sso}',
          now() + interval '1 hour', now() + interval '1 day');`);
      await move(conflicting);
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
        await db.transaction(tx =>
          enqueueUserAuthority(
            tx,
            user.id,
            effect === 'membership'
              ? { kind: 'membership', body: { actor, app_organization_id: org, role: null } }
              : { kind: 'revoke', body: { actor, reason: 'account_reset' } }
          )
        );
      }
      const [, securityEffect] = await queued();
      if (!securityEffect) throw new Error('missing security effect');
      await due(first.operation_id);
      const result = await drain(row => {
        expect(row.operation_id).toBe(securityEffect.operation_id);
        return send(row);
      });
      expect(result).toMatchObject({ enabled: true, claimed: 1, dead: 0, expired: 0 });
      expect(receiver(mailbox)).toBe(user.google_user_email);
      const remaining = await queued();
      expect(remaining[0]).toMatchObject({ operation_id: first.operation_id, attempts: 1 });
      if (effect === 'membership') {
        expect(
          receiver(`SELECT status FROM uts.org_memberships WHERE account_id = :'subject';`)
        ).toBe('removed');
      } else if (effect === 'credential-removal') {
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
      expect(receiver(mailbox)).toBe(correction);
    }
  );

  it('rejects a mismatched conflict and replays an applied move exactly after response loss', async () => {
    const { conflicting, correction, move, queued, due, receiver } = await fixture({
      collision: false,
    });
    await move(conflicting);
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
    expect(await queued()).toHaveLength(2);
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
    await expect(drain()).resolves.toMatchObject({ done: 1 });
    expect(receiver(mailbox)).toBe(correction);
  });

  it('reserves the mailbox retry while a security lease is held and sends security effects in order', async () => {
    const { user, conflicting, move, queued, due } = await fixture();
    await move(conflicting);
    await expect(drain()).resolves.toMatchObject({ retry: 1 });
    const [first] = await queued();
    if (!first) throw new Error('missing retrying mailbox');
    await db.transaction(tx =>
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

  it('does not bypass an add or unblock, or reorder security effects behind them', async () => {
    const { user, conflicting, correction, move } = await fixture();
    await move(conflicting);
    await expect(drain()).resolves.toMatchObject({ retry: 1 });
    const app_organization_id = randomUUID();
    await db.transaction(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'membership', body: { actor, app_organization_id, role: 'member' } },
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } },
        { kind: 'membership', body: { actor, app_organization_id, role: null } }
      )
    );
    await expect(drain()).resolves.toMatchObject({ claimed: 0 });
    await move(correction);
    for (const [kind, expectedBody] of [
      ['membership', { role: 'member' }],
      ['unblock', { reason: 'access_unblock' }],
      ['membership', { role: null }],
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
});
