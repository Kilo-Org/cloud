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
import { isLoopbackHost } from './connection';
import { localDatabaseUrl } from './e2e-store';

// Run one local mint Worker with both authority flags on, and one with only authority sync on.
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
  { scope = UTS_AUTHORITY_SCOPE, workload = 'web', url = enabled } = {}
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

async function postRevocation(route: string, body: unknown, scope = UTS_AUTHORITY_SCOPE) {
  let answer = await post(route, body, { scope });
  for (
    let attempt = 0;
    answer.status === 503 && answer.retry === '2' && attempt < 6;
    attempt += 1
  ) {
    await delay(2_000);
    answer = await post(route, body, { scope });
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
  console.log(
    'PASS credential removal HTTP admission, import fencing, reordering, recovery containment and deletion'
  );
} finally {
  await admin.end();
}
