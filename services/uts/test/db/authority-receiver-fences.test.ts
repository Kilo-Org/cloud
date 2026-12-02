import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AccountImportRequest,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  accountImportSnapshotDigest,
  authorityHoldPlanDigest,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { FeedPublish } from '../../src/revocation/publish';
import {
  runAccountImport,
  runAuthoritySync,
  type SubjectDeps,
} from '../../src/subjects/operations';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, insertGatePass } from './harness';
import { renewReadiness } from './readiness';

const caller = { environment: 'staging', workload: 'web' } as const;
const digest = 'a'.repeat(64);
let database: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  database = await TestDatabase.create();
  owner = await database.connectAsOwner();
  app = await database.connect('uts_app_a');
});
afterAll(() => database.drop());

function snapshot(): AccountImportRequest {
  const email = `${randomUUID()}@example.test`;
  return {
    app_user_id: `fixture:${randomUUID()}`,
    primary_email: email,
    status: 'active',
    source_version: 8,
    passkeys: [],
    sso_authority: null,
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: email,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
  };
}

function intent(subject: string): AuthorityHoldPrepare {
  return {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest: digest,
    effects: [
      {
        kind: 'email',
        body: {
          subject,
          source_version: 9,
          operation_id: randomUUID(),
          actor: 'system:test',
          primary_email: `${randomUUID()}@example.test`,
        },
      },
    ],
  };
}

it('cancels a missing subject intent even without a heartbeat and never lets its prepare open a hold', async () => {
  const held = intent(snapshot().app_user_id);
  const subjects = identityStoreSubjects(new IdentityStore(app), undefined, undefined, true);
  const request = { intent_id: held.intent_id, subject: held.subject };
  const canceled = { outcome: 'canceled', ...request };
  await owner.query('DELETE FROM uts.web_authority_readiness WHERE environment = $1', [
    caller.environment,
  ]);
  expect(await subjects.authorityHold({ ...caller, action: 'cancel', request })).toEqual(canceled);
  expect(await subjects.authorityHold({ ...caller, action: 'prepare', request: held })).toEqual({
    outcome: 'refused',
    error: 'already_resolved',
  });
  expect(
    await subjects.authorityHold({
      ...caller,
      action: 'cancel',
      request: { ...request, subject: snapshot().app_user_id },
    })
  ).toEqual({ outcome: 'refused', error: 'intent_conflict' });
  expect(await subjects.authorityHold({ ...caller, action: 'cancel', request })).toEqual(canceled);
});

it.each(['prepare', 'cancel'] as const)(
  'serializes subject %s first and the other action second',
  async first => {
    const other = await database.connect('uts_app_b');
    const held = intent(snapshot().app_user_id);
    const cancelSql =
      "SELECT outcome, error FROM uts.cancel_web_authority_hold('staging', 'web', 'user', $1, $2)";
    const prepareSql =
      "SELECT outcome, error FROM uts.prepare_authority_hold('staging', 'web', $2, $1, 8, $3, $4)";
    const cancel = (connection: pg.Client) =>
      connection.query(cancelSql, [held.subject, held.intent_id]);
    const prepare = (connection: pg.Client) =>
      connection.query(prepareSql, [
        held.subject,
        held.intent_id,
        digest,
        JSON.stringify(held.effects),
      ]);
    const blocker = await app.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const waiter = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await app.query('BEGIN');
    const won = await (first === 'prepare' ? prepare(app) : cancel(app));
    const competing = first === 'prepare' ? cancel(other) : prepare(other);
    let queued = false;
    try {
      for (let attempt = 0; attempt < 500 && !queued; attempt++) {
        const status = await owner.query<{ blocked: boolean }>(
          'SELECT $1::int = ANY(pg_blocking_pids($2)) AS blocked',
          [blocker.rows[0]?.pid, waiter.rows[0]?.pid]
        );
        queued = status.rows[0]?.blocked === true;
      }
    } finally {
      await app.query('COMMIT');
    }
    const second = await competing;
    expect(queued).toBe(true);
    expect(won.rows).toEqual([
      { outcome: first === 'prepare' ? 'prepared' : 'canceled', error: null },
    ]);
    expect(second.rows).toEqual([
      first === 'prepare'
        ? { outcome: 'aborted', error: null }
        : { outcome: 'refused', error: 'already_resolved' },
    ]);
    if (first === 'prepare') expect((await cancel(other)).rows).toEqual(second.rows);
  }
);

it('keeps organization cancellation scoped, releases a prepared reservation, and does not reverse commit', async () => {
  const org = randomUUID();
  const post = async (body: Record<string, unknown>) =>
    (
      await app.query(
        "SELECT outcome, error, batch_digest FROM uts.organization_authority_hold('staging','web',$1)",
        [body]
      )
    ).rows[0];
  const request = { intent_id: randomUUID(), app_organization_id: org };
  const prepare = {
    ...request,
    action: 'prepare',
    predecessor_version: 0,
    mutation_digest: digest,
    domains: [],
    effect: { kind: 'bootstrap', actor: 'system:test' },
  };
  const canceled = await post({ ...request, action: 'cancel' });
  expect(canceled).toEqual({ outcome: 'canceled', error: null, batch_digest: null });
  expect(await post(prepare)).toMatchObject({ outcome: 'refused', error: 'already_resolved' });
  expect(
    await post({ ...request, action: 'cancel', app_organization_id: randomUUID() })
  ).toMatchObject({ outcome: 'refused', error: 'intent_conflict' });
  await renewReadiness(owner, caller.environment);
  for (const action of ['abort', 'commit'] as const) {
    const ref = { ...request, intent_id: randomUUID() };
    const prepared = await post({ ...prepare, ...ref });
    expect(prepared).toMatchObject({ outcome: 'prepared' });
    const resolved =
      action === 'abort'
        ? await post({ ...ref, action: 'cancel' })
        : await post({ ...ref, action, batch_digest: prepared?.batch_digest });
    expect(resolved).toMatchObject({
      outcome: action === 'abort' ? 'aborted' : 'committed',
      batch_digest: prepared?.batch_digest,
    });
    expect(await post({ ...ref, action: 'cancel' })).toEqual(resolved);
  }
});

it('stages a contiguous 129-effect plan, retries a failed boundary publication and releases the one hold atomically', async () => {
  await renewReadiness(owner, caller.environment);
  const subjects = identityStoreSubjects(new IdentityStore(app));
  const account = snapshot();
  expect(await subjects.importAccount({ ...caller, request: account, rpId: 'localhost' })).toEqual({
    outcome: 'imported',
  });
  const subject = account.app_user_id;
  const orgs = Array.from({ length: 129 }, () => randomUUID());
  const boundaryOrg = orgs[63];
  if (!boundaryOrg) throw new Error('missing boundary fixture');
  await owner.query(
    "INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) SELECT org, $1, 'member', 8 FROM unnest($2::uuid[]) AS org",
    [subject, orgs]
  );
  await owner.query(
    `INSERT INTO uts.personal_access_tokens (account_id, org_id, name, token_hash, last_four,
    audience, scope, gate_pass_id, expires_at) VALUES ($1, $2, 'fixture', $3, 'abcd', 'uts', 'uts:probe.read', $4, now() + interval '1 day')`,
    [subject, boundaryOrg, randomBytes(32), await insertGatePass(owner, subject, 'pat_create')]
  );
  const effects = orgs.map((org, index) => ({
    kind: 'membership',
    body: {
      subject,
      app_organization_id: org,
      role: null,
      source_version: 9 + index,
      operation_id: randomUUID(),
      actor: 'system:test',
    },
  }));
  const parts = [
    JSON.stringify(effects.slice(0, 64)),
    JSON.stringify(effects.slice(64, 128)),
    JSON.stringify(effects.slice(128)),
  ];
  const plan = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    total_effects: effects.length,
    mutation_digest: digest,
    plan_digest: await authorityHoldPlanDigest(parts),
  };
  async function part(offset: number, content = parts[offset / 64], intentId = plan.intent_id) {
    if (content === undefined) throw new Error('missing fixture part');
    return await subjects.authorityHold({
      ...caller,
      action: 'prepare-chunk',
      request: { ...plan, intent_id: intentId, offset, effects_json: content },
    });
  }
  const head = effects[0]?.body;
  if (!head) throw new Error('missing first effect');
  const refused = { outcome: 'refused', error: 'intent_conflict' };
  const abandoned = randomUUID();
  expect(await part(0, parts[0], abandoned)).toMatchObject({ outcome: 'staged', next_offset: 64 });
  expect(
    await subjects.authorityHold({
      ...caller,
      action: 'cancel',
      request: { subject, intent_id: abandoned },
    })
  ).toEqual({
    outcome: 'canceled',
    subject,
    intent_id: abandoned,
  });
  expect(await part(64, parts[1], abandoned)).toMatchObject({
    outcome: 'refused',
    error: 'already_resolved',
  });
  await expect(part(63, parts[0])).rejects.toMatchObject({ sqlState: '22004' });
  expect(await part(128)).toEqual(refused);
  expect(await part(0)).toMatchObject({ outcome: 'staged', next_offset: 64 });
  expect(await part(0)).toMatchObject({ outcome: 'staged', next_offset: 64 });
  expect(await part(0, ` ${parts[0]}`)).toEqual(refused);
  expect(await part(128)).toEqual(refused);

  const successful: FeedPublish = async () => 'published';
  const ids: SubjectDeps = {
    environment: caller.environment,
    rpId: 'localhost',
    subjects: work => work(subjects),
    publish: successful,
  };
  const send = (body: unknown, publish = successful) =>
    runAuthoritySync({ ...ids, publish }, 'membership', body, caller.workload, true);
  expect(await send(head)).toMatchObject({ outcome: 'unavailable' });
  expect(
    (await owner.query('SELECT status FROM uts.accounts WHERE id = $1', [subject])).rows
  ).toEqual([{ status: 'active' }]);
  expect(await part(64)).toMatchObject({ outcome: 'staged', next_offset: 128 });
  expect(await part(128, ` ${parts[2]}`)).toEqual(refused);
  const prepared = await part(128);
  if (prepared.outcome !== 'prepared')
    throw new Error(`expected prepared, got ${JSON.stringify(prepared)}`);
  const ref: AuthorityHoldReference = {
    intent_id: prepared.intent_id,
    batch_digest: prepared.batch_digest,
    subject,
  };
  expect(await part(0)).toEqual(prepared);
  const cancel = () =>
    subjects.authorityHold({
      ...caller,
      action: 'cancel',
      request: { intent_id: ref.intent_id, subject },
    });
  const commit = () => subjects.authorityHold({ ...caller, action: 'commit', request: ref });
  const capture: unknown[] = [];
  for (const [index, { body }] of effects.entries()) {
    if (index === 63) {
      expect(
        await send(body, async entries => {
          capture.push(entries);
          return 'unpublished';
        })
      ).toMatchObject({ outcome: 'unavailable' });
      expect(await cancel()).toMatchObject({ outcome: 'prepared', applied_count: 64, subject });
      expect(await commit()).toMatchObject({ outcome: 'refused', error: 'effects_pending' });
      expect(
        await send(body, async entries => {
          capture.push(entries);
          return 'published';
        })
      ).toMatchObject({ outcome: 'already_applied' });
    } else {
      expect(await send(body)).toMatchObject({ outcome: 'applied' });
    }
  }
  expect(capture[0]).toMatchObject([{ kind: 'pat' }]);
  expect(capture[1]).toEqual(capture[0]);
  expect(
    (await owner.query('SELECT status FROM uts.accounts WHERE id = $1', [subject])).rows
  ).toEqual([{ status: 'blocked' }]);
  const committed = await commit();
  expect(committed).toMatchObject({ outcome: 'committed', applied_count: 129 });
  expect(await commit()).toEqual(committed);
  expect(await part(64)).toEqual(committed);
  expect(
    (await owner.query('SELECT status FROM uts.accounts WHERE id = $1', [subject])).rows
  ).toEqual([{ status: 'active' }]);
  expect(
    (
      await owner.query(
        "SELECT count(*)::int AS active FROM uts.org_memberships WHERE account_id = $1 AND status = 'active'",
        [subject]
      )
    ).rows
  ).toEqual([{ active: 0 }]);
});

it('admits only finalized exact snapshots and protects a newer snapshot from a legacy no-op receipt', async () => {
  await renewReadiness(owner, caller.environment);
  const request = snapshot();
  const subject = request.app_user_id;
  const epoch = randomUUID();
  const requestId = randomUUID();
  const snapshotDigest = await accountImportSnapshotDigest(request);
  const deps: SubjectDeps = {
    environment: caller.environment,
    rpId: 'localhost',
    publish: async () => 'published',
    subjects: work => work(identityStoreSubjects(new IdentityStore(app), undefined, [])),
    importEnrollmentCohort: { epoch, subjects: new Set([subject]) },
  };
  await owner.query(
    `INSERT INTO uts.web_authority_bootstrap_receipts (environment, subject, epoch, source_version,
    request_id, issued_at, expires_at, membership_digest, policy_digest, receipt_digest)
    VALUES ($1,$2,$3,8,$4,now(),now()+interval '15 seconds',decode($5,'hex'),decode($5,'hex'),decode($5,'hex'))`,
    [caller.environment, subject, epoch, requestId, digest]
  );
  const reserve = async (hash = snapshotDigest) =>
    (
      await app.query<{ admitted: boolean }>(
        'SELECT uts.reserve_enrolled_bulk_import($1,$2,$3,$4,8,$5) AS admitted',
        [caller.environment, caller.workload, subject, epoch, hash]
      )
    ).rows[0]?.admitted;
  const finalize = () =>
    app.query<{ ok: boolean }>(
      'SELECT uts.finalize_enrolled_bulk_import($1,$2,$3,$4,8,$5,$6) AS ok',
      [caller.environment, caller.workload, subject, epoch, requestId, digest]
    );
  expect(await reserve()).toBe(false);
  expect((await finalize()).rows).toEqual([{ ok: false }]);
  await owner.query(
    "UPDATE uts.web_authority_bootstrap_receipts SET membership_digest = sha256(convert_to('[]', 'UTF8')) WHERE subject = $1",
    [subject]
  );
  expect((await finalize()).rows).toEqual([{ ok: true }]);
  await owner.query('DELETE FROM uts.web_authority_bootstrap_receipts WHERE subject = $1', [
    subject,
  ]);
  const run = (body = request, enrollment = { epoch, snapshotDigest }) =>
    runAccountImport(deps, body, caller.workload, { requireEnrollment: true, enrollment });
  const refused = { outcome: 'refused', error: 'enrollment_not_admitted' };
  expect(await run()).toEqual(refused);
  expect(await reserve()).toBe(true);
  expect(await run(request, { epoch: randomUUID(), snapshotDigest })).toEqual(refused);
  expect(await run({ ...request, primary_email: 'other@example.test' })).toEqual(refused);
  await owner.query(
    "UPDATE uts.web_authority_import_admissions SET expires_at = now() - interval '1 second' WHERE subject = $1",
    [subject]
  );
  expect(await run()).toEqual(refused);
  expect(await reserve()).toBe(true);
  expect(await run()).toEqual({ outcome: 'imported', account_id: subject });
  expect(await reserve(digest)).toBe(false);
  expect(await run()).toEqual({ outcome: 'already_imported', account_id: subject });
  await owner.query('UPDATE uts.accounts SET email_version = 9 WHERE id = $1', [subject]);
  expect(await run()).toEqual({ outcome: 'refused', error: 'stale' });
});

it('marks an exact SSO replay but refuses to treat changed or stale policies as exact', async () => {
  const subjects = identityStoreSubjects(new IdentityStore(app));
  const input = {
    ...caller,
    operationId: randomUUID(),
    orgId: randomUUID(),
    workosOrganizationId: `org_${randomUUID()}`,
    workosConnectionIds: [`conn_${randomUUID()}`, `conn_${randomUUID()}`],
    verifiedDomains: [`${randomUUID()}.example.test`],
    enforcement: 'required' as const,
    actor: 'system:test',
    sourceVersion: 12,
  };
  expect(await subjects.syncSsoOrganization(input)).toMatchObject({
    outcome: 'applied',
    exact: true,
  });
  expect(
    await subjects.syncSsoOrganization({
      ...input,
      workosConnectionIds: input.workosConnectionIds.toReversed(),
    })
  ).toMatchObject({ outcome: 'already_applied', exact: true });
  expect(await subjects.syncSsoOrganization({ ...input, workosConnectionIds: [] })).toEqual({
    outcome: 'already_applied',
    feedEntries: [],
  });
  expect(
    await subjects.syncSsoOrganization({ ...input, operationId: randomUUID(), sourceVersion: 11 })
  ).toEqual({ outcome: 'already_applied', feedEntries: [] });
  expect(await subjects.syncSsoOrganization(input)).toMatchObject({
    outcome: 'already_applied',
    exact: true,
  });
});

it('cannot renew an older, expired, or late-committing heartbeat past its own cutoff', async () => {
  const sql = "SELECT ready FROM uts.renew_web_authority_readiness('development', $1, $2)";
  const cutoff = Date.now() + 5000;
  const renew = async (acceptBy: number, generation: number, client = app) =>
    (await client.query<{ ready: boolean }>(sql, [acceptBy, generation])).rows[0]?.ready;
  expect(await renew(cutoff, 3)).toBe(true);
  expect(await renew(cutoff, 3)).toBe(true);
  expect(await renew(cutoff + 100, 3)).toBe(false);
  expect(await renew(cutoff + 100, 2)).toBe(false);
  expect(await renew(Date.now() - 1, 4)).toBe(false);
  expect(await renew(Date.now() + 20_000, 4)).toBe(false);

  const waiter = await database.connect('uts_app_b');
  const waiterPid = (await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
    ?.pid;
  await owner.query('BEGIN');
  let delayed: Promise<boolean | undefined> | undefined;
  let queued = false;
  try {
    await owner.query(
      "SELECT 1 FROM uts.web_authority_readiness WHERE environment = 'development' FOR UPDATE"
    );
    const queuedCutoff = Date.now() + 150;
    delayed = renew(queuedCutoff, 4, waiter);
    for (let attempt = 0; attempt < 500 && !queued; attempt++) {
      const lock = await owner.query<{ blocked: boolean }>(
        'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
        [waiterPid]
      );
      queued = lock.rows[0]?.blocked === true;
    }
    await owner.query('SELECT pg_sleep_until(to_timestamp($1::numeric / 1000))', [
      queuedCutoff + 10,
    ]);
  } finally {
    await owner.query('COMMIT');
  }
  expect(queued).toBe(true);
  expect(await delayed).toBe(false);
  const lateCutoff = Date.now() + 300;
  await app.query('BEGIN');
  try {
    expect(await renew(lateCutoff, 5)).toBe(true);
    await app.query('SELECT pg_sleep_until(to_timestamp($1::numeric / 1000))', [lateCutoff + 10]);
  } finally {
    await app.query('COMMIT');
  }
  expect(
    (await owner.query("SELECT uts.bulk_import_ready('development', false) AS ready")).rows
  ).toEqual([{ ready: false }]);
});

it('binds an SSO receipt to the policy its operation carried', async () => {
  const org = randomUUID();
  const operation = randomUUID();
  const sync = (target: string, domains: string[], enforcement: 'optional' | 'required') =>
    app
      .query<{ outcome: string; exact: boolean }>(
        'SELECT outcome, exact FROM uts.sync_sso_organization_exact($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        ['staging', target, org, 'org_workos', [], domains, enforcement, 'system:test', 'web', 5]
      )
      .then(result => result.rows[0]);
  expect(await sync(operation, [], 'optional')).toMatchObject({ exact: true });
  // A receipt written before the digest was bound cannot attest an exact replay.
  await owner.query(
    'UPDATE uts.subject_operations SET policy_digest = NULL WHERE operation_id = $1',
    [operation]
  );
  expect(await sync(operation, [], 'optional')).toMatchObject({ exact: false });
  expect(await sync(operation, ['other.test'], 'optional')).toMatchObject({ exact: false });
});

it('admits an older non-deletion tombstone and refuses a terminal or newer one', async () => {
  await renewReadiness(owner, 'staging');
  const receipt = 'e'.repeat(64);
  const seed = async () => {
    const subject = randomUUID();
    const epoch = randomUUID();
    const request = randomUUID();
    await owner.query(
      `INSERT INTO uts.web_authority_bootstrap_receipts (environment, subject, epoch, source_version,
        request_id, issued_at, expires_at, membership_digest, policy_digest, receipt_digest)
       VALUES ('staging', $1, $2, 8, $3, clock_timestamp(), clock_timestamp() + interval '15 seconds',
        sha256(convert_to('[]', 'UTF8')), sha256(convert_to('[]', 'UTF8')), decode($4, 'hex'))`,
      [subject, epoch, request, receipt]
    );
    return {
      subject,
      finalize: () =>
        app
          .query<{ value: boolean }>(
            "SELECT uts.finalize_enrolled_bulk_import('staging','web',$1,$2,8,$3,$4) AS value",
            [subject, epoch, request, receipt]
          )
          .then(result => result.rows[0]?.value),
      reserve: () =>
        app
          .query<{ value: boolean }>(
            "SELECT uts.reserve_enrolled_bulk_import('staging','web',$1,$2,8,$3) AS value",
            [subject, epoch, 'a'.repeat(64)]
          )
          .then(result => result.rows[0]?.value),
    };
  };
  const tombstone = (subject: string, reason: string, sourceVersion: number) =>
    owner.query(
      "INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id) VALUES ($1, 'revoke', $2, $3, $4)",
      [subject, reason, sourceVersion, randomUUID()]
    );

  const older = await seed();
  await tombstone(older.subject, 'session_revoked', 1);
  expect(await older.finalize()).toBe(true);
  expect(await older.reserve()).toBe(true);

  const newer = await seed();
  await tombstone(newer.subject, 'session_revoked', 8);
  expect(await newer.finalize()).toBe(false);

  const deleted = await seed();
  await tombstone(deleted.subject, 'account_deleted', 0);
  expect(await deleted.finalize()).toBe(false);
});

it('fences the single-account importer while a multipart plan is incomplete', async () => {
  await renewReadiness(owner, caller.environment);
  const subjects = identityStoreSubjects(new IdentityStore(app));
  const account = snapshot();
  const orgs = Array.from({ length: 65 }, () => randomUUID());
  const effects = orgs.map((org, index) => ({
    kind: 'membership',
    body: {
      subject: account.app_user_id,
      app_organization_id: org,
      role: null,
      source_version: 9 + index,
      operation_id: randomUUID(),
      actor: 'system:test',
    },
  }));
  const parts = [JSON.stringify(effects.slice(0, 64)), JSON.stringify(effects.slice(64))];
  if (parts[0] === undefined || parts[1] === undefined) throw new Error('missing fixture part');
  expect(
    await subjects.authorityHold({
      ...caller,
      action: 'prepare-chunk',
      request: {
        intent_id: randomUUID(),
        subject: account.app_user_id,
        predecessor_version: 8,
        total_effects: effects.length,
        mutation_digest: digest,
        plan_digest: await authorityHoldPlanDigest(parts),
        offset: 0,
        effects_json: parts[0],
      },
    })
  ).toMatchObject({ outcome: 'staged', next_offset: 64 });
  await expect(
    subjects.importAccount({ ...caller, request: account, rpId: 'localhost' })
  ).rejects.toMatchObject({ sqlState: '40001' });
  expect(
    (
      await owner.query('SELECT count(*)::int AS count FROM uts.accounts WHERE id = $1', [
        account.app_user_id,
      ])
    ).rows
  ).toEqual([{ count: 0 }]);
});

it('retires the legacy heartbeat writer and reports only committed freshness', async () => {
  await expect(
    app.query("SELECT uts.bulk_import_ready('development', true)")
  ).rejects.toMatchObject({ code: '42501' });
  const generation = Number(
    (
      await owner.query<{ value: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS value'
      )
    ).rows[0]?.value
  );
  const accepted = async (acceptBy: number) =>
    (
      await app.query<{ ready: boolean }>(
        'SELECT ready FROM uts.renew_web_authority_readiness($1,$2,$3)',
        ['development', acceptBy, generation]
      )
    ).rows[0]?.ready;
  const committed = async () =>
    (
      await app.query<{ fresh: boolean }>(
        'SELECT fresh FROM uts.web_authority_readiness_state($1,$2)',
        ['development', generation]
      )
    ).rows[0]?.fresh;
  expect(await accepted(Date.now() + 5000)).toBe(true);
  expect(await committed()).toBe(true);
  // A late request is refused definitively even though the earlier committed
  // window is still fresh, and the answer comes from the primary's clock.
  expect(await accepted(Date.now() - 1)).toBe(false);
  expect(await committed()).toBe(true);
  await renewReadiness(owner, 'development');
  expect(await committed()).toBeUndefined();
});
