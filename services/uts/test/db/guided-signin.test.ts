import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreGuidedSignIn } from '../../src/signin/guided-store';
import { TestDatabase, sqlStateOf } from './harness';

let db: TestDatabase;
beforeAll(async () => {
  db = await TestDatabase.create();
});
afterAll(() => db.drop());

it('binds launch and callback once and can safely retry the exact receipt', async () => {
  const first = await db.connect('uts_app_a');
  const app = identityStoreGuidedSignIn(new IdentityStore(first), 'development');
  const second = identityStoreGuidedSignIn(
    new IdentityStore(await db.connect('uts_app_b')),
    'development'
  );
  const foreign = identityStoreGuidedSignIn(new IdentityStore(first), 'staging');
  const intent = randomUUID();
  const launch = randomBytes(32);
  const state = randomBytes(32);
  const binder = randomBytes(32);
  const receipt = randomBytes(32);
  const expires = new Date(Date.now() + 60_000).toISOString();

  expect(await app.begin(intent, 'linkedin', 'replacement-app', launch, expires)).toEqual({
    workos_connection_id: null,
  });
  expect(await app.begin(intent, 'gitlab', 'other-app', randomBytes(32), expires)).toBeNull();
  expect(await foreign.launch(launch, state, binder)).toBeNull();
  expect(await app.launch(launch, state, binder)).toEqual({
    provider: 'linkedin',
    registration: 'replacement-app',
    workos_connection_id: null,
  });
  expect(await app.launch(launch, randomBytes(32), randomBytes(32))).toBeNull();
  expect(await app.takeCallback('gitlab', 'replacement-app', state, binder)).toBeNull();
  expect(await app.takeCallback('linkedin', 'other-app', state, binder)).toBeNull();
  expect(await app.takeCallback('linkedin', 'replacement-app', state, randomBytes(32))).toBeNull();
  expect(await app.claim(intent, receipt)).toEqual({ status: 'pending' });
  expect(await app.takeCallback('linkedin', 'replacement-app', state, binder)).toEqual({
    intent_id: intent,
    flow_id: null,
  });
  expect(await app.takeCallback('linkedin', 'replacement-app', state, binder)).toBeNull();

  const observation = {
    subject: 'new-linkedin-subject',
    issuer: 'https://provider.example.test',
    email: 'other@example.test',
    workosOrganizationId: null,
    workosConnectionId: null,
  };
  expect(await app.settle(intent, observation, receipt)).toBe(true);
  expect(await app.settle(intent, null, randomBytes(32))).toBe(false);
  expect(await foreign.claim(intent, receipt)).toEqual({ status: 'invalid_receipt' });
  expect(await app.claim(randomUUID(), receipt)).toEqual({ status: 'invalid_receipt' });
  expect(await app.claim(intent, randomBytes(32))).toEqual({ status: 'invalid_receipt' });
  const claims = await Promise.all([app.claim(intent, receipt), second.claim(intent, receipt)]);
  expect(claims[0]).toEqual(claims[1]);
  expect(claims[0]).toEqual({
    status: 'verified',
    provider: 'linkedin',
    registration: 'replacement-app',
    subject: observation.subject,
    issuer: observation.issuer,
    verified_email: observation.email,
    observed_at: expect.any(String),
  });
  expect(
    await sqlStateOf(() =>
      first.query("UPDATE uts.guided_provider_attempts SET expires_at = now() + interval '1 hour'")
    )
  ).toBe('42501');
  expect(
    await sqlStateOf(() =>
      first.query('UPDATE uts.guided_provider_attempts SET callback_started_at = NULL')
    )
  ).toBe('23514');
});

it('refuses expired attempts and purges them without exposing an observation', async () => {
  const owner = await db.connectAsOwner();
  const login = await db.connect('uts_app_a');
  const app = identityStoreGuidedSignIn(new IdentityStore(login), 'development');
  const intent = randomUUID();
  const launch = randomBytes(32);
  expect(
    await app.begin(
      intent,
      'linkedin',
      'replacement-app',
      launch,
      new Date(Date.now() - 1).toISOString()
    )
  ).toBeNull();
  expect(
    await app.begin(
      intent,
      'linkedin',
      'replacement-app',
      launch,
      new Date(Date.now() + 60_000).toISOString()
    )
  ).not.toBeNull();
  await owner.query(
    'UPDATE uts.guided_provider_attempts SET expires_at = now() WHERE intent_id = $1',
    [intent]
  );
  expect(await app.launch(launch, randomBytes(32), randomBytes(32))).toBeNull();
  expect(await app.claim(intent, randomBytes(32))).toEqual({ status: 'invalid_receipt' });
  expect((await login.query('SELECT * FROM uts.maintain_guided_attempts()')).rows).toEqual([
    { kind: 'guided_provider_attempts', deleted: 1 },
    { kind: 'guided_signin_continuations', deleted: 0 },
  ]);
});

it('only proves a WorkOS profile in the pinned active organization, connection and verified domain', async () => {
  const owner = await db.connectAsOwner();
  const login = await db.connect('uts_app_a');
  const app = identityStoreGuidedSignIn(new IdentityStore(login), 'development');
  const authority = { app_organization_id: randomUUID(), workos_organization_id: 'org_guided' };
  const connection = 'conn_guided';
  const domain = 'company.example.test';
  const expires = new Date(Date.now() + 60_000).toISOString();
  await owner.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
    VALUES ($1, $2, $3)`,
    [authority.app_organization_id, connection, authority.workos_organization_id]
  );
  await owner.query(
    `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version)
    VALUES ($1, 'required', 1)`,
    [authority.app_organization_id]
  );
  await owner.query(
    `INSERT INTO uts.sso_domains (org_id, domain, status, dns_challenge_hash, verified_at)
    VALUES ($1, $2, 'verified', $3, now())`,
    [authority.app_organization_id, domain, randomBytes(32)]
  );

  expect(
    await app.begin(randomUUID(), 'workos', 'sso-client', randomBytes(32), expires, {
      ...authority,
      workos_organization_id: 'org_other',
    })
  ).toBeNull();

  const profile = {
    email: `member@${domain}`,
    issuer: 'https://api.workos.com',
    subject: 'profile_qualified',
    workosConnectionId: connection,
    workosOrganizationId: authority.workos_organization_id,
  };
  async function complete(profileObservation: typeof profile) {
    const intent = randomUUID();
    const launch = randomBytes(32);
    const state = randomBytes(32);
    const binder = randomBytes(32);
    expect(await app.begin(intent, 'workos', 'sso-client', launch, expires, authority)).toEqual({
      workos_connection_id: connection,
    });
    expect(await app.launch(launch, state, binder)).toMatchObject({
      workos_connection_id: connection,
    });
    expect(await app.takeCallback('workos', 'sso-client', state, binder)).toEqual({
      intent_id: intent,
      flow_id: null,
    });
    const receipt = randomBytes(32);
    expect(await app.settle(intent, profileObservation, receipt)).toBe(true);
    return { intent, receipt };
  }
  for (const mismatch of [
    { workosOrganizationId: 'org_other' },
    { workosConnectionId: 'conn_other' },
    { email: 'member@other.example.test' },
  ]) {
    const { intent, receipt } = await complete({ ...profile, ...mismatch });
    expect(await app.claim(intent, receipt)).toEqual({
      status: 'denied',
    });
  }
  const accepted = await complete(profile);
  expect(await app.claim(accepted.intent, accepted.receipt)).toMatchObject({
    status: 'verified',
    provider: 'workos',
    subject: profile.subject,
    verified_email: null,
    workos_connection_id: connection,
    workos_organization_id: authority.workos_organization_id,
  });
  const disqualified = await complete(profile);
  await owner.query('DELETE FROM uts.sso_domains WHERE domain = $1', [domain]);
  expect(await app.claim(disqualified.intent, disqualified.receipt)).toEqual({ status: 'denied' });
});

it('requires a completed imported account and resumes only its exact tab and intent once', async () => {
  const owner = await db.connectAsOwner();
  const login = await db.connect('uts_app_a');
  const app = identityStoreGuidedSignIn(new IdentityStore(login), 'development');
  const foreign = identityStoreGuidedSignIn(new IdentityStore(login), 'staging');
  const appUserId = randomUUID();
  const first = {
    flow_id: randomUUID(),
    intent_id: randomUUID(),
    app_user_id: appUserId,
    kind: 'mailbox' as const,
  };
  const second = { ...first, flow_id: randomUUID(), intent_id: randomUUID() };
  const firstBinder = randomBytes(32);
  const secondBinder = randomBytes(32);
  const firstResume = randomBytes(32);
  const secondResume = randomBytes(32);
  const firstPath = '/authorize?client_id=kilo-cli&state=original';
  const secondPath = '/authorize?client_id=kilo-extension&state=other';
  await app.saveContinuation(first.flow_id, firstBinder, firstPath);
  await app.saveContinuation(second.flow_id, secondBinder, secondPath);
  expect(await app.prepareResume(first, firstResume)).toBe(false);
  expect(await app.readContinuationReturn(first.flow_id)).toBeNull();
  expect(
    await app.takeContinuation(first.flow_id, first.intent_id, firstBinder, firstResume)
  ).toBeNull();
  await owner.query(
    `INSERT INTO uts.accounts (id, primary_email, imported_at) VALUES ($1, $2, now())`,
    [appUserId, `${appUserId}@guided.example.test`]
  );
  expect(await app.prepareResume({ ...first, kind: 'provider' }, firstResume)).toBe(false);
  expect(await app.prepareResume(first, firstResume)).toBe(true);
  expect(await app.readContinuationReturn(first.flow_id)).toBe(firstPath);
  expect(await foreign.readContinuationReturn(first.flow_id)).toBeNull();
  expect(await app.prepareResume(first, firstResume)).toBe(true);
  expect(await app.prepareResume(first, secondResume)).toBe(false);
  expect(await app.prepareResume(second, secondResume)).toBe(true);
  expect((await login.query('DELETE FROM uts.guided_signin_continuations')).rowCount).toBe(0);
  expect(
    await app.takeContinuation(first.flow_id, first.intent_id, secondBinder, firstResume)
  ).toBeNull();
  expect(
    await app.takeContinuation(first.flow_id, second.intent_id, firstBinder, secondResume)
  ).toBeNull();
  expect(
    await foreign.takeContinuation(first.flow_id, first.intent_id, firstBinder, firstResume)
  ).toBeNull();
  expect(await app.takeContinuation(first.flow_id, first.intent_id, firstBinder, firstResume)).toBe(
    firstPath
  );
  expect(
    await app.takeContinuation(first.flow_id, first.intent_id, firstBinder, firstResume)
  ).toBeNull();
  expect(await app.readContinuationReturn(first.flow_id)).toBeNull();
  expect(
    await app.takeContinuation(second.flow_id, second.intent_id, secondBinder, secondResume)
  ).toBe(secondPath);
});
