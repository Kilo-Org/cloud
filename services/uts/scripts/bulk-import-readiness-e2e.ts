import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  type AccountImportRequest,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_READINESS_CHECK_PATH,
  UTS_AUTHORITY_READINESS_HEARTBEAT_PATH,
  UTS_AUTHORITY_SCOPE,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { isLoopbackHost } from './connection';
import { localDatabaseUrl } from './e2e-store';

const base = new URL(process.env.UTS_E2E_BASE_URL ?? '');
assert(base.protocol === 'http:' && base.href === `${base.origin}/` && isLoopbackHost(base));
const database = new pg.Client({
  connectionString: localDatabaseUrl('UTS_E2E_ADMIN_URL').toString(),
});
const readyPath = UTS_AUTHORITY_READINESS_CHECK_PATH;
const pulsePath = UTS_AUTHORITY_READINESS_HEARTBEAT_PATH;
const notReady = { status: 503, payload: { error: 'bulk_import_not_ready' } };

async function post(path: string, body: object, scope: string, workload = 'web') {
  const response = await fetch(new URL(path, base), {
    method: 'POST',
    headers: {
      Authorization: `Bearer uts-dev-sts:${workload}:${scope}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const payload: unknown = await response.json();
  return { status: response.status, payload };
}

function fixture(domain: string, provider: 'github' | 'apple' = 'github'): AccountImportRequest {
  const primary = `${randomUUID()}@${domain}`;
  return {
    app_user_id: `bulk-readiness:${randomUUID()}`,
    primary_email: primary,
    status: 'active',
    verified_identities: [
      {
        provider,
        provider_subject: randomUUID(),
        verified_email: primary,
        linked_at: '2026-01-01T00:00:00Z',
        workos_connection_id: null,
      },
    ],
    sso_authority: null,
    passkeys: [],
    source_version: 0,
  };
}

const ordinary = fixture('example.test');
const unsupported = fixture('example.test', 'apple');
const companyDomain = `${randomUUID()}.example.test`;
const sso = fixture(companyDomain);
const expired = fixture('example.test');
await database.connect();
try {
  await database.query('SET ROLE uts_owner');
  await database.query("DELETE FROM uts.web_authority_readiness WHERE environment = 'development'");
  assert.deepEqual(await post(readyPath, {}, UTS_AUTHORITY_SCOPE), notReady);
  assert.deepEqual(
    await post(UTS_ACCOUNT_IMPORT_PATH, ordinary, UTS_ACCOUNT_IMPORT_SCOPE),
    notReady
  );
  assert.equal((await post(pulsePath, {}, UTS_ACCOUNT_IMPORT_SCOPE)).status, 403);
  assert.equal((await post(pulsePath, {}, UTS_AUTHORITY_SCOPE, 'o11y')).status, 403);
  assert.deepEqual(await post(pulsePath, {}, UTS_AUTHORITY_SCOPE), {
    status: 200,
    payload: { outcome: 'ready' },
  });
  assert.deepEqual(await post(readyPath, {}, UTS_AUTHORITY_SCOPE), {
    status: 200,
    payload: { outcome: 'ready' },
  });
  assert.deepEqual(await post(UTS_ACCOUNT_IMPORT_PATH, unsupported, UTS_ACCOUNT_IMPORT_SCOPE), {
    status: 409,
    payload: { outcome: 'refused', error: 'unsupported_provider' },
  });
  const setup = await fetch(new URL('/__dev/authority/organizations', base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify([
      {
        id: randomUUID(),
        enforcement: 'required',
        workosOrganizationId: 'local-test-org',
        workosConnectionIds: [],
        verifiedDomains: [companyDomain],
        members: [],
      },
    ]),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(setup.status, 200, 'synthetic SSO authority recorded');
  assert.deepEqual(await post(UTS_ACCOUNT_IMPORT_PATH, sso, UTS_ACCOUNT_IMPORT_SCOPE), {
    status: 409,
    payload: { outcome: 'refused', error: 'sso_authority_mismatch' },
  });
  assert.deepEqual(await post(UTS_ACCOUNT_IMPORT_PATH, ordinary, UTS_ACCOUNT_IMPORT_SCOPE), {
    status: 200,
    payload: { outcome: 'imported', account_id: ordinary.app_user_id },
  });
  await database.query(
    "UPDATE uts.web_authority_readiness SET fresh_until = now() - interval '1 minute' WHERE environment = 'development'"
  );
  assert.deepEqual(await post(readyPath, {}, UTS_AUTHORITY_SCOPE), notReady);
  assert.deepEqual(
    await post(UTS_ACCOUNT_IMPORT_PATH, expired, UTS_ACCOUNT_IMPORT_SCOPE),
    notReady
  );
  const ids = [ordinary, unsupported, sso, expired].map(item => item.app_user_id);
  const accounts = await database.query('SELECT id FROM uts.accounts WHERE id = ANY($1)', [ids]);
  const methods = await database.query(
    'SELECT account_id FROM uts.sign_in_methods WHERE account_id = ANY($1)',
    [ids]
  );
  assert.deepEqual(accounts.rows, [{ id: ordinary.app_user_id }]);
  assert.deepEqual(methods.rows, [{ account_id: ordinary.app_user_id }]);
  console.log('PASS scoped heartbeat, expiry, provider and SSO guards, and exact receiver writes');
} finally {
  await database.end();
}
