import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type AccountImportRequest,
  type CredentialRemovalRequest,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { DEV_AUTHORITY_FIXTURE_PATH, DEV_FEED_STOP_PATH } from '../src/dev-paths';
import { isLoopbackHost } from './connection';
import { localDatabaseUrl } from './e2e-store';

// Run two local mint Workers at UTS_E2E_BASE_URL and UTS_E2E_DISABLED_BASE_URL; UTS_E2E_ADMIN_URL
// is the admin Postgres connection. handleInternalRequest returns 503 Retry-After: 60 for every
// /internal/authority/* route when IDENTITY_STORE is unbound (deps.subjects === null), which is
// the guard behind the initial credential-removal check on UTS_E2E_DISABLED_BASE_URL. The later
// POST /internal/authority/email assertions expecting 200 against that same URL require
// IDENTITY_STORE to be bound, so a single static disabled Worker configuration cannot satisfy
// both. Snapshot imports unconditionally enforce required-SSO domain policy on the non-bulk path
// (importCohort sets enforceSsoPolicy: true when bulkRequested is false).
function base(name: string) {
  const url = new URL(process.env[name] ?? '');
  assert(
    url.protocol === 'http:' &&
      isLoopbackHost(url) &&
      url.username === '' &&
      url.password === '' &&
      url.pathname === '/' &&
      url.search === '' &&
      url.hash === '',
    `${name} must be a loopback HTTP origin`
  );
  return url;
}

const enabled = base('UTS_E2E_BASE_URL');
const disabled = base('UTS_E2E_DISABLED_BASE_URL');
const admin = new pg.Client({ connectionString: localDatabaseUrl('UTS_E2E_ADMIN_URL').toString() });
const path = `${UTS_AUTHORITY_PATH_PREFIX}credential-removal`;

async function post(
  route: string,
  body: unknown,
  {
    scope = UTS_AUTHORITY_SCOPE,
    workload = 'web',
    url = enabled,
  }: {
    scope?: string;
    workload?: string;
    url?: URL;
  } = {}
) {
  const result = await fetch(new URL(route, url), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer uts-dev-sts:${workload}:${scope}`,
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  return {
    status: result.status,
    body: await result.json(),
    retry: result.headers.get('Retry-After'),
  };
}

async function postRevocation(
  route: string,
  body: unknown,
  scope: string = UTS_AUTHORITY_SCOPE,
  url = enabled
) {
  let answer = await post(route, body, { scope, url });
  for (
    let attempt = 0;
    answer.status === 503 && answer.retry === '2' && attempt < 6;
    attempt += 1
  ) {
    await delay(2_000);
    answer = await post(route, body, { scope, url });
  }
  return answer;
}

async function expectImport(body: AccountImportRequest, expected: unknown, status = 200) {
  const actual = await post(UTS_ACCOUNT_IMPORT_PATH, body, { scope: UTS_ACCOUNT_IMPORT_SCOPE });
  assert.equal(actual.status, status);
  assert.deepEqual(actual.body, expected);
}

const subject = `credential-removal-e2e:${randomUUID()}`;
const oldSubject = randomUUID();
const snapshot: AccountImportRequest = {
  app_user_id: subject,
  primary_email: `${randomUUID()}@example.test`,
  status: 'active',
  verified_identities: [
    {
      provider: 'linkedin',
      provider_subject: randomUUID(),
      legacy_provider_subject: oldSubject,
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ],
  sso_authority: null,
  passkeys: [],
  source_version: 3,
};
const first: CredentialRemovalRequest = {
  operation_id: randomUUID(),
  subject,
  actor: 'system:e2e',
  source_version: 4,
  credential: { kind: 'identity', provider: 'linkedin', provider_subject: oldSubject },
  assurance: { kind: 'not_attested' },
};
const stale = { outcome: 'refused', error: 'stale' };

await admin.connect();
try {
  await admin.query('SET ROLE uts_owner');
  assert.deepEqual(await post(path, first, { url: disabled }), {
    status: 503,
    body: { error: 'temporarily_unavailable' },
    retry: '60',
  });
  assert.equal((await post(path, first, { scope: UTS_ACCOUNT_IMPORT_SCOPE })).status, 403);
  assert.equal((await post(path, first, { workload: 'o11y' })).status, 403);
  assert.equal(
    (await admin.query('SELECT 1 FROM uts.credential_removal_fences WHERE subject = $1', [subject]))
      .rowCount,
    0
  );
  assert.deepEqual(await post(path, first), {
    status: 200,
    body: { outcome: 'no_subject', operation_id: first.operation_id },
    retry: null,
  });
  await expectImport(snapshot, stale, 409);
  await expectImport({ ...snapshot, source_version: 4 }, stale, 409);
  await expectImport(
    { ...snapshot, source_version: 4, verified_identities: [] },
    { outcome: 'refused', error: 'credential_recovery_required' },
    409
  );

  // A later trusted snapshot can carry the same exact target after a legacy re-add.
  await expectImport(
    { ...snapshot, source_version: 5 },
    { outcome: 'imported', account_id: subject }
  );
  assert.equal((await post(path, { ...first, operation_id: randomUUID() })).status, 200);
  assert.equal(
    (await admin.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [subject]))
      .rowCount,
    1
  );
  const email = `${randomUUID()}@example.test`;
  const synced = await post(`${UTS_AUTHORITY_PATH_PREFIX}email`, {
    operation_id: randomUUID(),
    subject,
    actor: 'system:e2e',
    source_version: 7,
    primary_email: email,
  });
  assert.equal(synced.status, 200);
  await admin.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{oauth}', now() + interval '1 day', now() + interval '2 days')`,
    [subject, randomBytes(32)]
  );
  const removal = { ...first, operation_id: randomUUID(), source_version: 6 };
  const contained = {
    status: 409,
    retry: null,
    body: {
      outcome: 'refused',
      error: 'credential_recovery_required',
      operation_id: removal.operation_id,
    },
  };
  assert.deepEqual(await postRevocation(path, removal), contained);
  assert.deepEqual(await post(path, removal), contained);
  const actual = await admin.query(
    `SELECT account.status::text, account.primary_email, account.revoked_before IS NOT NULL AS revoked,
      session.status::text AS session_status
     FROM uts.accounts AS account JOIN uts.browser_sessions AS session ON session.account_id = account.id
     WHERE account.id = $1`,
    [subject]
  );
  assert.deepEqual(actual.rows, [
    { status: 'blocked', primary_email: email, revoked: true, session_status: 'revoked' },
  ]);
  assert.equal(
    (await admin.query('SELECT 1 FROM uts.sign_in_methods WHERE account_id = $1', [subject]))
      .rowCount,
    0
  );
  assert.equal(
    (
      await admin.query(
        `SELECT 1 FROM uts.notices WHERE account_id = $1 AND kind = 'sign_in_method_changed'`,
        [subject]
      )
    ).rowCount,
    1
  );
  const deleted = await postRevocation(
    '/internal/subjects/revoke',
    {
      operation_id: randomUUID(),
      subject,
      actor: 'system:e2e',
      source_version: 8,
      reason: 'account_deleted',
    },
    'uts:subjects.revoke'
  );
  assert.equal(deleted.status, 200);
  await expectImport(
    { ...snapshot, source_version: 9 },
    { outcome: 'refused', error: 'deleted' },
    409
  );

  const lateSubject = `late-removal-e2e:${randomUUID()}`;
  await expectImport(
    {
      ...snapshot,
      app_user_id: lateSubject,
      primary_email: `${randomUUID()}@example.test`,
      source_version: 9,
      verified_identities: [
        {
          provider: 'google',
          provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ],
    },
    { outcome: 'imported', account_id: lateSubject }
  );
  const lateRemoval = {
    ...first,
    operation_id: randomUUID(),
    subject: lateSubject,
    source_version: 8,
    credential: { kind: 'passkey', credential_id: randomBytes(32).toString('base64url') },
  };
  // Google still signs the account in, so a passkey removal it never held changes nothing.
  assert.deepEqual(await postRevocation(path, lateRemoval), {
    status: 200,
    retry: null,
    body: { outcome: 'already_applied', operation_id: lateRemoval.operation_id },
  });
  assert.deepEqual(
    (await admin.query('SELECT status::text FROM uts.accounts WHERE id = $1', [lateSubject])).rows,
    [{ status: 'active' }]
  );

  const mailboxSubject = `mailbox-move-e2e:${randomUUID()}`;
  const oldEmail = `${randomUUID()}@example.test`;
  await expectImport(
    {
      ...snapshot,
      app_user_id: mailboxSubject,
      primary_email: oldEmail,
      verified_identities: [
        {
          provider: 'email',
          provider_subject: oldEmail,
          verified_email: oldEmail,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
        {
          provider: 'google',
          provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ],
    },
    { outcome: 'imported', account_id: mailboxSubject }
  );
  await admin.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     SELECT $1, fixture.hash, now(), ARRAY[fixture.method], now() + interval '1 day', now() + interval '2 days'
     FROM (VALUES ($2::bytea, 'email_code'::uts.auth_method), ($3::bytea, 'oauth'::uts.auth_method)) AS fixture(hash, method)`,
    [mailboxSubject, randomBytes(32), randomBytes(32)]
  );
  for (const feed of [0, 1]) {
    const paused = await fetch(new URL(DEV_FEED_STOP_PATH, enabled), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ feed, seconds: 30 }),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(paused.status, 200);
    await paused.body?.cancel();
  }
  const move = {
    operation_id: randomUUID(),
    subject: mailboxSubject,
    actor: 'system:e2e',
    source_version: 5,
    primary_email: `${randomUUID()}@example.test`,
  };
  const emailPath = `${UTS_AUTHORITY_PATH_PREFIX}email`;
  assert.deepEqual(await post(emailPath, move), {
    status: 503,
    retry: '2',
    body: { error: 'temporarily_unavailable' },
  });
  const receipt = await admin.query<{ feed_entries: unknown }>(
    'SELECT feed_entries FROM uts.subject_operations WHERE operation_id = $1',
    [move.operation_id]
  );
  assert(Array.isArray(receipt.rows[0]?.feed_entries) && receipt.rows[0].feed_entries.length > 0);
  // The disabled Worker has independent live feed objects; it can republish the frozen receipt.
  // This 200 assertion requires IDENTITY_STORE to be bound on the disabled Worker, unlike the
  // initial 503 Retry-After: 60 check against the same URL.
  assert.deepEqual(await postRevocation(emailPath, move, UTS_AUTHORITY_SCOPE, disabled), {
    status: 200,
    retry: null,
    body: { outcome: 'already_applied', operation_id: move.operation_id },
  });
  const sessions = await admin.query(
    'SELECT status::text, amr::text AS method FROM uts.browser_sessions WHERE account_id = $1 ORDER BY method',
    [mailboxSubject]
  );
  assert.deepEqual(sessions.rows, [
    { status: 'revoked', method: '{email_code}' },
    { status: 'active', method: '{oauth}' },
  ]);
  const later = await post(path, {
    ...first,
    operation_id: randomUUID(),
    subject: mailboxSubject,
    source_version: 4,
    credential: { kind: 'identity', provider: 'email', provider_subject: oldEmail },
  });
  assert.equal(later.status, 200);

  const pausedSubject = `mailbox-move-paused:${randomUUID()}`;
  const pausedEmail = `${randomUUID()}@example.test`;
  await expectImport(
    {
      ...snapshot,
      app_user_id: pausedSubject,
      primary_email: pausedEmail,
      verified_identities: [
        {
          provider: 'email',
          provider_subject: pausedEmail,
          verified_email: pausedEmail,
          workos_connection_id: null,
          linked_at: '2025-01-02T03:04:05Z',
        },
      ],
    },
    { outcome: 'imported', account_id: pausedSubject }
  );
  await admin.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now(), '{email_code}', now() + interval '1 day', now() + interval '2 days')`,
    [pausedSubject, randomBytes(32)]
  );
  const pausedOperation = randomUUID();
  const pausedNewEmail = `${randomUUID()}@example.test`;
  // Expects 200 from the disabled Worker, which also requires IDENTITY_STORE to be bound.
  assert.deepEqual(
    await post(
      `${UTS_AUTHORITY_PATH_PREFIX}email`,
      {
        operation_id: pausedOperation,
        subject: pausedSubject,
        actor: 'system:e2e',
        source_version: 4,
        primary_email: pausedNewEmail,
      },
      { url: disabled }
    ),
    { status: 200, retry: null, body: { outcome: 'applied', operation_id: pausedOperation } }
  );
  const pausedOutcome = await admin.query(
    `SELECT account.primary_email, account.status::text, session.status::text AS session_status
     FROM uts.accounts AS account JOIN uts.browser_sessions AS session ON session.account_id = account.id
     WHERE account.id = $1`,
    [pausedSubject]
  );
  assert.deepEqual(pausedOutcome.rows, [
    { primary_email: pausedNewEmail, status: 'active', session_status: 'active' },
  ]);

  const domain = `company-${randomUUID()}.example.test`;
  assert.equal(
    (
      await post(
        DEV_AUTHORITY_FIXTURE_PATH,
        [
          {
            id: randomUUID(),
            enforcement: 'required',
            workosOrganizationId: `org_${randomUUID()}`,
            workosConnectionIds: [`conn_${randomUUID()}`],
            verifiedDomains: [domain],
            members: [],
          },
        ],
        { url: enabled }
      )
    ).status,
    200
  );
  const ssoSnapshot = {
    ...snapshot,
    app_user_id: `sso-guard-e2e:${randomUUID()}`,
    primary_email: `user@${domain}`,
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
  } satisfies AccountImportRequest;
  await expectImport(ssoSnapshot, { outcome: 'refused', error: 'sso_authority_mismatch' }, 409);

  console.log(
    'PASS credential removal HTTP admission, import fencing, reordering, recovery containment and deletion'
  );
} finally {
  await admin.end();
}
