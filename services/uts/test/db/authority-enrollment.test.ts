import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import {
  type AuthorityEnrollmentCheckpoint,
  AuthorityBootstrapReceiptSchema,
  UTS_AUTHORITY_BOOTSTRAP_PATH,
  type AuthorityBootstrapRequest,
  bootstrapReceiptDigest,
  UTS_AUTHORITY_BOOTSTRAP_SCOPE,
  UTS_ACCOUNT_CHECK_SCOPE,
  UTS_AUTHORITY_ENROLLMENT_PATH,
  UTS_AUTHORITY_SCOPE,
} from '@kilocode/uts-contracts';
import { type JWK, SignJWT, exportJWK, generateKeyPair } from 'jose';
import type pg from 'pg';
import { unstable_startWorker } from 'wrangler';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { TestDatabase, sqlStateOf } from './harness';
import { renewReadiness } from './readiness';

const epoch = randomUUID();
const org = randomUUID();
const plain = randomUUID();
const enterprise = randomUUID();
const absent = randomUUID();
const absentWithMembershipReceipt = randomUUID();
const orphan = randomUUID();
const held = randomUUID();
const blocked = randomUUID();
const deleted = randomUUID();
const oldImport = randomUUID();
const pendingMailbox = randomUUID();
const newerMembership = randomUUID();
const rosterOverflow = randomUUID();
const outOfCohort = randomUUID();
const absentOutsideCohort = randomUUID();
const originalEpochSubject = randomUUID();
const subjects = [
  plain,
  enterprise,
  absent,
  absentWithMembershipReceipt,
  orphan,
  held,
  blocked,
  deleted,
  oldImport,
  pendingMailbox,
  newerMembership,
  rosterOverflow,
  originalEpochSubject,
];
const version = 8;
const connections = ['conn_a', 'conn_z'];
const domains = ['example.test', 'outside.test'];
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const emptyDigest = digest([]);
const checkpoint = (subject: string): AuthorityEnrollmentCheckpoint => ({
  epoch,
  subject,
  sourceVersion: version,
  membershipDigest: emptyDigest,
  policyDigest: digest(['unmanaged.test', []]),
});
const memberCheckpoint = {
  ...checkpoint(enterprise),
  membershipDigest: digest([[org, 'member']]),
  policyDigest: digest(['example.test', [[org, 6, 'org_exact', 'required', connections, domains]]]),
};

function absentRequest(
  subject: string,
  epochId = epoch,
  issuedAt = Date.now()
): AuthorityBootstrapRequest {
  return {
    ...checkpoint(subject),
    epoch: epochId,
    environment: 'production',
    requestId: randomUUID(),
    issuedAt,
    mailboxDomain: 'unmanaged.test',
    memberships: [],
    policies: [],
  };
}

async function recordBootstrap(client: pg.Client, request: AuthorityBootstrapRequest) {
  const { mailboxDomain, memberships, policies, ...binding } = request;
  const body = {
    ...binding,
    kind: 'web_authority_bootstrap_v1' as const,
    expiresAt: request.issuedAt + 15_000,
  };
  const receipt = { ...body, receiptDigest: await bootstrapReceiptDigest(body) };
  const { rows } = await client.query<{ recorded: boolean }>(
    'SELECT uts.record_web_authority_bootstrap($1, $2, $3, $4) AS recorded',
    [JSON.stringify(receipt), mailboxDomain, JSON.stringify(memberships), JSON.stringify(policies)]
  );
  return rows[0]?.recorded;
}

async function seedReceiptSlots(count: number, ageSeconds: number) {
  await owner.query(
    `
    INSERT INTO uts.web_authority_bootstrap_receipts
      (environment, subject, epoch, source_version, request_id, issued_at, expires_at,
       membership_digest, policy_digest, receipt_digest)
    SELECT 'production', 'slot-fixture-' || n, $3, 1, gen_random_uuid(),
      statement_timestamp() - ($2::int * interval '1 second'),
      statement_timestamp() - ($2::int * interval '1 second') + interval '15 seconds',
      sha256(''::bytea), sha256(''::bytea), sha256(''::bytea)
    FROM generate_series(1, $1::int) AS n`,
    [count, ageSeconds, epoch]
  );
}

async function backendPid(client: pg.Client) {
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return rows[0].pid;
}

async function waiterCount(blockerPid: number, monitor: pg.Client, count: number) {
  await vi.waitFor(
    async () => {
      const waiters = await monitor.query<{ count: number }>(
        `
      SELECT count(*)::int AS count FROM pg_stat_activity
      WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
        [blockerPid]
      );
      expect(waiters.rows[0]?.count).toBe(count);
    },
    { timeout: 2_000, interval: 10 }
  );
}

let db: TestDatabase;
let owner: pg.Client;
let directory: string | undefined;
let worker: { url: Promise<URL>; dispose(): Promise<void> } | undefined;
let base: URL;
let privateKey: CryptoKey;
let publicJwk: JWK;

type Overrides = {
  scope?: string;
  workload?: string;
  environment?: 'production' | 'staging';
  issuer?: string;
  audience?: string;
};
async function token({
  scope = UTS_AUTHORITY_SCOPE,
  workload = 'web',
  environment = 'production',
  issuer = STS_ISSUERS[environment],
  audience = 'uts',
}: Overrides = {}) {
  return new SignJWT({ client_id: workload, req: workload, scope, env: environment })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'enrollment-fixture' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(serviceSubject(workload))
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('60s')
    .sign(privateKey);
}

async function start(cohort: string | undefined, bootstrap = false) {
  if (directory === undefined) throw new Error('missing fixture directory');
  const config = join(directory, 'wrangler.json');
  await writeFile(
    config,
    JSON.stringify({
      name: 'uts-authority-enrollment-fixture',
      main: fileURLToPath(
        new URL('./fixtures/authority-enrollment-worker.ts', import.meta.url).href
      ),
      compatibility_date: '2026-06-10',
      compatibility_flags: ['nodejs_compat'],
      vars: {
        UTS_ENVIRONMENT: 'production',
        DO_JURISDICTION: 'eu',
        PAT_LOOKUP_CONNECTIONS: '2',
        WEBAUTHN_RP_ID: 'example.test',
        WEBAUTHN_ORIGINS: 'https://example.test',
        UTS_AUTHORITY_SYNC_MODE: 'on',
        UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
        UTS_AUTHORITY_HOLD_MODE: 'on',
        UTS_ORGANIZATION_AUTHORITY_HOLD_MODE: 'on',
        UTS_AUTHORITY_BOOTSTRAP_MODE: bootstrap ? 'on' : 'off',
        UTS_WEB_AUTHORITY_CALLERS: 'on',
        UTS_AUTHORITY_ENROLLMENT_COHORT: cohort,
        TEST_STS_JWK: publicJwk,
      },
      hyperdrive: [
        {
          binding: 'IDENTITY_STORE',
          id: '00000000000000000000000000000001',
        },
      ],
    }),
    { mode: 0o600 }
  );
  const runtime = await unstable_startWorker({
    config,
    dev: {
      remote: false,
      persist: false,
      server: { hostname: '127.0.0.1', port: 0 },
      inspector: false,
      watch: false,
      logLevel: 'error',
    },
  });
  return runtime;
}

async function post(
  body: unknown,
  auth: string | null = null,
  target = base,
  trailingBytes = 0,
  path = UTS_AUTHORITY_ENROLLMENT_PATH
) {
  const response = await fetch(new URL(path, target).href, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
    },
    body: JSON.stringify(body) + ' '.repeat(trailingBytes),
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  expect(response.headers.get('cache-control')).toBe('no-store');
  return { status: response.status, body: await response.json() };
}

async function importAccount(
  subject: string,
  options: { workos?: boolean; status?: 'blocked'; email?: string } = {}
) {
  const email = options.email ?? `${subject}@${options.workos ? 'example.test' : 'unmanaged.test'}`;
  const imported = await owner.query(
    `SELECT * FROM uts.import_account('production', 'web', $1, $2, $3, $4, $5, '[]', 'example.test', $6)`,
    [
      subject,
      email,
      options.status ?? 'active',
      JSON.stringify([
        {
          provider: options.workos ? 'workos' : 'github',
          provider_subject: subject,
          verified_email: email,
          workos_connection_id: options.workos ? connections[0] : null,
          linked_at: '2026-01-01T00:00:00Z',
        },
      ]),
      options.workos
        ? JSON.stringify({
            app_organization_id: org,
            workos_organization_id: 'org_exact',
            workos_connection_id: connections[0],
            role: 'member',
          })
        : null,
      version,
    ]
  );
  expect(imported.rows).toEqual([{ outcome: 'imported', error: null }]);
}

beforeAll(async () => {
  db = await TestDatabase.create();
  vi.stubEnv('CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_IDENTITY_STORE', db.url('uts_app_a'));
  owner = await db.connectAsOwner();
  const synced = await owner.query(
    `SELECT * FROM uts.sync_sso_organization('production', $1, $2, 'org_exact', $3, $4, 'required', 'fixture', 'web', 6)`,
    [randomUUID(), org, connections.toReversed(), domains.toReversed()]
  );
  expect(synced.rows).toEqual([{ outcome: 'applied', error: null }]);
  await importAccount(plain);
  await importAccount(enterprise, { workos: true });
  await importAccount(held);
  await importAccount(blocked, { status: 'blocked' });
  await importAccount(oldImport);
  await importAccount(pendingMailbox);
  await importAccount(newerMembership);
  await importAccount(rosterOverflow);
  await owner.query(
    `INSERT INTO uts.org_memberships (org_id, account_id, role, status, removed_at, event_version)
    SELECT gen_random_uuid(), $1, 'member', 'removed', now(), $2 FROM generate_series(1, 65)`,
    [rosterOverflow, version]
  );
  await importAccount(orphan, { email: `${orphan}@example.test` });
  await importAccount(outOfCohort);
  await owner.query('UPDATE uts.accounts SET credential_import_version = NULL WHERE id = $1', [
    oldImport,
  ]);
  await owner.query(
    'INSERT INTO uts.pending_mailbox_moves (subject, primary_email, source_version) VALUES ($1, $2, $3)',
    [pendingMailbox, `${pendingMailbox}@moved.test`, version + 1]
  );
  await owner.query(
    `SELECT * FROM uts.apply_subject_operation('production', $1, 'revoke', $2, 'account_deleted', 'fixture', 'web', $3)`,
    [randomUUID(), deleted, version]
  );
  await owner.query(
    `SELECT * FROM uts.sync_org_membership('production', $1, $2, $3, 'member', 'fixture', 'web', $4)`,
    [randomUUID(), newerMembership, org, version + 1]
  );
  const absentMembership = await owner.query(
    `SELECT * FROM uts.sync_org_membership('production', $1, $2, $3, 'member', 'fixture', 'web', $4)`,
    [randomUUID(), absentWithMembershipReceipt, org, version]
  );
  expect(absentMembership.rows).toEqual([{ outcome: 'no_subject', feed_entries: [] }]);
  await renewReadiness(owner, 'production');
  await owner.query(`SELECT * FROM uts.prepare_authority_hold('production','web',$1,$2,$3,$4,$5)`, [
    randomUUID(),
    held,
    version,
    'a'.repeat(64),
    JSON.stringify([
      {
        kind: 'email',
        body: {
          operation_id: randomUUID(),
          source_version: version + 1,
          subject: held,
          primary_email: `${held}@moved.test`,
          actor: 'fixture',
        },
      },
    ]),
  ]);
  const signer = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  privateKey = signer.privateKey;
  publicJwk = {
    ...(await exportJWK(signer.publicKey)),
    kid: 'enrollment-fixture',
    alg: 'EdDSA',
    use: 'sig',
  };
  directory = await mkdtemp(join(tmpdir(), 'uts-enrollment-fixture-'));
  worker = await start(JSON.stringify({ epoch, subjects }), true);
  base = await worker.url;
  expect(base.hostname).toBe('127.0.0.1');
}, 60_000);

afterAll(async () => {
  try {
    await worker?.dispose();
  } finally {
    vi.unstubAllEnvs();
    await db?.drop();
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
});

async function storeSnapshot() {
  const { rows } = await owner.query(`
    SELECT ARRAY[
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM uts.accounts AS a),
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.id) FROM uts.sign_in_methods AS m),
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM uts.browser_sessions AS s),
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM uts.device_sessions AS s),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.org_id, a.account_id) FROM uts.org_memberships AS a),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.org_id) FROM uts.org_sso_policies AS a),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.intent_id) FROM uts.authority_holds AS a),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.event_id) FROM uts.audit_events AS a),
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.environment) FROM uts.web_authority_readiness AS a)
    ] AS durable
  `);
  return digest(rows);
}

it('attests only the exact committed primary versions and full organization authority through signed loopback HTTP; no writes', async () => {
  const before = await storeSnapshot();
  const auth = await token();
  const refused = { status: 409, body: { error: 'checkpoint_not_attested' } };
  expect(await post(checkpoint(plain), auth)).toEqual({ status: 200, body: checkpoint(plain) });
  expect(await post(memberCheckpoint, auth)).toEqual({ status: 200, body: memberCheckpoint });
  for (const subject of [
    absent,
    absentWithMembershipReceipt,
    held,
    blocked,
    deleted,
    oldImport,
    pendingMailbox,
    rosterOverflow,
    outOfCohort,
  ]) {
    expect(await post(checkpoint(subject), auth)).toEqual(refused);
  }
  for (const body of [
    { ...memberCheckpoint, sourceVersion: version - 1 },
    { ...memberCheckpoint, sourceVersion: version + 1 },
    { ...memberCheckpoint, membershipDigest: emptyDigest },
    { ...memberCheckpoint, policyDigest: emptyDigest },
    { ...memberCheckpoint, epoch: randomUUID() },
  ])
    expect(await post(body, auth)).toEqual(refused);
  expect(
    await post({ ...checkpoint(orphan), policyDigest: digest(['example.test', []]) }, auth)
  ).toEqual(refused);
  expect(
    await post(
      {
        ...memberCheckpoint,
        subject: newerMembership,
        policyDigest: digest([
          'unmanaged.test',
          [[org, 6, 'org_exact', 'required', connections, domains]],
        ]),
      },
      auth
    )
  ).toEqual(refused);
  expect(await storeSnapshot()).toBe(before);
});

it('rejects unsigned, cross-scope/workload/environment/audience and caller-supplied facts', async () => {
  expect((await post(memberCheckpoint)).status).toBe(401);
  expect(
    (await post(memberCheckpoint, await token({ scope: UTS_ACCOUNT_CHECK_SCOPE }))).status
  ).toBe(403);
  expect((await post(memberCheckpoint, await token({ workload: 'o11y' }))).status).toBe(403);
  expect(
    (
      await post(
        memberCheckpoint,
        await token({ environment: 'staging', issuer: STS_ISSUERS.production })
      )
    ).status
  ).toBe(401);
  expect((await post(memberCheckpoint, await token({ audience: 'uts-feed' }))).status).toBe(403);
  const auth = await token();
  expect((await post({ ...memberCheckpoint, sourceStatus: 'active' }, auth)).status).toBe(400);
  expect((await post({ ...memberCheckpoint, subject: `uts_${'a'.repeat(26)}` }, auth)).status).toBe(
    400
  );
  expect((await post(memberCheckpoint, auth, base, 4096)).status).toBe(400);
});

it('is off without a receiver-side cohort', async () => {
  const disabled = await start(undefined);
  try {
    const result = await post(checkpoint(plain), await token(), await disabled.url);
    expect(result.status).toBe(404);
  } finally {
    await disabled.dispose();
  }
}, 30_000);

it('sees one committed snapshot and never blesses equal-version authority changes, incomplete policy or ambiguous mapping', async () => {
  const auth = await token();
  await owner.query('BEGIN');
  try {
    await owner.query(
      `UPDATE uts.org_sso_policies SET enforcement = 'optional' WHERE org_id = $1`,
      [org]
    );
    expect((await post(memberCheckpoint, auth)).status).toBe(200);
    await owner.query('COMMIT');
    expect((await post(memberCheckpoint, auth)).status).toBe(409);
  } finally {
    await owner.query('ROLLBACK');
    await owner.query(
      `UPDATE uts.org_sso_policies SET enforcement = 'required' WHERE org_id = $1`,
      [org]
    );
  }
  await owner.query(`UPDATE uts.accounts SET primary_email = $2 WHERE id = $1`, [
    enterprise,
    `${enterprise}@unmanaged.test`,
  ]);
  try {
    expect((await post(memberCheckpoint, auth)).status).toBe(409);
  } finally {
    await owner.query(`UPDATE uts.accounts SET primary_email = $2 WHERE id = $1`, [
      enterprise,
      `${enterprise}@example.test`,
    ]);
  }
  await owner.query('DELETE FROM uts.org_sso_policies WHERE org_id = $1', [org]);
  try {
    expect((await post(memberCheckpoint, auth)).status).toBe(409);
  } finally {
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 6)`,
      [org]
    );
  }
  await owner.query(
    `INSERT INTO uts.sso_connections (org_id, workos_connection_id, workos_organization_id) VALUES ($1, 'conn_ambiguous', 'org_exact')`,
    [randomUUID()]
  );
  try {
    expect((await post(memberCheckpoint, auth)).status).toBe(409);
  } finally {
    await owner.query(
      `DELETE FROM uts.sso_connections WHERE workos_connection_id = 'conn_ambiguous'`
    );
  }
  expect((await post(memberCheckpoint, auth)).status).toBe(200);
});

it('records only bounded non-authenticating evidence for absent subjects and never attests them as imports', async () => {
  const before = await storeSnapshot();
  const auth = await token({ scope: UTS_AUTHORITY_BOOTSTRAP_SCOPE });
  const bootstrap = {
    ...memberCheckpoint,
    subject: absent,
    environment: 'production',
    issuedAt: Date.now(),
    requestId: randomUUID(),
    mailboxDomain: 'example.test',
    memberships: [[org, 'member']],
    policies: [[org, 6, 'org_exact', 'required', connections, domains]],
  };
  const invoke = (body: unknown, bearer: string | null = auth) =>
    post(body, bearer, base, 0, UTS_AUTHORITY_BOOTSTRAP_PATH);
  expect((await invoke(bootstrap, null)).status).toBe(401);
  for (const scope of [UTS_AUTHORITY_SCOPE, UTS_ACCOUNT_CHECK_SCOPE, 'uts:accounts.import']) {
    expect((await invoke(bootstrap, await token({ scope }))).status).toBe(403);
  }
  expect(
    (
      await invoke(
        bootstrap,
        await token({ scope: UTS_AUTHORITY_BOOTSTRAP_SCOPE, workload: 'o11y' })
      )
    ).status
  ).toBe(403);
  for (const refused of [
    { ...bootstrap, subject: enterprise },
    { ...bootstrap, subject: deleted },
    { ...bootstrap, subject: absentOutsideCohort },
    { ...bootstrap, epoch: randomUUID() },
    { ...bootstrap, issuedAt: Date.now() - 15_001 },
    { ...bootstrap, policies: [], policyDigest: digest(['example.test', []]) },
    {
      ...bootstrap,
      policies: [[org, 7, 'org_exact', 'required', connections, domains]],
      policyDigest: digest([
        'example.test',
        [[org, 7, 'org_exact', 'required', connections, domains]],
      ]),
    },
  ])
    expect((await invoke(refused)).status).toBe(409);

  const recorded = await invoke(bootstrap);
  expect(recorded.status).toBe(200);
  const receipt = AuthorityBootstrapReceiptSchema.parse(recorded.body);
  expect(receipt.expiresAt - receipt.issuedAt).toBe(15_000);
  expect(await invoke(bootstrap)).toEqual(recorded);
  expect((await invoke({ ...bootstrap, requestId: randomUUID() })).status).toBe(409);
  expect((await post({ ...memberCheckpoint, subject: absent }, await token())).status).toBe(409);
  expect(await storeSnapshot()).toBe(before);

  const read = await owner.query(
    "SELECT subject, encode(receipt_digest, 'hex') AS digest FROM uts.web_authority_bootstrap_receipts"
  );
  expect(read.rows).toEqual([{ subject: absent, digest: receipt.receiptDigest }]);
  await owner.query(
    `SELECT * FROM uts.apply_subject_operation('production', $1, 'revoke', $2, 'account_deleted', 'fixture', 'web', $3)`,
    [randomUUID(), absent, version + 1]
  );
  expect((await owner.query('SELECT 1 FROM uts.web_authority_bootstrap_receipts')).rowCount).toBe(
    0
  );
  expect((await invoke(bootstrap)).status).toBe(409);
});

it('fences a different app organization from changing the same WorkOS mapping after validation', async () => {
  const source = await db.connect('uts_app_a');
  const sourcePid = await backendPid(source);
  const writer = await db.connectAsOwner();
  const monitor = await db.connectAsOwner();
  const subject = randomUUID();
  const otherOrg = randomUUID();
  const request: AuthorityBootstrapRequest = {
    ...absentRequest(subject),
    mailboxDomain: 'example.test',
    memberships: [[org, 'member']],
    policies: [[org, 6, 'org_exact', 'required', connections, domains]],
    membershipDigest: memberCheckpoint.membershipDigest,
    policyDigest: memberCheckpoint.policyDigest,
  };
  let evidence: Promise<boolean | undefined> | undefined;
  let sync: Promise<pg.QueryResult> | undefined;
  await owner.query('BEGIN');
  try {
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('uts.authority_bootstrap:production', 0))"
    );
    evidence = recordBootstrap(source, request);
    void evidence.catch(() => undefined);
    await waiterCount(await backendPid(owner), monitor, 1);
    sync = writer.query(
      `SELECT * FROM uts.sync_sso_organization('production', $1, $2,
      'org_exact', ARRAY['conn_concurrent'], ARRAY['separate.test'], 'required', 'fixture', 'web', 9)`,
      [randomUUID(), otherOrg]
    );
    void sync.catch(() => undefined);
    await waiterCount(sourcePid, monitor, 1);
    await owner.query('COMMIT');
    await expect(evidence).resolves.toBe(true);
    await expect(sync).resolves.toMatchObject({ rows: [{ outcome: 'applied' }] });
  } finally {
    await owner.query('ROLLBACK');
    await Promise.allSettled([evidence, sync]);
    await owner.query('DELETE FROM uts.web_authority_bootstrap_receipts WHERE subject = $1', [
      subject,
    ]);
    await owner.query('DELETE FROM uts.sso_connections WHERE org_id = $1', [otherOrg]);
    await owner.query('DELETE FROM uts.sso_domains WHERE org_id = $1', [otherOrg]);
    await owner.query('DELETE FROM uts.org_sso_policies WHERE org_id = $1', [otherOrg]);
  }
});

it('sharply bounds concurrent signed bootstrap requests across different epochs with one slot left', async () => {
  const otherEpoch = randomUUID();
  const otherSubject = randomUUID();
  const other = await start(JSON.stringify({ epoch: otherEpoch, subjects: [otherSubject] }), true);
  const otherBase = await other.url;
  const bearer = await token({ scope: UTS_AUTHORITY_BOOTSTRAP_SCOPE });
  const monitor = await db.connectAsOwner();
  let results: Promise<{ status: number; body: unknown }[]> | undefined;
  try {
    await seedReceiptSlots(63, 0);
    await owner.query('BEGIN');
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('uts.authority_bootstrap:production', 0))"
    );
    results = Promise.all([
      post(absentRequest(originalEpochSubject), bearer, base, 0, UTS_AUTHORITY_BOOTSTRAP_PATH),
      post(
        absentRequest(otherSubject, otherEpoch),
        bearer,
        otherBase,
        0,
        UTS_AUTHORITY_BOOTSTRAP_PATH
      ),
    ]);
    void results.catch(() => undefined);
    await waiterCount(await backendPid(owner), monitor, 2);
    await owner.query('COMMIT');
    expect((await results).map(row => row.status).sort()).toEqual([200, 409]);
    expect(
      (await owner.query('SELECT count(*)::int AS count FROM uts.web_authority_bootstrap_receipts'))
        .rows
    ).toEqual([{ count: 64 }]);
  } finally {
    await owner.query('ROLLBACK');
    await results?.catch(() => undefined);
    await other.dispose();
    await owner.query('DELETE FROM uts.web_authority_bootstrap_receipts');
  }
});

it('rolls back a write that crosses the deadline inside PostgreSQL', async () => {
  const subject = randomUUID();
  await owner.query(`CREATE FUNCTION uts.fixture_wait_for_expiry() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN
      RAISE NOTICE 'expiry fixture reached the write';
      PERFORM pg_sleep_until(NEW.expires_at);
      RETURN NULL;
    END $$;
    CREATE TRIGGER fixture_wait_for_expiry AFTER INSERT ON uts.web_authority_bootstrap_receipts
    FOR EACH ROW EXECUTE FUNCTION uts.fixture_wait_for_expiry()`);
  const client = await db.connect('uts_app_b');
  await client.query('SET client_min_messages TO notice');
  let reached = false;
  client.on('notice', notice => {
    if (notice.message === 'expiry fixture reached the write') reached = true;
  });
  try {
    expect(await recordBootstrap(client, absentRequest(subject, epoch, Date.now() - 14_000))).toBe(
      false
    );
    expect(reached).toBe(true);
    expect(
      (
        await owner.query('SELECT FROM uts.web_authority_bootstrap_receipts WHERE subject = $1', [
          subject,
        ])
      ).rowCount
    ).toBe(0);
  } finally {
    await owner.query(
      'DROP TRIGGER fixture_wait_for_expiry ON uts.web_authority_bootstrap_receipts'
    );
    await owner.query('DROP FUNCTION uts.fixture_wait_for_expiry()');
  }
});

it('reclaims expired bootstrap receipts in bounded batches without removing live receipts', async () => {
  const subject = randomUUID();
  expect(await recordBootstrap(await db.connect('uts_app_b'), absentRequest(subject))).toBe(true);
  await seedReceiptSlots(5001, 20);
  const cleanup = () =>
    owner.query(`SELECT deleted FROM uts.maintain_subject_operation_rows()
    WHERE kind = 'web_authority_bootstrap_receipts'`);
  expect((await cleanup()).rows).toEqual([{ deleted: 5000 }]);
  expect((await cleanup()).rows).toEqual([{ deleted: 1 }]);
  expect(
    (await owner.query('SELECT subject FROM uts.web_authority_bootstrap_receipts')).rows
  ).toEqual([{ subject }]);
});

it('leaves bootstrap off with the same authorized checkpoint cohort', async () => {
  const disabled = await start(JSON.stringify({ epoch, subjects }));
  try {
    expect(
      (
        await post(
          {},
          await token({ scope: UTS_AUTHORITY_BOOTSTRAP_SCOPE }),
          await disabled.url,
          0,
          UTS_AUTHORITY_BOOTSTRAP_PATH
        )
      ).status
    ).toBe(404);
  } finally {
    await disabled.dispose();
  }
}, 30_000);

it('grants only the stable checkpoint to either app login, not raw held state or execute to other runtime roles', async () => {
  const query = 'SELECT * FROM uts.web_authority_enrollment_checkpoint($1, $2)';
  for (const role of ['uts_app_a', 'uts_app_b'] as const) {
    const caller = await db.connect(role);
    await caller.query('BEGIN READ ONLY');
    expect((await caller.query(query, [enterprise, version])).rowCount).toBe(1);
    await caller.query('ROLLBACK');
    expect(await sqlStateOf(() => caller.query('SELECT * FROM uts.authority_holds'))).toBe('42501');
  }
  for (const role of ['uts_reader_a', 'uts_reader_b', 'uts_pat_a', 'uts_pat_b'] as const) {
    const caller = await db.connect(role);
    expect(await sqlStateOf(() => caller.query(query, [enterprise, version]))).toBe('42501');
  }
  const { rows } = await owner.query(`SELECT prosecdef, provolatile, proconfig,
      EXISTS (SELECT 1 FROM aclexplode(proacl) WHERE grantee = 0) AS public_execute
    FROM pg_proc WHERE oid = 'uts.web_authority_enrollment_checkpoint(text,bigint)'::regprocedure`);
  expect(rows).toEqual([
    {
      prosecdef: true,
      provolatile: 's',
      proconfig: ['search_path=pg_catalog, pg_temp'],
      public_execute: false,
    },
  ]);
});
