import assert from 'node:assert/strict';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  OrganizationAuthorityHoldAnswerSchema,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_GUIDED_START_PATH,
  UTS_GUIDED_START_SCOPE,
  UTS_ORGANIZATION_AUTHORITY_HOLD_PATH,
} from '@kilocode/uts-contracts';
import pg from 'pg';
import { isLoopbackHost } from './connection';
import { localDatabaseUrl } from './e2e-store';

const base = new URL(process.env.UTS_E2E_BASE_URL ?? '');
assert(base.protocol === 'http:' && base.href === `${base.origin}/` && isLoopbackHost(base));
const keyPath = process.env.UTS_WEB_HOLD_LOCAL_PRIVATE_KEY;
assert(keyPath, 'missing ephemeral loopback key');
const key = createPrivateKey(readFileSync(keyPath));
const database = new pg.Client({ connectionString: localDatabaseUrl('UTS_E2E_ADMIN_URL').href });

async function post(path: string, body: object, scope = UTS_AUTHORITY_SCOPE, workload = 'web') {
  const now = Math.floor(Date.now() / 1000);
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const claims = encode({
    client_id: workload,
    req: workload,
    scope,
    env: 'staging',
    iss: STS_ISSUERS.staging,
    aud: 'uts',
    sub: `service:${workload}`,
    jti: randomUUID(),
    iat: now,
    exp: now + 60,
  });
  const jwt = `${encode({ alg: 'EdDSA', kid: 'web-hold-proof', typ: 'at+jwt' })}.${claims}`;
  const token = `${jwt}.${sign(null, Buffer.from(jwt), key).toString('base64url')}`;
  const result = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const payload: unknown = await result.json();
  return { status: result.status, body: payload };
}

const organization = randomUUID();
const left = `${randomUUID()}.example.test`;
const right = `${randomUUID()}.example.test`;
const actor = 'system:organization-hold-proof';
const provider = {
  actor,
  workos_organization_id: `org_${randomUUID()}`,
  workos_connection_ids: [`conn_${randomUUID()}`],
  enforcement: 'optional',
};
const policy = {
  ...provider,
  kind: 'sync',
  workos_connection_ids: [`conn_${randomUUID()}`],
  enforcement: 'required',
  verified_domains: [right],
};
const prepare = {
  action: 'prepare',
  app_organization_id: organization,
  intent_id: randomUUID(),
  domains: [left, right].sort(),
  effect: policy,
  predecessor_version: 10,
  mutation_digest: 'a'.repeat(64),
};
const pulse = '/internal/authority/readiness/heartbeat';
const hold = UTS_ORGANIZATION_AUTHORITY_HOLD_PATH;

function account(domain: string) {
  const id = randomUUID();
  const email = `${id}@${domain}`;
  return {
    app_user_id: id,
    primary_email: email,
    status: 'active',
    source_version: 1,
    verified_identities: [
      {
        provider: 'github',
        provider_subject: randomUUID(),
        verified_email: email,
        workos_connection_id: null,
        linked_at: new Date().toISOString(),
      },
    ],
    sso_authority: null,
    passkeys: [],
  };
}

function guided() {
  return post(
    UTS_GUIDED_START_PATH,
    {
      intent_id: randomUUID(),
      provider: 'workos',
      expires_at: new Date(Date.now() + 120_000).toISOString(),
      sso_authority: {
        app_organization_id: organization,
        workos_organization_id: provider.workos_organization_id,
      },
    },
    UTS_GUIDED_START_SCOPE
  );
}

await database.connect();
try {
  await database.query('SET ROLE uts_owner');
  await database.query(
    "UPDATE uts.web_authority_readiness SET fresh_until = '-infinity' WHERE environment = 'development'"
  );
  assert.equal((await post(hold, prepare, UTS_ACCOUNT_IMPORT_SCOPE)).status, 403);
  assert.equal((await post(hold, prepare, UTS_AUTHORITY_SCOPE, 'o11y')).status, 403);
  assert.deepEqual(await post(hold, prepare), {
    status: 409,
    body: { outcome: 'refused', error: 'heartbeat_stale' },
  });
  assert.deepEqual(await post(pulse, {}), { status: 200, body: { outcome: 'ready' } });
  const ordinarySync = '/internal/authority/sso-organization';
  assert.equal(
    (
      await post(ordinarySync, {
        ...provider,
        app_organization_id: organization,
        operation_id: prepare.intent_id,
        source_version: 10,
        verified_domains: [left],
      })
    ).status,
    200
  );
  const guidedBefore = await guided();
  assert.equal(guidedBefore.status, 200, JSON.stringify(guidedBefore.body));
  const uncovered = await database.query<{ outcome: string; error: string }>(
    'SELECT outcome, error FROM uts.organization_authority_hold($1, $2, $3)',
    ['development', 'web', { ...prepare, intent_id: randomUUID(), domains: [left] }]
  );
  assert.deepEqual(uncovered.rows, [{ outcome: 'refused', error: 'effect_mismatch' }]);
  const prepared = await post(hold, prepare);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
  const receipt = OrganizationAuthorityHoldAnswerSchema.parse(prepared.body);
  assert.equal(receipt.outcome, 'prepared');
  const { batch_digest } = receipt;
  const operation = await database.query<{ operation_id: string }>(
    'SELECT operation_id FROM uts.web_organization_authority_holds WHERE intent_id = $1',
    [prepare.intent_id]
  );
  assert.notEqual(operation.rows[0]?.operation_id, prepare.intent_id);
  assert.deepEqual(await guided(), { status: 409, body: { status: 'denied' } });
  const outside = account('outside-reserved-scope.example.test');
  const workosId = provider.workos_connection_ids[0];
  assert(workosId);
  const outsideResult = await post(
    UTS_ACCOUNT_IMPORT_PATH,
    {
      ...outside,
      sso_authority: {
        app_organization_id: organization,
        workos_organization_id: provider.workos_organization_id,
        workos_connection_id: workosId,
        role: 'member',
      },
      verified_identities: [
        ...outside.verified_identities,
        {
          provider: 'workos',
          provider_subject: randomUUID(),
          verified_email: null,
          workos_connection_id: workosId,
          linked_at: new Date().toISOString(),
        },
      ],
    },
    UTS_ACCOUNT_IMPORT_SCOPE
  );
  assert.equal(outsideResult.status, 503, JSON.stringify(outsideResult.body));
  assert.deepEqual(
    (await database.query('SELECT id FROM uts.accounts WHERE id = $1', [outside.app_user_id])).rows,
    []
  );
  const reference = {
    app_organization_id: organization,
    intent_id: prepare.intent_id,
    batch_digest,
  };
  assert.equal((await post(hold, { ...prepare, intent_id: randomUUID() })).status, 409);
  assert.equal(
    (
      await post(ordinarySync, {
        ...provider,
        app_organization_id: organization,
        operation_id: randomUUID(),
        source_version: 11,
        verified_domains: [right],
      })
    ).status,
    409
  );
  assert.equal(
    (await post(hold, { ...prepare, app_organization_id: randomUUID(), intent_id: randomUUID() }))
      .status,
    409
  );
  for (const domain of [left, right]) {
    assert.equal(
      (await post(UTS_ACCOUNT_IMPORT_PATH, account(domain), UTS_ACCOUNT_IMPORT_SCOPE)).status,
      503
    );
  }
  assert.equal(
    (
      await post(
        UTS_ACCOUNT_IMPORT_PATH,
        account('unrelated.example.test'),
        UTS_ACCOUNT_IMPORT_SCOPE
      )
    ).status,
    200
  );
  assert.equal(
    (
      await post(hold, {
        ...reference,
        action: 'commit',
        effect: {
          ...policy,
          workos_organization_id: 'org_other',
          workos_connection_ids: ['conn_other'],
        },
      })
    ).status,
    400
  );
  await database.query(
    "UPDATE uts.web_authority_readiness SET fresh_until = '-infinity' WHERE environment = 'development'"
  );
  assert.equal(
    OrganizationAuthorityHoldAnswerSchema.parse(
      (
        await post(hold, {
          action: 'status',
          app_organization_id: organization,
          intent_id: prepare.intent_id,
        })
      ).body
    ).outcome,
    'prepared'
  );
  const subject = account('subject.example.test').app_user_id;
  assert.deepEqual(
    await post(UTS_AUTHORITY_HOLD_PATH_PREFIX + 'prepare', {
      subject,
      intent_id: randomUUID(),
      predecessor_version: 1,
      mutation_digest: 'b'.repeat(64),
      effects: [
        {
          kind: 'revoke',
          body: {
            operation_id: randomUUID(),
            subject,
            source_version: 2,
            actor,
            reason: 'access_block',
          },
        },
      ],
    }),
    { status: 409, body: { outcome: 'refused', error: 'heartbeat_stale' } }
  );
  const commit = { ...reference, action: 'commit' };
  const committed = await post(hold, commit);
  assert.deepEqual(committed, { status: 200, body: { ...reference, outcome: 'committed' } });
  assert.deepEqual(await post(hold, commit), committed);
  assert.equal(
    (await post(hold, { ...commit, effect: { ...policy, verified_domains: [left] } })).status,
    400
  );
  assert.deepEqual(
    (
      await database.query(
        'SELECT domain, event_version::int AS version FROM uts.sso_domains JOIN uts.org_sso_policies USING (org_id) WHERE org_id = $1',
        [organization]
      )
    ).rows,
    [{ domain: right, version: 11 }]
  );
  assert.deepEqual(
    (
      await database.query(
        `SELECT workos_organization_id, workos_connection_id FROM uts.sso_connections WHERE org_id = $1 AND status = 'active'`,
        [organization]
      )
    ).rows,
    [
      {
        workos_organization_id: policy.workos_organization_id,
        workos_connection_id: policy.workos_connection_ids[0],
      },
    ]
  );
  const guidedAfter = await guided();
  assert.equal(guidedAfter.status, 200, JSON.stringify(guidedAfter.body));
  assert.deepEqual(
    (
      await database.query(
        'SELECT domain FROM uts.web_organization_authority_domains WHERE intent_id = $1',
        [prepare.intent_id]
      )
    ).rows,
    []
  );
  assert.equal((await post(pulse, {})).status, 200);
  assert.equal(
    (await post(UTS_ACCOUNT_IMPORT_PATH, account(left), UTS_ACCOUNT_IMPORT_SCOPE)).status,
    200
  );
  console.log(
    'PASS signed organization reservations: stale and overlapping prepares refused, both domains fenced, unrelated import allowed, exact commit durable after heartbeat loss'
  );
} finally {
  await database.end();
}
