import { randomBytes, randomUUID } from 'node:crypto';
import {
  type AccountImportRequest,
  AuthorityHoldCancelAnswerSchema,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
  AuthorityHoldRefusalSchema,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { IdentityStore, createUtsDb } from '../../src/db/client';
import {
  clearCredentialRecovery,
  type ClearCredentialRecoveryOutcome,
} from '../../src/recovery/store';
import { signInWithMethod } from '../../src/signin/identity-settlement';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { type SubjectStore, type SyncRow, identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, insertGatePass } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let pat: pg.Client;
let subjects: SubjectStore;
let importer: SubjectStore;
const caller = { environment: 'development', workload: 'web' } as const;
const actor = 'system:test';

const mutation_digest = 'a'.repeat(64);
beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  pat = await db.connect('uts_pat_a');
  subjects = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  importer = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_import')),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
});
afterAll(() => db.drop());

function snapshot(): AccountImportRequest {
  return {
    app_user_id: `hold:${randomUUID()}`,
    primary_email: `${randomUUID()}@example.test`,
    status: 'active',
    passkeys: [],
    verified_identities: [
      {
        provider: 'google',
        provider_subject: randomUUID(),
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
    sso_authority: null,
    source_version: 8,
  };
}

async function subjectFixture() {
  const request = snapshot();
  expect(await importer.importAccount({ ...caller, rpId: 'localhost', request })).toEqual({
    outcome: 'imported',
  });
  const subject = request.app_user_id;
  const hash = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
      scope, gate_pass_id, expires_at) VALUES ($1, 'fixture', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '1 day')`,
    [subject, hash, await insertGatePass(owner, subject, 'pat_create')]
  );
  return { ...request, subject, hash };
}

function prepare(request: AuthorityHoldPrepare) {
  return subjects.authorityHold({ ...caller, action: 'prepare', request });
}
function act(action: 'commit' | 'status' | 'abort', request: AuthorityHoldReference) {
  return subjects.authorityHold({ ...caller, action, request });
}

async function heldReference(request: AuthorityHoldPrepare) {
  const held = await prepare(request);
  if (held.outcome !== 'prepared') throw new Error('expected a prepared hold');
  const { intent_id, batch_digest } = held;
  return { intent_id, batch_digest, subject: request.subject };
}

async function workingPat(hash: Uint8Array) {
  return (await pat.query('SELECT 1 FROM uts.lookup_pat_v2($1)', [hash])).rowCount === 1;
}

type EmailEffect = Extract<AuthorityHoldPrepare['effects'][number], { kind: 'email' }>;
type MembershipEffect = Extract<
  AuthorityHoldPrepare['effects'][number],
  { kind: 'membership-removed' }
>;

function changeEmail(subject: string, primary_email: string, source_version: number): EmailEffect {
  return {
    kind: 'email',
    body: { operation_id: randomUUID(), actor, subject, source_version, primary_email },
  } as const;
}

async function deliverEmail(body: EmailEffect['body']) {
  return await subjects.syncPrimaryEmail({
    ...caller,
    operationId: body.operation_id,
    actor: body.actor,
    sourceVersion: body.source_version,
    subject: body.subject,
    primaryEmail: body.primary_email,
  });
}

it('keeps sign-in, PAT lookup and import closed until exact ordered effects and resolution', async () => {
  const fixture = await subjectFixture();
  const { subject, hash } = fixture;
  const email = changeEmail(subject, `new-${fixture.primary_email}`, 9);
  const block = {
    kind: 'revoke',
    body: {
      operation_id: randomUUID(),
      subject,
      actor,
      reason: 'access_block',
      source_version: 10,
    },
  } as const;
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email, block],
  };
  expect(await workingPat(hash)).toBe(true);
  const ref = await heldReference(batch);
  const app = await db.connect('uts_app_b');
  await expect(
    app.query("UPDATE uts.accounts SET status = 'active', blocked_at = NULL WHERE id = $1", [
      subject,
    ])
  ).rejects.toMatchObject({ code: '23514' });
  expect(await workingPat(hash)).toBe(false);
  expect(
    await signInWithMethod(
      createUtsDb(app),
      {
        environment: 'development',
        network: { userAgent: null, clientIp: null, asn: null, country: null, city: null },
        sessionTokenHash: randomBytes(32),
      },
      {
        provider: 'google',
        subject: fixture.verified_identities[0].provider_subject,
        email: fixture.primary_email,
        connectionId: null,
        workosOrganizationId: null,
      },
      'oauth',
      undefined,
      {
        checkedAccountId: subject,
        checkedDomain: fixture.primary_email
          .slice(fixture.primary_email.lastIndexOf('@') + 1)
          .toLowerCase(),
        required: false,
      },
      null,
      null
    )
  ).toEqual({ outcome: 'account_blocked' });
  await expect(
    importer.importAccount({ ...caller, rpId: 'localhost', request: fixture })
  ).rejects.toMatchObject({ sqlState: '40001' });
  expect(await prepare(batch)).toMatchObject({ outcome: 'prepared', applied_count: 0 });
  expect(await prepare({ ...batch, mutation_digest: 'b'.repeat(64) })).toEqual({
    outcome: 'refused',
    error: 'intent_conflict',
  });
  expect(await prepare({ ...batch, intent_id: randomUUID() })).toEqual({
    outcome: 'refused',
    error: 'intent_conflict',
  });
  expect(await act('commit', ref)).toEqual({ outcome: 'refused', error: 'effects_pending' });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 0 });
  const deliverBlock = () =>
    subjects.applyOperation({
      ...caller,
      operation: 'revoke',
      operationId: block.body.operation_id,
      subject,
      actor,
      reason: block.body.reason,
      sourceVersion: block.body.source_version,
    });
  await expect(deliverBlock()).rejects.toMatchObject({ sqlState: '40001' });
  await expect(
    deliverEmail({ ...email.body, primary_email: 'wrong@example.test' })
  ).rejects.toMatchObject({ sqlState: '22023' });
  expect(await deliverEmail(email.body)).toMatchObject({ outcome: 'applied' });
  expect(await deliverEmail(email.body)).toMatchObject({ outcome: 'already_applied' });
  expect(await act('abort', ref)).toEqual({ outcome: 'refused', error: 'effects_started' });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 1 });
  expect(await workingPat(hash)).toBe(false);
  expect(await deliverBlock()).toMatchObject({ outcome: 'applied' });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 2 });
  expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 2 });
  expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 2 });
  expect(await prepare(batch)).toMatchObject({ outcome: 'committed', applied_count: 2 });
  expect(await workingPat(hash)).toBe(false);
  expect(
    (
      await owner.query(
        'SELECT status::text, status_version::text, primary_email FROM uts.accounts WHERE id = $1',
        [subject]
      )
    ).rows
  ).toEqual([{ status: 'blocked', status_version: '10', primary_email: email.body.primary_email }]);
});

it('only permits a durable abort before effects, and a replay cannot reopen or reapply the batch', async () => {
  const { subject, hash } = await subjectFixture();
  const email = changeEmail(subject, `${randomUUID()}@example.test`, 9);
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email],
  };
  const ref = await heldReference(batch);
  expect(await workingPat(hash)).toBe(false);
  expect(await act('abort', { ...ref, batch_digest: '0'.repeat(64) })).toEqual({
    outcome: 'refused',
    error: 'intent_unknown',
  });
  expect(await act('abort', ref)).toMatchObject({ outcome: 'aborted', applied_count: 0 });
  const app = await db.connect('uts_app_b');
  await expect(
    app.query(
      "UPDATE uts.authority_holds SET state = 'prepared', resolved_at = NULL WHERE intent_id = $1",
      [ref.intent_id]
    )
  ).rejects.toMatchObject({ code: '23514' });
  expect(await act('abort', ref)).toMatchObject({ outcome: 'aborted', applied_count: 0 });
  expect(await prepare(batch)).toMatchObject({ outcome: 'aborted', applied_count: 0 });
  expect(await workingPat(hash)).toBe(true);
  await expect(deliverEmail(email.body)).rejects.toMatchObject({ sqlState: '22023' });
  expect(await act('commit', ref)).toEqual({ outcome: 'refused', error: 'already_resolved' });

  const next = changeEmail(subject, `${randomUUID()}@example.test`, 9);
  const nextRef = await heldReference({ ...batch, intent_id: randomUUID(), effects: [next] });
  expect(await deliverEmail(next.body)).toMatchObject({ outcome: 'applied' });
  expect(await workingPat(hash)).toBe(false);
  expect(await act('commit', nextRef)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  expect(await workingPat(hash)).toBe(true);
  const final = changeEmail(subject, 'next@example.test', 10);
  await expect(deliverEmail(final.body)).rejects.toMatchObject({ sqlState: '40001' });
  expect(
    await prepare({
      ...batch,
      intent_id: randomUUID(),
      predecessor_version: 10,
      effects: [{ ...final, body: { ...final.body, source_version: 11 } }],
    })
  ).toEqual({ outcome: 'refused', error: 'version_conflict' });
  const finalRef = await heldReference({
    ...batch,
    intent_id: randomUUID(),
    predecessor_version: 9,
    effects: [final],
  });
  expect(await deliverEmail(final.body)).toMatchObject({ outcome: 'applied' });
  expect(await act('commit', finalRef)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  await owner.query('DELETE FROM uts.subject_operations WHERE operation_id = $1', [
    next.body.operation_id,
  ]);
  expect(await deliverEmail(next.body)).toMatchObject({ outcome: 'already_applied' });
  expect(await prepare({ ...batch, intent_id: randomUUID(), effects: [email] })).toEqual({
    outcome: 'refused',
    error: 'intent_conflict',
  });
});

it('answers every refusal in the strict contract shape Web parses, intent id left out', async () => {
  const { subject } = await subjectFixture();
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [changeEmail(subject, `${randomUUID()}@example.test`, 9)],
  };
  const ref = await heldReference(batch);
  const unknown = await act('status', { ...ref, batch_digest: '0'.repeat(64) });
  expect(AuthorityHoldRefusalSchema.safeParse(unknown).success).toBe(true);
  expect(unknown).toEqual({ outcome: 'refused', error: 'intent_unknown' });
  expect(await act('abort', ref)).toMatchObject({ outcome: 'aborted' });

  // A store that needs a fresh Web heartbeat and sees only an expired row refuses a new intent.
  const fresh = identityStoreSubjects(
    new IdentityStore(await db.connect('uts_app_a')),
    undefined,
    undefined,
    true,
    { sso: authorityFixture.sso }
  );
  await owner.query(
    `INSERT INTO uts.web_authority_readiness (environment, fresh_until)
     VALUES ('development', '-infinity')
     ON CONFLICT (environment) DO UPDATE SET fresh_until = '-infinity'`
  );
  const stale = await fresh.authorityHold({
    ...caller,
    action: 'prepare',
    request: { ...batch, intent_id: randomUUID() },
  });
  expect(AuthorityHoldRefusalSchema.safeParse(stale).success).toBe(true);
  expect(stale).toEqual({ outcome: 'refused', error: 'heartbeat_stale' });
});

it('cancels an intent with no hold, aborts an untouched prepared one, and refuses the rest', async () => {
  const { subject, hash } = await subjectFixture();
  const cancel = (intent_id: string, forSubject = subject) =>
    subjects.cancelHold({ ...caller, request: { intent_id, subject: forSubject } });

  const never = randomUUID();
  const canceled = await cancel(never.toUpperCase());
  expect(AuthorityHoldCancelAnswerSchema.safeParse(canceled).success).toBe(true);
  expect(canceled).toEqual({ outcome: 'canceled', intent_id: never, subject });

  const email = changeEmail(subject, `${randomUUID()}@example.test`, 9);
  const batch = {
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email],
  };
  const ref = await heldReference(batch);
  expect(await workingPat(hash)).toBe(false);
  // Another subject cannot cancel this subject's hold by naming its intent.
  const { subject: other } = await subjectFixture();
  expect(await cancel(ref.intent_id, other)).toEqual({
    outcome: 'refused',
    error: 'intent_conflict',
  });
  const aborted = await cancel(ref.intent_id);
  expect(AuthorityHoldCancelAnswerSchema.safeParse(aborted).success).toBe(true);
  expect(aborted).toEqual({
    outcome: 'aborted',
    intent_id: ref.intent_id,
    batch_digest: ref.batch_digest,
    applied_count: 0,
    subject,
  });
  expect(await workingPat(hash)).toBe(true);
  expect(await cancel(ref.intent_id)).toEqual(aborted);

  const started = changeEmail(subject, `${randomUUID()}@example.test`, 9);
  const startedRef = await heldReference({ ...batch, intent_id: randomUUID(), effects: [started] });
  expect(await deliverEmail(started.body)).toMatchObject({ outcome: 'applied' });
  expect(await cancel(startedRef.intent_id)).toEqual({
    outcome: 'refused',
    error: 'effects_started',
  });
  expect(await act('commit', startedRef)).toMatchObject({ outcome: 'committed' });
  expect(await cancel(startedRef.intent_id)).toEqual({
    outcome: 'refused',
    error: 'already_resolved',
  });
});

it('keeps an email-only import closed when the applied batch removes its last credential', async () => {
  const request = snapshot();
  const subject = request.app_user_id;
  request.verified_identities = [
    {
      provider: 'email',
      provider_subject: request.primary_email,
      verified_email: request.primary_email,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ];
  expect(await importer.importAccount({ ...caller, rpId: 'localhost', request })).toEqual({
    outcome: 'imported',
  });
  const email = changeEmail(subject, 'new@example.test', 9);
  const ref = await heldReference({
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email],
  });
  const receipt = await deliverEmail(email.body);
  if (receipt.outcome !== 'refused') throw new Error('expected a recovery refusal');
  expect(receipt.error).toBe('credential_recovery_required');
  expect(receipt.feedEntries).toContainEqual(
    expect.objectContaining({ kind: 'subject', id: subject })
  );
  expect(await deliverEmail(email.body)).toEqual(receipt);
  const persisted = await owner.query(
    'SELECT credential_recovery_required, feed_entries FROM uts.subject_operations WHERE operation_id = $1',
    [email.body.operation_id]
  );
  expect(persisted.rows).toMatchObject([{ credential_recovery_required: true }]);
  expect(StatementFeedEntriesSchema.parse(persisted.rows[0]?.feed_entries)).toEqual(
    receipt.feedEntries
  );
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 1 });
  expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  const recovered = await owner.query(
    'SELECT status, credential_recovery_required FROM uts.accounts WHERE id = $1',
    [subject]
  );
  expect(recovered.rows).toEqual([{ status: 'blocked', credential_recovery_required: true }]);
});

it('applies a held mailbox move after the address lock it waits on is released', async () => {
  const { subject, primary_email } = await subjectFixture();
  const email = changeEmail(subject, `z-${primary_email}`, 9);
  const ref = await heldReference({
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email],
  });
  const signin = await db.connectAsOwner();
  const {
    rows: [backend],
  } = await signin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  let pending: Promise<SyncRow> | undefined;
  try {
    await signin.query('BEGIN');
    await signin.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || $1, 0))",
      [primary_email]
    );
    pending = deliverEmail(email.body);
    void pending.catch(() => undefined);
    await vi.waitFor(
      async () => {
        const { rows } = await owner.query(
          `SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND $1 = ANY(pg_blocking_pids(pid))`,
          [backend.pid]
        );
        expect(rows).toHaveLength(1);
      },
      { timeout: 2000, interval: 20 }
    );
    await signin.query('COMMIT');
    expect(await pending).toMatchObject({ outcome: 'applied' });
    expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  } finally {
    await signin.query('ROLLBACK');
    await pending?.catch(() => undefined);
  }
});

it('commits a hold recovery quarantine for a methodless imported account and lets an operator clear it', async () => {
  const request = snapshot();
  request.verified_identities = [];
  request.passkeys = [];
  const subject = request.app_user_id;
  expect(await importer.importAccount({ ...caller, rpId: 'localhost', request })).toEqual({
    outcome: 'imported',
  });
  const email = changeEmail(subject, `moved-${request.primary_email}`, 9);
  const ref = await heldReference({
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [email],
  });
  expect(await deliverEmail(email.body)).toMatchObject({ outcome: 'applied' });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 1 });
  const committed = await act('commit', ref);
  expect(committed).toMatchObject({
    outcome: 'refused',
    error: 'credential_recovery_required',
  });
  if (!('feedEntries' in committed)) throw new Error('expected quarantine feed entries');
  expect(committed.feedEntries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'subject', id: subject }),
      expect.objectContaining({ kind: 'blocked_account', id: subject }),
    ])
  );
  const hold = await owner.query(
    `SELECT state, resolved_at, saved_status, saved_blocked_at
       FROM uts.authority_holds WHERE intent_id = $1`,
    [ref.intent_id]
  );
  expect(hold.rows).toEqual([
    {
      state: 'committed',
      resolved_at: expect.any(Date),
      saved_status: null,
      saved_blocked_at: null,
    },
  ]);
  const account = await owner.query<{
    status: string;
    blocked_at: Date | null;
    credential_recovery_required: boolean;
  }>(
    `SELECT status, blocked_at, credential_recovery_required
       FROM uts.accounts WHERE id = $1`,
    [subject]
  );
  expect(account.rows[0]).toMatchObject({ status: 'blocked', credential_recovery_required: true });
  expect(account.rows[0]?.blocked_at).toBeInstanceOf(Date);
  const audit = await owner.query(
    `SELECT 1 FROM uts.audit_events
      WHERE account_id = $1 AND event_type = 'ai.kilo.uts.authority_hold.committed'
        AND event #>> '{data,attributes,intentId}' = $2
        AND event #>> '{data,attributes,recoveryRequired}' = 'true'`,
    [subject, ref.intent_id]
  );
  expect(audit.rows).toHaveLength(1);

  const operatorStore = new IdentityStore(await db.connect('uts_kid_revoker_a'));
  const clear = (operationId: string): Promise<ClearCredentialRecoveryOutcome> =>
    clearCredentialRecovery(operatorStore, {
      environment: 'development',
      subject,
      operationId,
      sourceVersion: 10,
      accountId: 'staff-operator-1',
      sessionId: 'staff-session-1',
    });
  expect(await clear(randomUUID())).toEqual({ status: 'block_too_recent', retryAfterSeconds: 60 });
  await owner.query(
    "UPDATE uts.accounts SET blocked_at = now() - interval '2 minutes' WHERE id = $1",
    [subject]
  );
  expect((await clear(randomUUID())).status).toBe('cleared');
  const cleared = await owner.query(
    `SELECT status, blocked_at, credential_recovery_required
       FROM uts.accounts WHERE id = $1`,
    [subject]
  );
  expect(cleared.rows).toEqual([
    { status: 'active', blocked_at: null, credential_recovery_required: false },
  ]);
});

it('settles a held membership removal and replays it after the hold commits', async () => {
  const { subject, hash } = await subjectFixture();
  const orgId = randomUUID();
  const {
    rows: [orgPat],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.personal_access_tokens (account_id, name, token_hash, last_four, audience,
      scope, gate_pass_id, expires_at, org_id)
     VALUES ($1, 'org', $2, 'abcd', 'uts', 'uts:probe.read', $3, now() + interval '1 day', $4)
     RETURNING id`,
    [subject, randomBytes(32), await insertGatePass(owner, subject, 'pat_create'), orgId]
  );
  const removal: MembershipEffect = {
    kind: 'membership-removed',
    body: {
      operation_id: randomUUID(),
      subject,
      actor,
      source_version: 9,
      org_id: orgId,
      change: 'removed',
      notify: [],
    },
  };
  const ref = await heldReference({
    intent_id: randomUUID(),
    subject,
    predecessor_version: 8,
    mutation_digest,
    effects: [removal],
  });
  const deliver = (body: MembershipEffect['body']) =>
    subjects.syncMembershipRemoval({ ...caller, request: body });
  // The held effect is bound to its exact body: another organization under its id is refused.
  await expect(deliver({ ...removal.body, org_id: randomUUID() })).rejects.toMatchObject({
    sqlState: '22023',
  });
  expect(await deliver(removal.body)).toEqual({
    outcome: 'applied',
    feedEntries: [expect.objectContaining({ kind: 'pat', id: orgPat.id })],
  });
  expect(await act('status', ref)).toMatchObject({ outcome: 'prepared', applied_count: 1 });
  // The account stays held until the hold commits.
  expect(await workingPat(hash)).toBe(false);
  expect(await act('commit', ref)).toMatchObject({ outcome: 'committed', applied_count: 1 });
  expect(await workingPat(hash)).toBe(true);
  // A committed hold keeps the settled outcome but no longer republishes its entries.
  expect(await deliver(removal.body)).toEqual({ outcome: 'already_applied', feedEntries: [] });
  const { rows } = await owner.query(
    'SELECT org_id::text, status::text FROM uts.personal_access_tokens WHERE account_id = $1',
    [subject]
  );
  expect(rows).toEqual(
    expect.arrayContaining([
      { org_id: orgId, status: 'revoked' },
      { org_id: null, status: 'active' },
    ])
  );
});
