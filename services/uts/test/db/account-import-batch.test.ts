import { randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import {
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  accountImportSnapshotDigest,
  type AccountImportEnrollment,
  type AccountImportRequest,
  type AuthorityHoldReference,
  type CredentialRemovalRequest,
  UTS_ACCOUNT_IMPORT_BATCH_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_IMPORT_ADMISSION_PATH,
  UTS_AUTHORITY_IMPORT_RECEIPT_PATH,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  validateAccountImportBatchAnswer,
} from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { IdentityStore, IdentityStoreError } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { BULK_HEARTBEAT_PATH, bulkReadinessDeps } from '../../src/subjects/bulk-readiness';
import { enrollmentImportHandler } from '../../src/subjects/enrollment-import';
import { importContinuityFor, type ImportContinuity } from '../../src/subjects/import-continuity';
import { handleInternalRequest, type InternalDeps } from '../../src/subjects/routes';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase } from './harness';

const environment = 'production';
const workload = 'web';
const actor = 'system:batch-test';
const path = UTS_ACCOUNT_IMPORT_BATCH_PATH;
const config: UtsConfig = {
  environment,
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.fixture.invalid', origins: ['https://app.fixture.invalid'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
  guidedMigration: { webOrigin: 'https://app.fixture.invalid' },
  extensionReleaseClient: false,
};
const waiters: Promise<unknown>[] = [];
const context: ExecutionContext = {
  waitUntil(promise) {
    waiters.push(promise);
  },
  passThroughOnException() {},
  props: {},
};
const kid = 'batch-fixture';
let privateKey: CryptoKey;
const epoch = randomUUID();
let env: Env;
let continuity: ImportContinuity;
let db: TestDatabase;
let owner: pg.Client;
let observer: pg.Client;
let deps: InternalDeps;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  observer = await db.connectAsOwner();
  const appUrl = new URL(db.url('uts_app_a'));
  appUrl.searchParams.set('application_name', 'd182-batch-fixture');
  env = {
    IDENTITY_STORE: { connectionString: appUrl.href },
    UTS_AUTHORITY_SYNC_MODE: 'on',
    UTS_CREDENTIAL_REMOVAL_SYNC_MODE: 'on',
    UTS_AUTHORITY_HOLD_MODE: 'on',
    UTS_ORGANIZATION_AUTHORITY_HOLD_MODE: 'on',
    UTS_WEB_AUTHORITY_CALLERS: 'on',
    UTS_ACCOUNT_IMPORT_BULK_RECEIVER: 'on',
    UTS_ACCOUNT_IMPORT_BATCH_RECEIVER: 'on',
    UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS: 'openai',
  } as Env;
  continuity = importContinuityFor(env, config, async () => {
    throw new Error('fixture has no portable production provider registration');
  });
  const bulk = bulkReadinessDeps(env, config, context, continuity);
  if (!bulk) throw new Error('bulk fixture did not qualify');
  const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  privateKey = keys.privateKey;
  const jwk = { ...(await exportJWK(keys.publicKey)), kid, alg: 'EdDSA', use: 'sig' };
  deps = {
    authoritySyncEnabled: true,
    credentialRemovalEnabled: true,
    authorityHoldEnabled: true,
    bulkRequested: true,
    batchRequested: true,
    bulk,
    subjects: bulk.subjects,
    serviceTokens: deployedStsCallers(
      config,
      context,
      () => async () => ({ body: { keys: [jwk] }, age: null, oldestAge: null }),
      true
    ).serviceTokens,
    canary: { environment, appUserId: null },
  };
});

afterAll(async () => {
  resetStsCallerVerifier();
  await Promise.allSettled(waiters);
  if (db) await db.drop();
});

function snapshot(
  email = `${randomUUID()}@batch.fixture.invalid`,
  provider: 'github' | 'openai' = 'github'
): AccountImportRequest {
  return {
    app_user_id: randomUUID(),
    primary_email: email,
    verified_identities: [
      {
        provider,
        provider_subject: randomUUID(),
        verified_email: email,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
    status: 'active',
    source_version: 4,
    passkeys: [],
    sso_authority: null,
  };
}

async function signedBody(
  target: string,
  body: BodyInit,
  scope: string,
  options: { caller?: string; signal?: AbortSignal; length?: number } = {}
) {
  const caller = options.caller ?? workload;
  const jwt = await new SignJWT({ client_id: caller, req: caller, scope, env: environment })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
    .setIssuer(STS_ISSUERS.production)
    .setAudience('uts')
    .setSubject(serviceSubject(caller))
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
  const headers = new Headers({
    Authorization: `Bearer ${jwt}`,
    'Content-Type': 'application/json',
  });
  if (options.length !== undefined) headers.set('Content-Length', String(options.length));
  const init = { method: 'POST', body, headers, signal: options.signal, duplex: 'half' };
  return new Request(`https://uts.fixture.invalid${target}`, init);
}

type Receipt = { status: number; retryAfter: string | null; body: unknown };

async function route(request: Request, routeDeps = deps): Promise<Receipt> {
  const result = await handleInternalRequest(request, new URL(request.url).pathname, routeDeps);
  if (!result) throw new Error('expected an internal route response');
  return {
    status: result.status,
    retryAfter: result.headers.get('Retry-After'),
    body: await result.json(),
  };
}

let heartbeatGeneration = 0;
async function pulse() {
  const heartbeat = { accept_by: Date.now() + 10_000, generation: ++heartbeatGeneration };
  expect(
    await route(
      await signedBody(BULK_HEARTBEAT_PATH, JSON.stringify(heartbeat), UTS_AUTHORITY_SCOPE)
    )
  ).toMatchObject({ status: 200, body: { ready: true, ...heartbeat } });
}

type BatchFixtureAccount = AccountImportRequest & { enrollment?: AccountImportEnrollment };

async function admitted(accounts: AccountImportRequest[]) {
  const enrolled = await Promise.all(
    accounts.map(async account => ({
      ...account,
      enrollment: { epoch, snapshotDigest: await accountImportSnapshotDigest(account) },
    }))
  );
  // Seed the receiver's exact reservation at the import boundary. Admission and finalization
  // are exercised separately; this fixture can apply races after the reservation commits.
  await observer.query(
    `
    INSERT INTO uts.web_authority_import_admissions(environment, subject, epoch, source_version,
      request_id, receipt_digest, snapshot_digest, expires_at)
    SELECT $1, item.subject, $2, item.version, $3, decode($4, 'hex'), decode(item.digest, 'hex'),
      clock_timestamp() + interval '15 seconds'
    FROM jsonb_to_recordset($5) AS item(subject text, version bigint, digest text)
    ON CONFLICT (environment, subject) DO UPDATE SET source_version = excluded.source_version,
      snapshot_digest = excluded.snapshot_digest, expires_at = excluded.expires_at
  `,
    [
      environment,
      epoch,
      randomUUID(),
      'a'.repeat(64),
      JSON.stringify(
        enrolled.map(account => ({
          subject: account.app_user_id,
          version: account.source_version,
          digest: account.enrollment.snapshotDigest,
        }))
      ),
    ]
  );
  return enrolled;
}

function cohortEnvironment(accounts: AccountImportRequest[]): Env {
  return {
    ...env,
    UTS_AUTHORITY_ENROLLMENT_COHORT: JSON.stringify({
      epoch,
      subjects: accounts.map(account => account.app_user_id),
    }),
  };
}

async function batch(accounts: BatchFixtureAccount[], signal?: AbortSignal) {
  const bulk = bulkReadinessDeps(cohortEnvironment(accounts), config, context, continuity);
  return route(
    await signedBody(path, JSON.stringify({ accounts }), UTS_ACCOUNT_IMPORT_SCOPE, { signal }),
    { ...deps, bulk }
  );
}

async function present(accounts: AccountImportRequest[]) {
  const result = await observer.query<{ id: string }>(
    'SELECT id FROM uts.accounts WHERE id = ANY($1)',
    [accounts.map(account => account.app_user_id)]
  );
  return result.rows.map(row => row.id);
}

async function waitingForBatch(locker: pg.Client) {
  const {
    rows: [{ pid }],
  } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  await vi.waitFor(
    async () => {
      const result = await observer.query<{ blocked: boolean }>(
        `SELECT $1 = ANY(pg_blocking_pids(pid)) AS blocked FROM pg_stat_activity
       WHERE datname = current_database() AND application_name = 'd182-batch-fixture' AND state = 'active'`,
        [pid]
      );
      expect(result.rows).toEqual([{ blocked: true }]);
    },
    { timeout: 2_500, interval: 10 }
  );
}

it('requires a scoped Web signature, current mailbox/heartbeat qualification and bounded input', async () => {
  const item = snapshot();
  const body = JSON.stringify({ accounts: [item] });
  expect((await route(await signedBody(path, body, UTS_AUTHORITY_SCOPE))).status).toBe(403);
  expect(
    (await route(await signedBody(path, body, UTS_ACCOUNT_IMPORT_SCOPE, { caller: 'o11y' }))).status
  ).toBe(403);
  expect(
    await route(await signedBody(path, body, UTS_ACCOUNT_IMPORT_SCOPE), {
      ...deps,
      batchRequested: false,
    })
  ).toEqual({ status: 503, retryAfter: '30', body: { error: 'bulk_import_not_ready' } });
  expect(
    await route(await signedBody(path, body, UTS_ACCOUNT_IMPORT_SCOPE), {
      ...deps,
      credentialRemovalEnabled: false,
    })
  ).toMatchObject({ status: 503, retryAfter: '30' });
  expect(await batch([item])).toEqual({
    status: 503,
    retryAfter: '30',
    body: { error: 'bulk_import_not_ready' },
  });
  await pulse();
  await owner.query('ALTER TABLE uts.pending_mailbox_moves RENAME TO pending_mailbox_fixture');
  try {
    expect(await batch([item])).toEqual({
      status: 503,
      retryAfter: '30',
      body: { error: 'bulk_import_not_ready' },
    });
  } finally {
    await owner.query('ALTER TABLE uts.pending_mailbox_fixture RENAME TO pending_mailbox_moves');
  }
  expect((await batch([])).status).toBe(400);
  expect((await batch([item, item])).status).toBe(400);
  expect((await batch(Array.from({ length: 51 }, () => snapshot()))).status).toBe(400);
  expect(
    (
      await route(
        await signedBody(path, body, UTS_ACCOUNT_IMPORT_SCOPE, {
          length: ACCOUNT_IMPORT_BATCH_MAX_BYTES + 1,
        })
      )
    ).status
  ).toBe(413);
  const multibyte = 'é'.repeat(ACCOUNT_IMPORT_BATCH_MAX_BYTES / 2);
  expect(
    (
      await route(
        await signedBody(path, `${body}${multibyte}`, UTS_ACCOUNT_IMPORT_SCOPE, { length: 1 })
      )
    ).status
  ).toBe(413);
  expect(await present([item])).toEqual([]);
  const exactly = body.padEnd(ACCOUNT_IMPORT_BATCH_MAX_BYTES);
  expect(await route(await signedBody(path, exactly, UTS_ACCOUNT_IMPORT_SCOPE))).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: item.app_user_id, outcome: 'refused', error: 'enrollment_not_admitted' },
      ],
    },
  });
  expect(await present([item])).toEqual([]);
});
it('reports an unknown outcome when the connection fails after the import committed', async () => {
  await pulse();
  const [account] = await admitted([snapshot()]);
  const receiver = bulkReadinessDeps(cohortEnvironment([account]), config, context, continuity);
  if (!receiver) throw new Error('Missing fixture receiver');
  const bulk: typeof receiver = {
    ...receiver,
    withBatch(signal, work) {
      return receiver.withBatch(signal, connected =>
        work({
          ...connected,
          subjects: fn =>
            connected.subjects(async store => {
              await fn(store);
              throw new IdentityStoreError('retryable', {
                sqlState: undefined,
                constraint: undefined,
                table: undefined,
                systemCode: 'ECONNRESET',
              });
            }),
        })
      );
    },
  };
  expect(
    await route(
      await signedBody(path, JSON.stringify({ accounts: [account] }), UTS_ACCOUNT_IMPORT_SCOPE),
      { ...deps, bulk }
    )
  ).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: account.app_user_id, outcome: 'retry_later', error: 'item_unavailable' },
      ],
    },
  });
  expect(await present([account])).toEqual([account.app_user_id]);
});

it('reports an unstarted import during a provider continuity outage and accepts the same retry after recovery', async () => {
  await pulse();
  const [account] = await admitted([snapshot()]);
  const bulk = bulkReadinessDeps(cohortEnvironment([account]), config, context, {
    ...continuity,
    admits: async () => 'unavailable',
  });
  expect(
    await route(
      await signedBody(path, JSON.stringify({ accounts: [account] }), UTS_ACCOUNT_IMPORT_SCOPE),
      { ...deps, bulk }
    )
  ).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: account.app_user_id, outcome: 'retry_later', error: 'item_not_started' },
      ],
    },
  });
  expect(await present([account])).toEqual([]);
  expect(await batch([account])).toMatchObject({
    status: 200,
    body: { results: [{ app_user_id: account.app_user_id, outcome: 'imported' }] },
  });
  expect(await present([account])).toEqual([account.app_user_id]);
});

it('serves a full-width import receipt to Web and distinguishes a missing record from a disabled route', async () => {
  const item = { ...snapshot(), source_version: 1_790_000_000_001 };
  const [enrolled] = await admitted([item]);
  const body = JSON.stringify({ subject: item.app_user_id });
  const receiptDeps = {
    ...deps,
    importEnrollment: enrollmentImportHandler(cohortEnvironment([item]), context, config),
  };
  expect(
    (
      await route(
        await signedBody(UTS_AUTHORITY_IMPORT_RECEIPT_PATH, body, UTS_ACCOUNT_IMPORT_SCOPE, {
          caller: 'o11y',
        }),
        receiptDeps
      )
    ).status
  ).toBe(403);
  expect(
    await route(
      await signedBody(UTS_AUTHORITY_IMPORT_RECEIPT_PATH, body, UTS_ACCOUNT_IMPORT_SCOPE),
      receiptDeps
    )
  ).toMatchObject({
    status: 200,
    body: {
      kind: 'present',
      receipt: {
        subject: item.app_user_id,
        epoch,
        sourceVersion: item.source_version,
        snapshotDigest: enrolled.enrollment.snapshotDigest,
        applied: false,
      },
    },
  });
  const missing = JSON.stringify({ subject: randomUUID() });
  expect(
    await route(
      await signedBody(UTS_AUTHORITY_IMPORT_RECEIPT_PATH, missing, UTS_ACCOUNT_IMPORT_SCOPE),
      receiptDeps
    )
  ).toMatchObject({ status: 200, body: { kind: 'absent' } });
  expect(
    await handleInternalRequest(
      await signedBody(UTS_AUTHORITY_IMPORT_RECEIPT_PATH, missing, UTS_ACCOUNT_IMPORT_SCOPE),
      UTS_AUTHORITY_IMPORT_RECEIPT_PATH,
      deps
    )
  ).toBeNull();
});

it('refuses an unadmitted single import while Gate 3 is on', async () => {
  await pulse();
  const item = snapshot();
  expect(
    await route(
      await signedBody(UTS_ACCOUNT_IMPORT_PATH, JSON.stringify(item), UTS_ACCOUNT_IMPORT_SCOPE)
    )
  ).toEqual({ status: 403, retryAfter: null, body: { error: 'batch_required' } });
  expect(await present([item])).toEqual([]);
});

it('refuses absent, expired, wrong-epoch, wrong-version and tampered reservations without affecting an admitted sibling', async () => {
  await pulse();
  const unreserved = snapshot();
  const [expired, wrongEpoch, wrongVersion, tampered, fresh] = await admitted(
    Array.from({ length: 5 }, () => snapshot())
  );
  await owner.query(
    'UPDATE uts.web_authority_import_admissions SET expires_at = clock_timestamp() WHERE subject = $1',
    [expired.app_user_id]
  );
  const { enrollment: _, ...wrongVersionSnapshot } = wrongVersion;
  const changedVersion = { ...wrongVersionSnapshot, source_version: 6 };
  const accounts = [
    {
      ...unreserved,
      enrollment: { epoch, snapshotDigest: await accountImportSnapshotDigest(unreserved) },
    },
    expired,
    { ...wrongEpoch, enrollment: { ...wrongEpoch.enrollment, epoch: randomUUID() } },
    {
      ...changedVersion,
      enrollment: { epoch, snapshotDigest: await accountImportSnapshotDigest(changedVersion) },
    },
    { ...tampered, primary_email: 'different@batch.fixture.invalid' },
    fresh,
  ];
  const references = [accounts[0], fresh].map(account => ({
    ...account.enrollment,
    subject: account.app_user_id,
    sourceVersion: account.source_version,
  }));
  expect(
    await route(
      await signedBody(
        UTS_AUTHORITY_IMPORT_ADMISSION_PATH,
        JSON.stringify({ admissions: references }),
        UTS_ACCOUNT_IMPORT_SCOPE
      ),
      {
        ...deps,
        importEnrollment: enrollmentImportHandler(cohortEnvironment(accounts), context, config),
      }
    )
  ).toMatchObject({
    status: 200,
    body: {
      results: [
        { ...references[0], outcome: 'refused' },
        { ...references[1], outcome: 'admitted' },
      ],
    },
  });
  const reply = await batch(accounts);
  expect(reply.status).toBe(200);
  expect(validateAccountImportBatchAnswer(accounts, reply.body)?.results).toEqual([
    ...accounts.slice(0, -1).map(account => ({
      app_user_id: account.app_user_id,
      outcome: 'refused',
      error: 'enrollment_not_admitted',
    })),
    { app_user_id: fresh.app_user_id, account_id: fresh.app_user_id, outcome: 'imported' },
  ]);
  expect(await present(accounts)).toEqual([fresh.app_user_id]);
});

it('keeps deleted, stale, provider/SSO, and email conflicts per account, and returns existing ids on replay', async () => {
  await pulse();
  const [fresh, stale, deleted] = [snapshot(), snapshot(), snapshot()];
  const sso = snapshot('member@company.batch.fixture.invalid');
  const drift = snapshot(undefined, 'openai');
  const conflict = snapshot(fresh.primary_email);
  const last = snapshot();
  const accounts = await admitted([stale, fresh, conflict, deleted, sso, drift, last]);
  const subjects = identityStoreSubjects(new IdentityStore(owner));
  expect(
    await subjects.applyOperation({
      environment,
      workload,
      actor,
      subject: stale.app_user_id,
      operation: 'end-browser-sessions',
      reason: 'staff_signout',
      sourceVersion: 5,
      operationId: randomUUID(),
    })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.applyOperation({
      environment,
      workload,
      actor,
      subject: deleted.app_user_id,
      operation: 'revoke',
      reason: 'account_deleted',
      sourceVersion: 5,
      operationId: randomUUID(),
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const org = randomUUID();
  await owner.query(
    "INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version) VALUES ($1, 'required', 1)",
    [org]
  );
  await owner.query(
    "INSERT INTO uts.sso_domains (org_id, domain, status, verified_at) VALUES ($1, 'company.batch.fixture.invalid', 'verified', now())",
    [org]
  );
  const first = await batch(accounts);
  expect(first.status).toBe(200);
  const receipt = validateAccountImportBatchAnswer(accounts, first.body);
  expect(receipt?.results).toEqual([
    { app_user_id: stale.app_user_id, outcome: 'refused', error: 'stale' },
    { app_user_id: fresh.app_user_id, outcome: 'imported', account_id: fresh.app_user_id },
    { app_user_id: conflict.app_user_id, outcome: 'refused', error: 'email_taken' },
    { app_user_id: deleted.app_user_id, outcome: 'refused', error: 'enrollment_not_admitted' },
    { app_user_id: sso.app_user_id, outcome: 'refused', error: 'sso_authority_mismatch' },
    { app_user_id: drift.app_user_id, outcome: 'refused', error: 'provider_continuity_mismatch' },
    { app_user_id: last.app_user_id, outcome: 'imported', account_id: last.app_user_id },
  ]);
  expect((await present(accounts)).sort()).toEqual([fresh.app_user_id, last.app_user_id].sort());
  const replay = await batch(accounts);
  expect(validateAccountImportBatchAnswer(accounts, replay.body)?.results).toEqual(
    receipt?.results.map(result =>
      result.outcome === 'imported' ? { ...result, outcome: 'already_imported' } : result
    )
  );
});

it('preserves an unconfirmed mailbox reservation without importing an email-only credential', async () => {
  await pulse();
  const original = snapshot();
  const reserved = snapshot();
  const last = snapshot();
  const accounts = await admitted([original, reserved, last]);
  const subjects = identityStoreSubjects(new IdentityStore(owner));
  expect(
    await subjects.syncPrimaryEmail({
      environment,
      workload,
      actor,
      operationId: randomUUID(),
      subject: original.app_user_id,
      primaryEmail: reserved.primary_email,
      sourceVersion: 5,
      move: 'unconfirmed',
      revokeEmailAccess: true,
    })
  ).toMatchObject({ outcome: 'no_subject' });
  const first = await batch(accounts);
  expect(first).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: original.app_user_id, outcome: 'refused', error: 'stale' },
        { app_user_id: reserved.app_user_id, outcome: 'refused', error: 'email_taken' },
        { app_user_id: last.app_user_id, outcome: 'imported', account_id: last.app_user_id },
      ],
    },
  });
  const attempted = {
    ...reserved,
    app_user_id: original.app_user_id,
    source_version: 5,
    verified_identities: [
      {
        ...reserved.verified_identities[0],
        provider: 'email' as const,
        provider_subject: reserved.primary_email,
      },
    ],
  };
  expect(await batch(await admitted([attempted]))).toMatchObject({
    status: 200,
    body: {
      results: [
        {
          app_user_id: original.app_user_id,
          outcome: 'refused',
          error: 'credential_recovery_required',
        },
      ],
    },
  });
  expect(await present([original, reserved, last])).toEqual([last.app_user_id]);
});

it('serializes a contested address and still commits the next sibling on the same connection', async () => {
  await pulse();
  const [first, conflict, last] = [snapshot(), snapshot(), snapshot()];
  const accounts = await admitted([first, conflict, last]);
  const winner = randomUUID();
  await owner.query('BEGIN');
  let pending: Promise<Receipt> | undefined;
  try {
    await owner.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || $1, 0))",
      [conflict.primary_email]
    );
    await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
      winner,
      conflict.primary_email,
    ]);
    pending = batch(accounts);
    await waitingForBatch(owner);
    expect(await present([first, conflict, last])).toEqual([first.app_user_id]);
    await owner.query('COMMIT');
  } finally {
    await owner.query('ROLLBACK');
  }
  expect(await pending).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: first.app_user_id, account_id: first.app_user_id, outcome: 'imported' },
        { app_user_id: conflict.app_user_id, outcome: 'refused', error: 'email_taken' },
        { app_user_id: last.app_user_id, account_id: last.app_user_id, outcome: 'imported' },
      ],
    },
  });
  expect((await present([first, conflict, last])).sort()).toEqual(
    [first.app_user_id, last.app_user_id].sort()
  );
});

it('observes a hold prepared after the first commit, then refuses the retired proof on replay', async () => {
  await pulse();
  const [first, held, last] = [snapshot(), snapshot(), snapshot()];
  const accounts = await admitted([first, held, last]);
  const removal: CredentialRemovalRequest = {
    operation_id: randomUUID(),
    actor,
    subject: held.app_user_id,
    source_version: 5,
    assurance: { kind: 'not_attested' },
    credential: {
      kind: 'identity',
      provider: held.verified_identities[0].provider,
      provider_subject: held.verified_identities[0].provider_subject,
    },
  };
  const subjects = identityStoreSubjects(new IdentityStore(owner));
  await owner.query('BEGIN');
  let pending: Promise<Receipt> | undefined;
  let reference: AuthorityHoldReference;
  try {
    await owner.query('SELECT uts.lock_subject($1)', [held.app_user_id]);
    pending = batch(accounts);
    await waitingForBatch(owner);
    expect(await present(accounts)).toEqual([first.app_user_id]);
    const prepared = await subjects.authorityHold({
      environment,
      workload,
      action: 'prepare',
      request: {
        intent_id: randomUUID(),
        subject: held.app_user_id,
        predecessor_version: 4,
        mutation_digest: 'a'.repeat(64),
        effects: [{ kind: 'credential-removal', body: removal }],
      },
    });
    if (prepared.outcome !== 'prepared') throw new Error(`expected hold, got ${prepared.outcome}`);
    reference = {
      subject: held.app_user_id,
      intent_id: prepared.intent_id,
      batch_digest: prepared.batch_digest,
    };
    await owner.query('COMMIT');
  } finally {
    await owner.query('ROLLBACK');
  }
  expect(await pending).toMatchObject({
    status: 200,
    body: {
      results: [
        { app_user_id: first.app_user_id, account_id: first.app_user_id, outcome: 'imported' },
        { app_user_id: held.app_user_id, outcome: 'retry_later', error: 'item_rolled_back' },
        { app_user_id: last.app_user_id, account_id: last.app_user_id, outcome: 'imported' },
      ],
    },
  });
  expect((await present(accounts)).sort()).toEqual([first.app_user_id, last.app_user_id].sort());
  // The account was never imported, so the removal records a versioned tombstone instead.
  expect(
    await subjects.syncCredentialRemoval({ environment, workload, request: removal })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.authorityHold({ environment, workload, action: 'commit', request: reference })
  ).toMatchObject({ outcome: 'committed' });
  const [updated] = await admitted([{ ...held, source_version: 5 }]);
  const replay = await batch([accounts[0], updated, accounts[2]]);
  expect(replay).toMatchObject({
    status: 200,
    body: {
      results: [
        {
          app_user_id: first.app_user_id,
          account_id: first.app_user_id,
          outcome: 'already_imported',
        },
        { app_user_id: held.app_user_id, outcome: 'refused', error: 'stale' },
        {
          app_user_id: last.app_user_id,
          account_id: last.app_user_id,
          outcome: 'already_imported',
        },
      ],
    },
  });
});

it.each(['heartbeat', 'abort'] as const)(
  'does not start later siblings after a between-items %s',
  async kind => {
    await pulse();
    const [first, blocked, last] = [snapshot(), snapshot(), snapshot()];
    const accounts = await admitted([first, blocked, last]);
    const controller = new AbortController();
    await owner.query('BEGIN');
    let pending: Promise<Receipt> | undefined;
    try {
      await owner.query('SELECT uts.lock_subject($1)', [blocked.app_user_id]);
      pending = batch(accounts, controller.signal);
      await waitingForBatch(owner);
      expect(await present(accounts)).toEqual([first.app_user_id]);
      if (kind === 'heartbeat') {
        await owner.query(
          "UPDATE uts.web_authority_readiness SET fresh_until = clock_timestamp() - interval '1 second' WHERE environment = 'production'"
        );
      } else {
        controller.abort();
        expect(await pending).toEqual({
          status: 503,
          retryAfter: '30',
          body: { error: 'temporarily_unavailable' },
        });
      }
      await owner.query('COMMIT');
    } finally {
      await owner.query('ROLLBACK');
    }
    if (kind === 'heartbeat') {
      expect(await pending).toEqual({
        status: 503,
        retryAfter: '30',
        body: { error: 'bulk_import_not_ready' },
      });
      expect(await present(accounts)).toEqual([first.app_user_id]);
    }
    expect(await present([last])).toEqual([]);
  }
);

it('commits four concurrent full batches with exact receipts and replays each only by its own ids', async () => {
  await pulse();
  const accounts = await admitted(Array.from({ length: 200 }, () => snapshot()));
  const groups = Array.from({ length: 4 }, (_, group) =>
    accounts.slice(group * 50, (group + 1) * 50)
  );
  const responses = await Promise.all(groups.map(accounts => batch(accounts)));
  for (const [index, accounts] of groups.entries()) {
    expect(responses[index].status).toBe(200);
    const receipt = validateAccountImportBatchAnswer(accounts, responses[index].body);
    expect(receipt?.results.map(row => row.outcome)).toEqual(accounts.map(() => 'imported'));
    const replay = await batch(accounts);
    expect(replay.status).toBe(200);
    expect(
      validateAccountImportBatchAnswer(accounts, replay.body)?.results.map(row => row.outcome)
    ).toEqual(accounts.map(() => 'already_imported'));
  }
  expect(await present(accounts)).toHaveLength(200);
});

it('times out a stalled body, cancels its reader and never reaches a store', async () => {
  const cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ cancel });
  const request = await signedBody(path, stream, UTS_ACCOUNT_IMPORT_SCOPE);
  const configured = deps.bulk;
  if (!configured) throw new Error('bulk fixture did not qualify');
  const opened = vi.fn();
  const unavailable = { status: 503, retryAfter: '30', body: { error: 'temporarily_unavailable' } };
  vi.useFakeTimers();
  try {
    const pending = route(request, {
      ...deps,
      bulk: {
        ...configured,
        withBatch() {
          opened();
          throw new Error('stalled input opened a store');
        },
      },
      serviceTokens: async () => ({ status: 'verified', workload }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stream.locked).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual(unavailable);
    expect(cancel).toHaveBeenCalledOnce();
    expect(opened).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
