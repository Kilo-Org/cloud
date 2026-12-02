import { randomUUID } from 'node:crypto';
import { STS_ISSUERS, serviceSubject } from '@kilocode/sts-contracts';
import {
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  type AccountImportRequest,
  type AuthorityHoldReference,
  type CredentialRemovalRequest,
  UTS_ACCOUNT_IMPORT_BATCH_PATH,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  validateAccountImportBatchAnswer,
} from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import { deployedStsCallers, resetStsCallerVerifier } from '../../src/sts-callers';
import { BULK_HEARTBEAT_PATH, bulkReadinessDeps } from '../../src/subjects/bulk-readiness';
import { importContinuityFor } from '../../src/subjects/import-continuity';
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
  const env = {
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
  const continuity = importContinuityFor(env, config, async () => {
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

async function pulse() {
  expect(
    await route(await signedBody(BULK_HEARTBEAT_PATH, '{}', UTS_AUTHORITY_SCOPE))
  ).toMatchObject({ status: 200, body: { outcome: 'ready' } });
}

async function batch(accounts: AccountImportRequest[], signal?: AbortSignal) {
  return route(
    await signedBody(path, JSON.stringify({ accounts }), UTS_ACCOUNT_IMPORT_SCOPE, { signal })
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
  expect((await route(await signedBody(path, exactly, UTS_ACCOUNT_IMPORT_SCOPE))).status).toBe(200);
  expect(await present([item])).toEqual([item.app_user_id]);
});

it('keeps deleted, stale, provider/SSO, and email conflicts per account, and returns existing ids on replay', async () => {
  await pulse();
  const [fresh, stale, deleted] = [snapshot(), snapshot(), snapshot()];
  const sso = snapshot('member@company.batch.fixture.invalid');
  const drift = snapshot(undefined, 'openai');
  const conflict = snapshot(fresh.primary_email);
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
  const single = await route(
    await signedBody(UTS_ACCOUNT_IMPORT_PATH, JSON.stringify(drift), UTS_ACCOUNT_IMPORT_SCOPE)
  );
  expect(single).toMatchObject({
    status: 409,
    body: { outcome: 'refused', error: 'provider_continuity_mismatch' },
  });
  const last = snapshot();
  const accounts = [stale, fresh, conflict, deleted, sso, drift, last];
  const first = await batch(accounts);
  expect(first.status).toBe(200);
  const receipt = validateAccountImportBatchAnswer(accounts, first.body);
  expect(receipt?.results).toEqual([
    { app_user_id: stale.app_user_id, outcome: 'refused', error: 'stale' },
    { app_user_id: fresh.app_user_id, outcome: 'imported', account_id: fresh.app_user_id },
    { app_user_id: conflict.app_user_id, outcome: 'refused', error: 'email_taken' },
    { app_user_id: deleted.app_user_id, outcome: 'refused', error: 'deleted' },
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
  const first = await batch([original, reserved, last]);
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
  expect(await batch([attempted])).toMatchObject({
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
    pending = batch([first, conflict, last]);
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
  const accounts = [first, held, last];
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
  expect(await pending).toEqual({
    status: 503,
    retryAfter: '30',
    body: { error: 'temporarily_unavailable' },
  });
  expect(await present(accounts)).toEqual([first.app_user_id]);
  // The account was never imported, so the removal records a versioned tombstone instead.
  expect(
    await subjects.syncCredentialRemoval({ environment, workload, request: removal })
  ).toMatchObject({ outcome: 'no_subject' });
  expect(
    await subjects.authorityHold({ environment, workload, action: 'commit', request: reference })
  ).toMatchObject({ outcome: 'committed' });
  const replay = await batch([first, { ...held, source_version: 5 }, last]);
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
        { app_user_id: last.app_user_id, account_id: last.app_user_id, outcome: 'imported' },
      ],
    },
  });
});

it.each(['heartbeat', 'abort'] as const)(
  'does not start later siblings after a between-items %s',
  async kind => {
    await pulse();
    const [first, blocked, last] = [snapshot(), snapshot(), snapshot()];
    const accounts = [first, blocked, last];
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
  const groups = Array.from({ length: 4 }, () => Array.from({ length: 50 }, () => snapshot()));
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
  expect(await present(groups.flat())).toHaveLength(200);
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
