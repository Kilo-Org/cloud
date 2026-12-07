import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { sign, createPrivateKey, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { STS_ISSUERS, STS_UTS_ACCOUNTS_IMPORT } from '@kilocode/sts-contracts';
import { AUTHORITY_HOLD_MAX_EFFECTS, type AuthorityHoldPrepare } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { createUtsAuthorityHeartbeat } from '@kilocode/web-shared/lib/uts-bff/account-import-readiness';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organizations,
  organization_memberships,
  passkey_credentials,
  user_auth_provider,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import * as sharedDrizzle from '@kilocode/web-shared/lib/drizzle';
import { lockAndFindConflictingPrimaryMailbox } from '@kilocode/web-shared/lib/mailbox-claim';
import { insertTestUserAndGoogleAuth } from '@kilocode/web-shared/tests/helpers/user.helper';
import { loadUtsAccountSnapshot } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  renewWebAuthorityReadiness,
  withWebAuthorityReadiness,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import {
  createWebAuthorityHoldTransport,
  drainWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import type * as WebAuthorityHoldModule from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import type * as StripeClient from '@kilocode/web-shared/lib/stripe-client';
import type * as BouncerClient from '@kilocode/web-shared/lib/bouncer/client';
import type { blockUser as BlockUser } from './block';
import type {
  createOrUpdateUser as Signup,
  CreateOrUpdateUserResult,
  unlinkAuthProviderFromUser as Unlink,
  softDeleteUser as SoftDelete,
} from './index';
import type { removeHeldPasskey as RemoveHeldPasskey } from '@/lib/auth/passkey';
import type {
  revokeAllDirectoryMemberships as RevokeAllDirectoryMemberships,
  upsertDirectoryUser as UpsertDirectoryUser,
} from '@/lib/scim/directory-sync';
import type { addUserToOrganization as AddUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';

const { db } = sharedDrizzle;

let blockUser: typeof BlockUser;
let createOrUpdateUser: typeof Signup;
let unlinkAuthProviderFromUser: typeof Unlink;
let softDeleteUser: typeof SoftDelete;
let removeHeldPasskey: typeof RemoveHeldPasskey;
let upsertDirectoryUser: typeof UpsertDirectoryUser;
let revokeAllDirectoryMemberships: typeof RevokeAllDirectoryMemberships;
let addUserToOrganization: typeof AddUserToOrganization;
let afterPrepare: (() => Promise<void>) | undefined;
let overrideChunk: WebAuthorityHoldModule.WebAuthorityHoldTransport['prepareChunk'] | undefined;

const proof = process.env.UTS_WEB_AUTHORITY_LOCAL_HOLD_RECEIVER === 'on' ? describe : describe.skip;
const issuer = 'http://127.0.0.1:8806';
const usesDevBearer = process.env.UTS_WEB_HOLD_LOCAL_DEV_STS === 'on';
let signingKey: KeyObject;
async function fixtureToken(scope: string) {
  if (usesDevBearer) return `uts-dev-sts:web:${scope}`;
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwt = `${encode({ alg: 'EdDSA', typ: 'at+jwt', kid: 'web-hold-proof' })}.${encode({
    client_id: 'web',
    req: 'web',
    scope,
    env: 'staging',
    iss: STS_ISSUERS.staging,
    aud: 'uts',
    sub: 'service:web',
    jti: randomUUID(),
    iat: now,
    exp: now + 300,
  })}`;
  return `${jwt}.${sign(null, Buffer.from(jwt), signingKey).toString('base64url')}`;
}
const transport = createWebAuthorityHoldTransport({ issuer, mint: fixtureToken });
const sendHeartbeat = createUtsAuthorityHeartbeat(issuer, ({ scope }) => fixtureToken(scope));
async function heartbeat(signal: AbortSignal) {
  const { rows } = await db.execute<{ generation: string }>(
    sql`SELECT txid_current()::text AS generation`
  );
  return (
    (await sendHeartbeat(signal, {
      accept_by: Date.now() + 14_750,
      generation: Number(rows[0].generation),
    })) === 'accepted'
  );
}

function expireHeartbeat() {
  const admin = new URL(process.env.UTS_WEB_HOLD_LOCAL_ADMIN_URL ?? '');
  if (admin.hostname !== '127.0.0.1' || admin.port !== '55436' || admin.pathname !== '/uts') {
    throw new Error('Authority proof accepts only its isolated local UTS database');
  }
  execFileSync(
    'psql',
    [
      '--dbname',
      admin.href,
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      "SET ROLE uts_owner; UPDATE uts.web_authority_readiness SET fresh_until = '-infinity' WHERE environment = 'development'",
    ],
    { stdio: 'ignore' }
  );
}
const previous = {
  capture: process.env.UTS_WEB_AUTHORITY_OUTBOX,
  scrub: process.env.UTS_WEB_AUTHORITY_SCRUB,
  hold: process.env.UTS_WEB_AUTHORITY_HOLD,
};
let fixture: string | undefined;

async function setup(addGithub?: string, passkeys: string[] = []) {
  process.env.UTS_WEB_AUTHORITY_OUTBOX = 'on';
  process.env.UTS_WEB_AUTHORITY_SCRUB = 'on';
  expect(await heartbeat(AbortSignal.timeout(5000))).toBe(true);
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  const user = await insertTestUserAndGoogleAuth({
    google_user_email: `${randomUUID()}@gmail.com`,
  });
  fixture = user.id;
  if (addGithub)
    await db.insert(user_auth_provider).values({
      kilo_user_id: user.id,
      provider: 'github',
      provider_account_id: addGithub,
      email: user.google_user_email,
      avatar_url: '',
    });
  if (passkeys.length > 0)
    await db.insert(passkey_credentials).values(
      passkeys.map(credential_id => ({
        kilo_user_id: user.id,
        credential_id,
        public_key: randomBytes(64).toString('base64url'),
        sign_count: 0,
        device_type: 'multiDevice',
        backed_up: true,
      }))
    );
  const source = await loadUtsAccountSnapshot(user.id);
  if (source.outcome !== 'snapshot') throw new Error('Owned fixture was not importable');
  const imported = await fetch(new URL('/internal/accounts/import', issuer), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await fixtureToken(STS_UTS_ACCOUNTS_IMPORT.scope)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(source.snapshot),
    signal: AbortSignal.timeout(4000),
  });
  expect(imported.status).toBe(200);
  await expect(imported.json()).resolves.toMatchObject({
    outcome: 'imported',
    account_id: user.id,
  });
  await db.insert(uts_web_authority_versions).values({
    stream: 'user',
    subject: user.id,
    source_version: source.snapshot.source_version,
    hold_required: true,
  });
  return user.id;
}

async function committedIntent(subject: string) {
  const [row] = await db
    .select()
    .from(uts_web_authority_intents)
    .where(eq(uts_web_authority_intents.subject, subject));
  if (row?.phase !== 'committed' || !row.batch_digest)
    throw new Error('Web did not commit its exact prepared intent');
  const ref = { subject, intent_id: row.intent_id, batch_digest: row.batch_digest };
  await expect(transport.command('status', ref)).resolves.toMatchObject({
    outcome: 'prepared',
    applied_count: 0,
  });
  return {
    ref,
    request: z.object({ effects: z.array(z.unknown()) }).parse(row.request.prepare ?? row.request),
  };
}

async function converge(subject: string) {
  let outcome = await drainWebAuthorityHold(transport);
  for (let attempt = 0; (outcome === 'failed' || outcome === 'pending') && attempt < 5; attempt++) {
    if (outcome === 'failed') {
      await sleep(1000);
      await db
        .update(uts_web_authority_intents)
        .set({ due_at: sql`now()` })
        .where(eq(uts_web_authority_intents.subject, subject));
    }
    outcome = await drainWebAuthorityHold(transport);
  }
  expect(outcome).toBe('committed');
}

async function proveRefusals(
  subject: string,
  mutate: () => Promise<unknown>,
  readState: () => Promise<unknown>
) {
  const state = await readState();
  const [version] = await db
    .select()
    .from(uts_web_authority_versions)
    .where(eq(uts_web_authority_versions.subject, subject));
  if (!version) throw new Error('missing subject enrollment');
  const intent_id = randomUUID();
  const other = await transport.command('prepare', {
    intent_id,
    subject,
    predecessor_version: version.source_version,
    mutation_digest: 'b'.repeat(64),
    effects: [
      {
        kind: 'revoke',
        body: {
          operation_id: randomUUID(),
          subject,
          source_version: version.source_version + 1,
          actor: 'system:competing-fixture',
          reason: 'access_block',
        },
      },
    ],
  });
  if (other?.outcome !== 'prepared') throw new Error('missing competing receiver hold');
  await expect(mutate()).rejects.toThrow('Try again shortly');
  expect(await readState()).toEqual(state);
  await expect(
    transport.command('abort', { intent_id, subject, batch_digest: other.batch_digest })
  ).resolves.toMatchObject({ outcome: 'aborted' });
  await db
    .update(uts_web_authority_intents)
    .set({ due_at: sql`clock_timestamp()` })
    .where(eq(uts_web_authority_intents.subject, subject));
  await expect(drainWebAuthorityHold(transport)).resolves.toBe('aborted');
  expireHeartbeat();
  await expect(mutate()).rejects.toThrow('Try again shortly');
  expect(await readState()).toEqual(state);
  expect(await heartbeat(AbortSignal.timeout(5000))).toBe(true);
}

proof('Web hold source adapters with a real UTS receiver', () => {
  beforeAll(() => {
    if (!usesDevBearer) {
      const keyPath = process.env.UTS_WEB_HOLD_LOCAL_PRIVATE_KEY;
      if (!keyPath) throw new Error('The signed HTTP proof requires an ephemeral fixture key');
      signingKey = createPrivateKey(readFileSync(keyPath));
    }
    jest.isolateModules(() => {
      jest.doMock('@kilocode/web-shared/lib/drizzle', () => sharedDrizzle);
      jest.doMock('@kilocode/web-shared/lib/bouncer/client', () => ({
        ...jest.requireActual<typeof BouncerClient>('@kilocode/web-shared/lib/bouncer/client'),
        signupDecide: async () => ({ enforced: false, flags: [] }),
      }));
      jest.doMock('@kilocode/web-shared/lib/stripe-client', () => ({
        ...jest.requireActual<typeof StripeClient>('@kilocode/web-shared/lib/stripe-client'),
        createStripeCustomer: async () => ({ id: 'cus_mailbox_race_fixture' }),
        deleteStripeCustomer: async () => undefined,
      }));
      jest.doMock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => {
        const actual = jest.requireActual<typeof WebAuthorityHoldModule>(
          '@kilocode/web-shared/lib/uts-bff/web-authority-hold'
        );
        const run: typeof actual.runHeldWebAuthorityMutation = mutation =>
          actual.runHeldWebAuthorityMutation(mutation, {
            ...transport,
            async command(action, request) {
              const receipt = await transport.command(action, request);
              if (action === 'prepare' && receipt?.outcome === 'prepared') await afterPrepare?.();
              return receipt;
            },
            prepareChunk: request => (overrideChunk ?? transport.prepareChunk)(request),
          });
        return { ...actual, runHeldWebAuthorityMutation: run };
      });
      blockUser = jest.requireActual<{ blockUser: typeof BlockUser }>('./block').blockUser;
      createOrUpdateUser = jest.requireActual<{ createOrUpdateUser: typeof Signup }>(
        './index'
      ).createOrUpdateUser;
      unlinkAuthProviderFromUser = jest.requireActual<{
        unlinkAuthProviderFromUser: typeof Unlink;
      }>('./index').unlinkAuthProviderFromUser;
      softDeleteUser = jest.requireActual<{ softDeleteUser: typeof SoftDelete }>(
        './index'
      ).softDeleteUser;
      removeHeldPasskey = jest.requireActual<{ removeHeldPasskey: typeof RemoveHeldPasskey }>(
        '@/lib/auth/passkey'
      ).removeHeldPasskey;
      upsertDirectoryUser = jest.requireActual<{ upsertDirectoryUser: typeof UpsertDirectoryUser }>(
        '@/lib/scim/directory-sync'
      ).upsertDirectoryUser;
      revokeAllDirectoryMemberships = jest.requireActual<{
        revokeAllDirectoryMemberships: typeof RevokeAllDirectoryMemberships;
      }>('@/lib/scim/directory-sync').revokeAllDirectoryMemberships;
      addUserToOrganization = jest.requireActual<{
        addUserToOrganization: typeof AddUserToOrganization;
      }>('@kilocode/web-shared/lib/organizations/organizations').addUserToOrganization;
    });
  });

  it('renews only from a settled sender and never from quarantined or leased work', async () => {
    const subject = await setup();
    expireHeartbeat();
    const signal = AbortSignal.timeout(5000);
    const verifyScopes = async () => undefined;
    await expect(renewWebAuthorityReadiness(signal, verifyScopes, sendHeartbeat)).resolves.toBe(
      true
    );
    await expect(transport.ready()).resolves.toBe(true);

    const operation_id = randomUUID();
    await db.insert(uts_web_authority_outbox).values({
      operation_id,
      stream: 'user',
      subject,
      source_version: 1,
      kind: 'revoke',
      body: { actor: 'system:fixture', reason: 'access_block' },
      lease_id: randomUUID(),
      due_at: sql`clock_timestamp() + interval '30 seconds'`,
    });
    try {
      expireHeartbeat();
      await expect(renewWebAuthorityReadiness(signal, verifyScopes, sendHeartbeat)).resolves.toBe(
        false
      );
      await db
        .update(uts_web_authority_outbox)
        .set({ lease_id: null, dead_reason: 'credential_recovery_required' })
        .where(eq(uts_web_authority_outbox.operation_id, operation_id));
      await expect(renewWebAuthorityReadiness(signal, verifyScopes, sendHeartbeat)).resolves.toBe(
        false
      );
      await expect(transport.ready()).resolves.toBe(false);
    } finally {
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.operation_id, operation_id));
    }
  });
  afterEach(async () => {
    afterPrepare = undefined;
    overrideChunk = undefined;
    if (previous.capture === undefined) delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    else process.env.UTS_WEB_AUTHORITY_OUTBOX = previous.capture;
    if (previous.scrub === undefined) delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    else process.env.UTS_WEB_AUTHORITY_SCRUB = previous.scrub;
    if (previous.hold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
    else process.env.UTS_WEB_AUTHORITY_HOLD = previous.hold;
    if (fixture) {
      await db
        .delete(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, fixture));
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, fixture));
      fixture = undefined;
    }
  });

  it('refuses source blocking when the signed heartbeat is stale', async () => {
    const subject = await setup();
    expireHeartbeat();
    await expect(blockUser({ kiloUserId: subject, reason: 'fixture' })).rejects.toThrow(
      'Try again shortly'
    );
    const [user] = await db
      .select({ blockedAt: kilocode_users.blocked_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, subject));
    expect(user?.blockedAt).toBeNull();
    expect(await heartbeat(AbortSignal.timeout(5000))).toBe(true);
    await expect(blockUser({ kiloUserId: subject, reason: 'fixture' })).resolves.toBe(true);
    await converge(subject);
  }, 15_000);

  it('acknowledges and converges a real guarded hold with a poolful of waiting writers', async () => {
    const subject = await setup();
    const { pool } = sharedDrizzle;
    const max = pool.options.max;
    if (max === undefined || max < 2) throw new Error('Expected a bounded writer pool');
    const stopWriters = new AbortController();
    const writerWork = jest.fn(async () => undefined);
    let waiters: Promise<unknown> | undefined;
    let fenceId: string | undefined;
    const effects = [
      { kind: 'revoke', body: { actor: 'system:fixture', reason: 'access_block' } },
    ] as const;
    try {
      const hold = runHeldWebAuthorityMutation(
        {
          subject,
          async plan() {
            return { mutation: ['pool-contention-block', subject], effects };
          },
          async apply(tx) {
            await tx
              .update(kilocode_users)
              .set({ blocked_reason: 'fixture' })
              .where(eq(kilocode_users.id, subject));
            return { value: true, effects };
          },
        },
        {
          ...transport,
          async command(action, request) {
            if (action !== 'prepare') return transport.command(action, request);
            return (
              (await withWebAuthorityReadiness(
                AbortSignal.timeout(6000),
                deadline => transport.command(action, request, deadline),
                { stream: 'user', intentId: request.intent_id },
                async () => undefined,
                async (signal, pulse) => {
                  const { rows } = await db.execute<{ renewal_id: string }>(sql`
                    SELECT renewal_id FROM web_uts_authority.uts_web_authority_sender_fences
                    WHERE held_until = to_timestamp(${pulse.accept_by + 1_000} / 1000.0)
                  `);
                  fenceId = rows[0].renewal_id;
                  let acquisitions = 0;
                  const attempted = Promise.withResolvers<void>();
                  const observe = () => {
                    if (++acquisitions === max) attempted.resolve();
                  };
                  pool.on('acquire', observe);
                  try {
                    const settled = Promise.allSettled(
                      Array.from({ length: max }, () =>
                        withWebAuthorityWriter(writerWork, { signal: stopWriters.signal })
                      )
                    );
                    waiters = settled;
                    await Promise.race([
                      attempted.promise,
                      settled.then(() => {
                        throw new Error('Poolful of writers did not reach the active fence');
                      }),
                    ]);
                  } finally {
                    pool.off('acquire', observe);
                  }
                  return sendHeartbeat(signal, pulse);
                }
              )) ?? null
            );
          },
        }
      );
      await expect(hold).resolves.toBe(true);
      expect(writerWork).not.toHaveBeenCalled();
      const { ref } = await committedIntent(subject);
      await converge(subject);
      await expect(transport.command('status', ref)).resolves.toMatchObject({
        outcome: 'committed',
        applied_count: 1,
      });
    } finally {
      stopWriters.abort();
      await waiters;
      if (fenceId !== undefined) {
        await db.execute(sql`
          DELETE FROM web_uts_authority.uts_web_authority_sender_fences
          WHERE renewal_id = ${fenceId}::uuid
        `);
      }
    }
  }, 15_000);

  it('holds the direct access block before committing source and drains the exact effect', async () => {
    const subject = await setup();
    await proveRefusals(
      subject,
      () => blockUser({ kiloUserId: subject, reason: 'fixture' }),
      () =>
        db
          .select({ reason: kilocode_users.blocked_reason })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, subject))
    );
    await expect(blockUser({ kiloUserId: subject, reason: 'fixture' })).resolves.toBe(true);
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([{ kind: 'revoke', body: { reason: 'access_block' } }]);
    const [user] = await db
      .select({ reason: kilocode_users.blocked_reason })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, subject));
    expect(user?.reason).toBe('fixture');
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({
      outcome: 'committed',
      applied_count: 1,
    });
  }, 15_000);

  it('commits credential unlink only under the exact legacy-key hold', async () => {
    const legacySubject = randomUUID();
    const subject = await setup(legacySubject);
    await proveRefusals(
      subject,
      () => unlinkAuthProviderFromUser(subject, 'github'),
      () => db.select().from(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, subject))
    );
    await expect(unlinkAuthProviderFromUser(subject, 'github')).resolves.toMatchObject({
      success: true,
    });
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([
      {
        kind: 'credential-removal',
        body: {
          credential: { kind: 'identity', provider: 'github', provider_subject: legacySubject },
        },
      },
    ]);
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({
      outcome: 'committed',
      applied_count: 1,
    });
  }, 15_000);

  it('commits direct anonymization only after the terminal deletion hold exists', async () => {
    const subject = await setup();
    await proveRefusals(
      subject,
      () => softDeleteUser(subject),
      () =>
        db
          .select({ email: kilocode_users.google_user_email })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, subject))
    );
    await softDeleteUser(subject);
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([
      { kind: 'revoke', body: { reason: 'account_deleted' } },
    ]);
    await expect(loadUtsAccountSnapshot(subject)).resolves.toMatchObject({
      outcome: 'no_available_account',
    });
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({
      outcome: 'committed',
      applied_count: 1,
    });
  }, 15_000);

  it('holds precise passkey removal without attesting downgrade', async () => {
    const credentialId = randomBytes(32).toString('base64url');
    const subject = await setup(undefined, [credentialId, randomBytes(32).toString('base64url')]);
    await proveRefusals(
      subject,
      () => removeHeldPasskey({ userId: subject, credentialId, authorize: async () => true }),
      () =>
        db
          .select()
          .from(passkey_credentials)
          .where(eq(passkey_credentials.credential_id, credentialId))
    );
    await expect(
      removeHeldPasskey({ userId: subject, credentialId, authorize: async () => true })
    ).resolves.not.toBeNull();
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([
      {
        kind: 'credential-removal',
        body: {
          credential: { kind: 'passkey', credential_id: credentialId },
          assurance: { kind: 'not_attested' },
        },
      },
    ]);
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({
      outcome: 'committed',
      applied_count: 1,
    });
  }, 15_000);

  it('holds membership grants and commits only the matching role', async () => {
    const subject = await setup();
    const organization = randomUUID();
    await db.insert(organizations).values({ id: organization, name: 'held fixture' });
    const mutate = () => addUserToOrganization(organization, subject, 'member');
    await proveRefusals(subject, mutate, () =>
      db
        .select()
        .from(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, subject))
    );
    await expect(mutate()).resolves.toBe(true);
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([
      { kind: 'membership', body: { app_organization_id: organization, role: 'member' } },
    ]);
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({ outcome: 'committed' });
  }, 15_000);

  it('holds SCIM mailbox moves as exact unconfirmed authority', async () => {
    const subject = await setup();
    const domain = `${randomUUID()}.example.test`;
    const email = `new@${domain}`;
    const directoryId = `directory_${randomUUID()}`;
    const externalId = `directory_user_${randomUUID()}`;
    await db
      .insert(organizations)
      .values({ name: 'directory fixture', directory_id: directoryId, sso_domain: domain });
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject));
    const mutate = () =>
      upsertDirectoryUser(externalId, {
        directoryId,
        email,
        firstName: 'Test',
        lastName: 'Fixture',
      });
    await proveRefusals(subject, mutate, () =>
      db
        .select({ email: kilocode_users.google_user_email })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, subject))
    );
    await expect(mutate()).resolves.toEqual({ id: subject, created: false });
    const { ref, request } = await committedIntent(subject);
    expect(request.effects).toMatchObject([
      { kind: 'email', body: { primary_email: email, move: { kind: 'unconfirmed' } } },
    ]);
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({ outcome: 'committed' });
  }, 15_000);

  it('does not apply a mailbox move after the directory provider mapping changes', async () => {
    const subject = await setup();
    const root = randomUUID();
    const domain = `${root}.example.test`;
    const directoryId = `directory_${root}`;
    const externalId = `directory_user_${root}`;
    await db.insert(organizations).values({
      id: root,
      name: 'Directory root',
      directory_id: directoryId,
      sso_domain: domain,
      external_org_id: `org_${root}`,
    });
    const [user] = await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject))
      .returning({ email: kilocode_users.google_user_email });
    await expect(heartbeat(AbortSignal.timeout(5000))).resolves.toBe(true);
    afterPrepare = async () => {
      await db
        .update(organizations)
        .set({ external_org_id: `org_${randomUUID()}` })
        .where(eq(organizations.id, root));
    };
    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: `new@${domain}`,
        firstName: '',
        lastName: '',
      })
    ).rejects.toThrow('Try again shortly');
    const [persisted] = await db
      .select({ email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, subject));
    expect(persisted.email).toBe(user.email);
    await db
      .update(uts_web_authority_intents)
      .set({ due_at: sql`clock_timestamp()` })
      .where(eq(uts_web_authority_intents.subject, subject));
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('aborted');
  });

  it('serializes signup and a held directory move for the same normalized mailbox', async () => {
    const subject = await setup();
    const domain = `${randomUUID()}.example.test`;
    const email = `new@${domain}`;
    const directoryId = `directory_${randomUUID()}`;
    const externalId = `directory_user_${randomUUID()}`;
    await db
      .insert(organizations)
      .values({ name: 'directory fixture', directory_id: directoryId, sso_domain: domain });
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject));

    const prepared = Promise.withResolvers<void>();
    const apply = Promise.withResolvers<void>();
    afterPrepare = async () => {
      prepared.resolve();
      await apply.promise;
    };
    const move = upsertDirectoryUser(externalId, {
      directoryId,
      email,
      firstName: '',
      lastName: '',
    });
    void move.catch(prepared.reject);
    let signup: Promise<CreateOrUpdateUserResult> | undefined;
    try {
      await prepared.promise;
      await db.transaction(async tx => {
        await lockAndFindConflictingPrimaryMailbox(tx, email, email);
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        const waitForClaimants = async (count: number) => {
          for (let attempt = 0; attempt < 500; attempt++) {
            const { rows: blocked } = await db.execute(sql`
              SELECT 1 FROM pg_stat_activity WHERE ${rows[0].pid} = ANY(pg_blocking_pids(pid))
            `);
            if (blocked.length === count) return;
            await sleep(2);
          }
          throw new Error(`Expected ${count} waiting mailbox claimant(s)`);
        };
        apply.resolve();
        await waitForClaimants(1);
        signup = createOrUpdateUser(
          {
            google_user_email: `New@${domain}`,
            google_user_name: 'Fixture',
            google_user_image_url: '',
            hosted_domain: null,
            provider: 'google',
            provider_account_id: randomUUID(),
          },
          undefined,
          false,
          new Headers({ 'x-forwarded-for': '203.0.113.68' })
        );
        void signup.catch(() => undefined);
        await waitForClaimants(2);
      });
      await expect(move).resolves.toEqual({ id: subject, created: false });
      await expect(signup).resolves.toMatchObject({ success: false, error: 'EMAIL-ALREADY-USED' });
      await expect(
        db
          .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
          .from(kilocode_users)
          .where(eq(kilocode_users.normalized_email, email))
      ).resolves.toEqual([{ id: subject, email }]);
      await converge(subject);
    } finally {
      apply.resolve();
      await Promise.allSettled([move, signup]);
    }
  }, 15_000);

  it('fences an unacknowledged prepare before forgetting its reservation', async () => {
    const subject = await setup();
    await expect(heartbeat(AbortSignal.timeout(5000))).resolves.toBe(true);
    let delayed: AuthorityHoldPrepare | undefined;
    await expect(
      runHeldWebAuthorityMutation(
        {
          subject,
          async plan() {
            return {
              mutation: ['cancel-fixture'],
              effects: [
                { kind: 'revoke', body: { actor: 'system:fixture', reason: 'access_block' } },
              ],
            };
          },
          async apply() {
            throw new Error('A delayed prepare must not change Web authority');
          },
        },
        {
          ...transport,
          async command(action, request) {
            if (action === 'prepare' && 'effects' in request) delayed = request;
            return null;
          },
        }
      )
    ).rejects.toThrow('Try again shortly');
    if (!delayed) throw new Error('Missing delayed prepare');
    await db
      .update(uts_web_authority_intents)
      .set({ due_at: sql`clock_timestamp()` })
      .where(eq(uts_web_authority_intents.subject, subject));
    await expect(drainWebAuthorityHold(transport)).resolves.toBe('aborted');
    await expect(transport.command('prepare', delayed)).resolves.toMatchObject({
      outcome: 'refused',
    });
    await expect(transport.cancel({ intent_id: delayed.intent_id, subject })).resolves.toEqual({
      outcome: 'canceled',
      intent_id: delayed.intent_id,
      subject,
    });
  });

  it('resumes the same staged intent and settles all 65 directory membership removals', async () => {
    const subject = await setup();
    const root = randomUUID();
    const directoryId = `directory_${root}`;
    const externalId = `directory_user_${root}`;
    const children = Array.from({ length: 64 }, () => randomUUID());
    await db.insert(organizations).values({ id: root, name: 'Directory' });
    await db.insert(organizations).values(
      children.map(id => ({
        id,
        directory_id: directoryId,
        directory_group_id: `group_${id}`,
        parent_organization_id: root,
        name: 'Group',
      }))
    );
    const memberships = [...children, root];
    await db.insert(organization_memberships).values(
      memberships.map(organization_id => ({
        organization_id,
        kilo_user_id: subject,
        role: 'member' as const,
      }))
    );
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject));
    await expect(heartbeat(AbortSignal.timeout(5000))).resolves.toBe(true);
    const offsets: number[] = [];
    overrideChunk = request => {
      offsets.push(request.offset);
      if (offsets.length === 2) return Promise.resolve(null);
      return transport.prepareChunk(request);
    };
    await expect(revokeAllDirectoryMemberships(externalId, { directoryId })).rejects.toThrow(
      'Try again shortly'
    );
    const [staged] = await db
      .update(uts_web_authority_intents)
      .set({ due_at: sql`clock_timestamp()` })
      .where(eq(uts_web_authority_intents.subject, subject))
      .returning({ id: uts_web_authority_intents.intent_id });
    await expect(heartbeat(AbortSignal.timeout(5000))).resolves.toBe(true);

    await expect(revokeAllDirectoryMemberships(externalId, { directoryId })).resolves.toEqual({
      kiloUserId: subject,
      revokedOrganizationIds: [...children.sort(), root],
    });
    const { ref, request } = await committedIntent(subject);
    expect(ref.intent_id).toBe(staged.id);
    expect(offsets).toEqual([0, 64, 64]);
    expect(request.effects).toHaveLength(65);
    expect(
      await db
        .select()
        .from(organization_memberships)
        .where(eq(organization_memberships.kilo_user_id, subject))
    ).toEqual([]);
    await converge(subject);
    await expect(transport.command('status', ref)).resolves.toMatchObject({
      outcome: 'committed',
      applied_count: 65,
    });
  }, 30_000);

  it('parks an oversized directory removal without reserving or changing memberships', async () => {
    const subject = await setup();
    const root = randomUUID();
    const directoryId = `directory_${root}`;
    const externalId = `directory_user_${root}`;
    await db.insert(organizations).values({ id: root, directory_id: directoryId, name: 'Root' });
    const children = Array.from({ length: AUTHORITY_HOLD_MAX_EFFECTS }, () => randomUUID());
    await db.insert(organizations).values(
      children.map(id => ({
        id,
        directory_id: directoryId,
        directory_group_id: `group_${id}`,
        parent_organization_id: root,
        name: 'Group',
      }))
    );
    await db.insert(organization_memberships).values(
      [...children, root].map(organization_id => ({
        organization_id,
        kilo_user_id: subject,
        role: 'member' as const,
      }))
    );
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject));

    await expect(revokeAllDirectoryMemberships(externalId, { directoryId })).rejects.toMatchObject({
      code: 'held_membership_removal_limit_exceeded',
    });
    await expect(
      db.$count(organization_memberships, eq(organization_memberships.kilo_user_id, subject))
    ).resolves.toBe(AUTHORITY_HOLD_MAX_EFFECTS + 1);
    await expect(
      db.$count(uts_web_authority_intents, eq(uts_web_authority_intents.subject, subject))
    ).resolves.toBe(0);
  }, 15_000);

  it('refuses a DNS-only mailbox move without a captured source domain', async () => {
    const subject = await setup();
    const id = randomUUID();
    const directoryId = `directory_${id}`;
    const externalId = `directory_user_${id}`;
    await db.insert(organizations).values({
      id,
      name: 'DNS only',
      directory_id: directoryId,
      external_org_id: `org_${id}`,
    });
    await db
      .update(kilocode_users)
      .set({ external_id: externalId })
      .where(eq(kilocode_users.id, subject));
    await expect(
      upsertDirectoryUser(externalId, {
        directoryId,
        email: `move@${id}.example.test`,
        firstName: '',
        lastName: '',
      })
    ).rejects.toMatchObject({ code: 'held_mailbox_requires_captured_domain' });
  });

  it.each([true, false])(
    'does not remove a rebinding directory membership (hold required: %s)',
    async held => {
      const subject = await setup();
      if (!held) {
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, subject));
      }
      const [root, child] = [randomUUID(), randomUUID()].sort();
      const nextRoot = randomUUID();
      const directoryId = `directory_${randomUUID()}`;
      const nextDirectory = `directory_${randomUUID()}`;
      const externalId = `directory_user_${randomUUID()}`;
      await db.insert(organizations).values([
        { id: root, name: 'Old root', directory_id: directoryId },
        { id: nextRoot, name: 'New root', directory_id: nextDirectory },
      ]);
      await db.insert(organizations).values({
        id: child,
        name: 'Directory group',
        directory_id: directoryId,
        directory_group_id: `group_${randomUUID()}`,
        parent_organization_id: root,
      });
      await db.insert(organization_memberships).values({
        organization_id: child,
        kilo_user_id: subject,
        role: 'member',
      });
      await db
        .update(kilocode_users)
        .set({ external_id: externalId })
        .where(eq(kilocode_users.id, subject));
      await expect(heartbeat(AbortSignal.timeout(5000))).resolves.toBe(true);

      let pending: Promise<unknown> | undefined;
      try {
        await db.transaction(async tx => {
          await tx.select().from(organizations).where(eq(organizations.id, root)).for('update');
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          const blocker = rows[0].pid;
          let complete = false;
          const removal = revokeAllDirectoryMemberships(externalId, { directoryId }).finally(() => {
            complete = true;
          });
          pending = removal;
          void removal.catch(() => undefined);
          let waiting = false;
          for (let attempt = 0; attempt < 2000 && !waiting && !complete; attempt++) {
            const result = await db.execute(sql`
            SELECT 1 FROM pg_stat_activity WHERE ${blocker} = ANY(pg_blocking_pids(pid))
          `);
            waiting = result.rows.length > 0;
          }
          expect(waiting).toBe(true);
          await tx
            .update(organizations)
            .set({
              directory_id: nextDirectory,
              parent_organization_id: nextRoot,
            })
            .where(eq(organizations.id, child));
        });
        await expect(pending).resolves.toEqual({ kiloUserId: subject, revokedOrganizationIds: [] });
        const memberships = await db
          .select()
          .from(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, subject));
        expect(memberships).toEqual([expect.objectContaining({ organization_id: child })]);
      } finally {
        await pending?.catch(() => undefined);
      }
    }
  );

  it('keeps the legacy block with switches off and does not reserve a hold', async () => {
    const subject = await setup();
    delete process.env.UTS_WEB_AUTHORITY_HOLD;
    delete process.env.UTS_WEB_AUTHORITY_OUTBOX;
    delete process.env.UTS_WEB_AUTHORITY_SCRUB;
    expireHeartbeat();
    await expect(blockUser({ kiloUserId: subject, reason: 'legacy fixture' })).resolves.toBe(true);
    expect(
      await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject))
    ).toEqual([]);
  }, 15_000);
});
